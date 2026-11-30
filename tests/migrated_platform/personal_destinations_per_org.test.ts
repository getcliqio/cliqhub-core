/**
 * PLAN-personal-destinations-per-org.md step 1: a person's extra emails and webhooks belong to one org — each names an
 * org they're in and gets only that org's events. In-app and the account email stay everywhere; shared channels don't
 * name an org; Send test still reaches every destination.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { use_test_link_env } from '../helpers/link_env.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { ChannelDestination, Org, OrgMember, RealmMember, User } from '../../src/models/index.js';
import { DELIVERER_BY_PROVIDER } from '../../src/notifications/deliverers/index.js';
import type { EmailDeliverer } from '../../src/notifications/deliverers/email_deliverer.js';
import { NotificationFanOutService } from '../../src/notifications/fan_out.service.js';
import { NoopEmailSender } from '../../src/lib/email/noop_email_sender.js';
import type { EmailMessage, EmailSender } from '../../src/lib/email/email_sender.js';
import { NotificationService } from '../../src/services/notification.service.js';
import { ensure_personal_channel } from '../../src/services/per_user_channel.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { migrate_personal_destinations_per_org } from '../../src/models/migrations/control_plane_schema_migrations.js';

const has_postgres = await postgres_reachable();
const uid = () => `po${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

class StubSender implements EmailSender {
    readonly configured = true;
    readonly name = 'stub';
    readonly sent: EmailMessage[] = [];
    async send(message: EmailMessage) { this.sent.push(message); return { message_id: `<s${this.sent.length}@test>` }; }
}
const email_deliverer = DELIVERER_BY_PROVIDER.email as EmailDeliverer;

describe.skipIf(!has_postgres)('a person’s emails and webhooks, per org', () => {
    const orgs: string[] = [];
    const users: string[] = [];
    let stub: StubSender;
    let restore_env: () => void = () => {};

    async function person() {
        const id = randomUUID();
        const name = uid();
        await User.create({ id, username: name, email: `${name}@cliq.test`, display_name: name, status: 'active', role: 'user', password_hash: 'x' } as never);
        users.push(id);
        return { id, email: `${name}@cliq.test`, channel: await ensure_personal_channel(id, name) };
    }
    async function org_of(member: string) {
        const org = await Org.create({ slug: uid(), display_name: 'Acme', status: 'active', owner_id: member, activated_at: new Date() } as never);
        orgs.push(org.id);
        const realm = await RealmService.create(member, uid(), 'Ops', { org_id: org.id });
        if (!(await OrgMember.findOne({ where: { org_id: org.id, user_id: member } as never }))) {
            await OrgMember.create({ org_id: org.id, user_id: member, role: 'member', status: 'active', joined_at: new Date() } as never);
        }
        if (!(await RealmMember.findOne({ where: { realm_id: realm.id, member_type: 'user', member_id: member } as never }))) {
            await RealmMember.create({ id: randomUUID(), realm_id: realm.id, member_type: 'user', member_id: member, role: 'member', created_at: Date.now() } as never);
        }
        return { org_id: org.id, realm_id: realm.id };
    }
    const save = (channel: string, extra: unknown[]) => NotificationService.update_channel({ id: channel, destinations: [{ type: 'cliqhub' }, { type: 'email', account: true }, ...extra] });
    const notify = (channel: string, realm_id: string) => NotificationFanOutService.deliver_to_channels([channel], {
        id: randomUUID(), type: 'run.failed', occurred_at: new Date().toISOString(), realm_id, run_id: `run-${uid()}`, daemon_id: 'd1', title: 'Run failed', message: 'Release failed',
    } as never);
    const sent_to = () => stub.sent.flatMap((m) => m.to.map((a) => a.email)).sort();

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        restore_env = use_test_link_env();
        await open_test_control_plane_store();
    });
    beforeEach(() => { stub = new StubSender(); email_deliverer.use_sender(stub); });
    afterEach(() => { email_deliverer.use_sender(new NoopEmailSender()); });
    afterAll(async () => {
        await get_sequelize().query('DELETE FROM cliq.audit_log WHERE target_id IN (:ids)', { replacements: { ids: [...orgs, ...users, ''] } });
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])) OR org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        if (users.length) await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE user_id = ANY(ARRAY[:ids]::uuid[])', { replacements: { ids: users } });
        await close_test_control_plane_store();
        restore_env();
    });

    it('on your own channel each email and webhook names an org you’re in; a shared channel’s names none', async () => {
        const kai = await person();
        const a = await org_of(kai.id);
        const stranger = await person();
        const b = await org_of(stranger.id);
        await expect(save(kai.channel, [{ type: 'email', address: 'ops@x.test' }])).rejects.toMatchObject({ code: 'org_required', status: 400 });
        await expect(save(kai.channel, [{ type: 'webhook', url: 'https://hooks.x.test/k' }])).rejects.toMatchObject({ code: 'org_required' });
        await expect(save(kai.channel, [{ type: 'email', address: 'ops@x.test', org_id: b.org_id }])).rejects.toMatchObject({ code: 'not_in_org', status: 403 });
        await save(kai.channel, [{ type: 'email', address: 'ops@x.test', org_id: a.org_id }, { type: 'webhook', url: 'https://hooks.x.test/k', org_id: a.org_id }]);
        const kept = (await ChannelDestination.findAll({ where: { channel_id: kai.channel }, raw: true })).map((d) => [d.type, (d.config as { org_id?: string }).org_id ?? null]);
        expect(kept).toEqual(expect.arrayContaining([['email', a.org_id], ['webhook', a.org_id]]));
        // The account email and in-app take no org.
        expect(kept).toEqual(expect.arrayContaining([['cliqhub', null], ['email', null]]));
        // A shared channel: its org is the channel's.
        await expect(NotificationService.create_channel({ realm_id: a.realm_id, name: `s-${uid()}`.slice(0, 30), destinations: [{ type: 'email', address: 'team@x.test', org_id: a.org_id }] }))
            .rejects.toMatchObject({ code: 'invalid_params' });
        await NotificationService.create_channel({ realm_id: a.realm_id, name: `s-${uid()}`.slice(0, 30), destinations: [{ type: 'email', address: 'team@x.test' }] });
    });

    it('each org’s events go to that org’s emails only; the account email gets both', async () => {
        const kai = await person();
        const a = await org_of(kai.id);
        const b = await org_of(kai.id);
        await save(kai.channel, [{ type: 'email', address: 'a-ops@x.test', org_id: a.org_id }, { type: 'email', address: 'b-ops@x.test', org_id: b.org_id }]);
        await notify(kai.channel, a.realm_id);
        expect(sent_to()).toEqual(['a-ops@x.test', kai.email].sort());
        stub.sent.length = 0;
        await notify(kai.channel, b.realm_id);
        expect(sent_to()).toEqual(['b-ops@x.test', kai.email].sort());
    });

    it('Send test reaches every one, whatever its org', async () => {
        const kai = await person();
        const a = await org_of(kai.id);
        const b = await org_of(kai.id);
        await save(kai.channel, [{ type: 'email', address: 'a-ops@x.test', org_id: a.org_id }, { type: 'email', address: 'b-ops@x.test', org_id: b.org_id }]);
        expect(await NotificationService.test_channel(kai.channel)).toMatchObject({ errors: [] });
        expect(sent_to()).toEqual(['a-ops@x.test', 'b-ops@x.test', kai.email].sort());
    });

    it('one in an org you left is kept when the list is saved again (nothing reaches it), but can’t be added anew', async () => {
        const kai = await person();
        const a = await org_of(kai.id);
        const b = await org_of(kai.id);
        await save(kai.channel, [{ type: 'email', address: 'b-ops@x.test', org_id: b.org_id }]);
        await OrgMember.update({ deleted_at: new Date() } as never, { where: { org_id: b.org_id, user_id: kai.id } as never });
        await save(kai.channel, [{ type: 'email', address: 'b-ops@x.test', org_id: b.org_id }, { type: 'webhook', url: 'https://hooks.x.test/a', org_id: a.org_id }]);
        const other = await person();
        const c = await org_of(other.id);
        await expect(save(kai.channel, [{ type: 'email', address: 'c@x.test', org_id: c.org_id }])).rejects.toMatchObject({ code: 'not_in_org' });
    });

    it('once: each existing one without an org becomes a copy per org you’re in, audited (never the address or URL); in no org, removed; repeat-safe', async () => {
        const kai = await person();
        const a = await org_of(kai.id);
        const b = await org_of(kai.id);
        const solo = await person();
        const now = Date.now();
        const add = (channel_id: string, type: string, config: Record<string, unknown>) => ChannelDestination.create({ id: randomUUID(), channel_id, type, config, created_at: now } as never);
        await add(kai.channel, 'email', { address: 'kai-ops@x.test' });
        await add(kai.channel, 'webhook', { url: 'https://hooks.x.test/kai-secret' });
        await add(solo.channel, 'webhook', { url: 'https://hooks.x.test/solo' });

        await migrate_personal_destinations_per_org(get_sequelize());
        await migrate_personal_destinations_per_org(get_sequelize());

        const of = async (channel_id: string) => (await ChannelDestination.findAll({ where: { channel_id }, raw: true }))
            .map((d) => [d.type, (d.config as Record<string, unknown>).address ?? (d.config as Record<string, unknown>).url ?? null, (d.config as { org_id?: string }).org_id ?? null]);
        const kais = await of(kai.channel);
        expect(kais).toEqual(expect.arrayContaining([
            ['email', 'kai-ops@x.test', a.org_id], ['email', 'kai-ops@x.test', b.org_id],
            ['webhook', 'https://hooks.x.test/kai-secret', a.org_id], ['webhook', 'https://hooks.x.test/kai-secret', b.org_id],
            ['cliqhub', null, null], ['email', null, null],
        ]));
        expect(kais.filter(([t, v, o]) => (t === 'email' && v) || t === 'webhook').every(([, , o]) => o)).toBe(true);
        expect(kais).toHaveLength(6);
        expect((await of(solo.channel)).filter(([t]) => t === 'webhook')).toEqual([]);

        const audit = async (target: string) => (await get_sequelize().query('SELECT action, details FROM cliq.audit_log WHERE target_id = :target', { replacements: { target }, type: 'SELECT' as never })) as Array<{ action: string; details: string }>;
        for (const org of [a.org_id, b.org_id]) {
            const rows = await audit(org);
            expect(rows.map((r) => r.action)).toEqual(['channel.destination_changed', 'channel.destination_changed']);
            expect(JSON.stringify(rows)).not.toMatch(/kai-ops|kai-secret/);
        }
        const removed = await audit(solo.id);
        expect(removed.map((r) => r.action)).toEqual(['channel.destination_removed']);
        expect(removed[0]!.details).not.toContain('hooks.x.test');
    });
});
