/**
 * CliqHub's Slack app, step 3 (PLAN-cliqhub-slack-app.md): a person's own Slack DMs, in one org's Slack — matched by
 * their email or picked; guests refused; only that org's events — against a fake Slack.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { fake_slack, FAKE_TOKEN, use_slack_env, type FakeSlack } from '../helpers/fake_slack.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { encrypt_token } from '../../src/lib/secure_token.js';
import { ChannelDestination, Org, OrgMember, RealmMember, User } from '../../src/models/index.js';
import { NotificationFanOutService } from '../../src/notifications/fan_out.service.js';
import { NotificationService } from '../../src/services/notification.service.js';
import { ensure_personal_channel } from '../../src/services/per_user_channel.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { forget_slack_channels, set_slack_spacing_ms, SlackService } from '../../src/services/slack/slack.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `sd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!has_postgres)('your Slack DMs', () => {
    const orgs: string[] = [];
    const users: string[] = [];
    let slack: FakeSlack;
    let restore: () => void = () => {};

    async function person(email: string) {
        const id = randomUUID();
        const name = uid();
        await User.create({ id, username: name, email, display_name: name, status: 'active', role: 'user', password_hash: 'x' } as never);
        users.push(id);
        return { id, name, channel: await ensure_personal_channel(id, name) };
    }
    async function org_of(owner: string, connected = true) {
        const org = await Org.create({ slug: uid(), display_name: 'Acme', status: 'active', owner_id: owner, activated_at: new Date() } as never);
        orgs.push(org.id);
        const realm = await RealmService.create(owner, uid(), 'Ops', { org_id: org.id });
        if (connected) {
            await get_sequelize().query(
                `INSERT INTO cliq.slack_installs (org_id, team_id, team_name, bot_user_id, scopes, token_enc, installed_by) VALUES (:org_id, 'T123', 'Acme Slack', 'UBOT', 'chat:write', :token_enc, :owner)`,
                { replacements: { org_id: org.id, token_enc: encrypt_token(FAKE_TOKEN), owner } },
            );
        }
        return { org_id: org.id, realm_id: realm.id };
    }
    /** Makes them an active member of the org and the realm (making the realm may have made its owner one already). */
    const join = async (org_id: string, realm_id: string, user_id: string) => {
        if (!(await OrgMember.findOne({ where: { org_id, user_id } as never }))) {
            await OrgMember.create({ org_id, user_id, role: 'member', status: 'active', joined_at: new Date() } as never);
        }
        if (!(await RealmMember.findOne({ where: { realm_id, member_type: 'user', member_id: user_id } as never }))) {
            await RealmMember.create({ id: randomUUID(), realm_id, member_type: 'user', member_id: user_id, role: 'member', created_at: Date.now() } as never);
        }
    };
    const save = (channel: string, extra: unknown[]) => NotificationService.update_channel({ id: channel, destinations: [{ type: 'cliqhub' }, ...extra] });
    const dms = async (channel: string) => (await ChannelDestination.findAll({ where: { channel_id: channel, type: 'slack_dm' }, raw: true })).map((d) => d.config);
    const notify = (channel: string, realm_id: string) => NotificationFanOutService.deliver_to_channels([channel], {
        id: randomUUID(), type: 'run.failed', occurred_at: new Date().toISOString(), realm_id, run_id: `run-${uid()}`, daemon_id: 'd1', title: 'Run failed', message: 'Release failed',
    } as never);

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        await open_test_control_plane_store();
        set_slack_spacing_ms(0);
    });
    beforeEach(async () => {
        slack = await fake_slack();
        restore = use_slack_env(slack);
        forget_slack_channels();
    });
    afterEach(async () => {
        restore();
        await slack.close();
    });
    afterAll(async () => {
        set_slack_spacing_ms(1_000);
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        if (users.length) await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE user_id = ANY(ARRAY[:ids]::uuid[])', { replacements: { ids: users } });
        await close_test_control_plane_store();
    });

    it('matched by your account email in that org’s Slack; the name and workspace filled in; re-saving keeps it without asking Slack again', async () => {
        const elan = await person(`${uid()}@cliq.test`);
        // The fake Slack knows elan@acme.test (emails are unique: taken from any earlier test user, given back at the end).
        await get_sequelize().query(`UPDATE cliq.users SET email = 'gone-' || id || '@cliq.test' WHERE email = 'elan@acme.test'`);
        await get_sequelize().query('UPDATE cliq.users SET email = :email WHERE id = :id', { replacements: { email: 'elan@acme.test', id: elan.id } });
        const o = await org_of(elan.id);
        await join(o.org_id, o.realm_id, elan.id);
        await save(elan.channel, [{ type: 'slack_dm', org_id: o.org_id }]);
        expect(await dms(elan.channel)).toEqual([{ org_id: o.org_id, user_id: 'U1ELAN', team_id: 'T123', name: 'Elan' }]);
        const looked = slack.calls.filter((c) => c.method === 'users.lookupByEmail').length;
        const [stored] = await dms(elan.channel);
        await save(elan.channel, [{ type: 'slack_dm', ...stored }, { type: 'email', account: true }]);
        expect(slack.calls.filter((c) => c.method === 'users.lookupByEmail')).toHaveLength(looked);
        await get_sequelize().query('UPDATE cliq.users SET email = :email WHERE id = :id', { replacements: { email: `${uid()}@cliq.test`, id: elan.id } });
    });

    it('no one in that Slack has your email: 409 slack_email_unmatched — pick yours; a guest can’t be picked', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const o = await org_of(kai.id);
        await join(o.org_id, o.realm_id, kai.id);
        await expect(save(kai.channel, [{ type: 'slack_dm', org_id: o.org_id }])).rejects.toMatchObject({ status_code: 409, code: 'slack_email_unmatched' });
        await save(kai.channel, [{ type: 'slack_dm', org_id: o.org_id, user_id: 'U3MARIA' }]);
        expect(await dms(kai.channel)).toEqual([{ org_id: o.org_id, user_id: 'U3MARIA', team_id: 'T123', name: 'Maria' }]);
        await expect(save(kai.channel, [{ type: 'slack_dm', org_id: o.org_id, user_id: 'U7GUEST' }])).rejects.toMatchObject({ status_code: 422 });
    });

    it('refused: on a shared channel; for an org you’re not in; for an org without Slack', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const o = await org_of(kai.id);
        await expect(NotificationService.create_channel({ realm_id: o.realm_id, name: 'ops', destinations: [{ type: 'slack_dm', org_id: o.org_id, user_id: 'U1ELAN' }] })).rejects.toMatchObject({ status_code: 422 });
        await expect(save(kai.channel, [{ type: 'slack_dm', org_id: o.org_id, user_id: 'U1ELAN' }])).rejects.toMatchObject({ status_code: 422 });
        const bare = await org_of(kai.id, false);
        await join(bare.org_id, bare.realm_id, kai.id);
        await expect(save(kai.channel, [{ type: 'slack_dm', org_id: bare.org_id, user_id: 'U1ELAN' }])).rejects.toMatchObject({ status_code: 409, code: 'slack_not_connected' });
    });

    it('sends that org’s events to your DM with the app — and only that org’s', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const a = await org_of(kai.id);
        const b = await org_of(kai.id);
        await join(a.org_id, a.realm_id, kai.id);
        await join(b.org_id, b.realm_id, kai.id);
        await save(kai.channel, [{ type: 'slack_dm', org_id: a.org_id, user_id: 'U3MARIA' }]);
        await notify(kai.channel, a.realm_id);
        expect(slack.posts.map((p) => [p.channel, p.text])).toEqual([['D_U3MARIA', 'Run failed — Release failed']]);
        await notify(kai.channel, b.realm_id);
        expect(slack.posts).toHaveLength(1);
    });

    it('Send test DMs you through each org’s Slack you added', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const a = await org_of(kai.id);
        await join(a.org_id, a.realm_id, kai.id);
        await save(kai.channel, [{ type: 'slack_dm', org_id: a.org_id, user_id: 'U3MARIA' }]);
        expect(await NotificationService.test_channel(kai.channel)).toMatchObject({ errors: [] });
        expect(slack.posts.map((p) => p.channel)).toEqual(['D_U3MARIA']);
    });

    it('a Hug’s DM is kept current: cancelled edits it in place (step 4)', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const a = await org_of(kai.id);
        await join(a.org_id, a.realm_id, kai.id);
        await save(kai.channel, [{ type: 'slack_dm', org_id: a.org_id, user_id: 'U3MARIA' }]);
        const hug = (type: string, title: string) => NotificationFanOutService.deliver_to_channels([kai.channel], {
            id: randomUUID(), type, occurred_at: new Date().toISOString(), realm_id: a.realm_id, run_id: `run-${uid()}`, daemon_id: 'd1', title, message: 'line', payload: { hug_id: 'h-dm' },
        } as never);
        await hug('hug.asked', 'Hug asked: Q');
        await hug('hug.cancelled', 'Hug cancelled: Q');
        expect(slack.posts.map((p) => [p.channel, p.text])).toEqual([['D_U3MARIA', 'Hug asked: Q — line']]);
        expect(slack.updates.map((u) => [u.channel, u.ts, u.text])).toEqual([['D_U3MARIA', slack.posts[0]!.ts, 'Hug cancelled: Q — line']]);
    });

    it('the people picker: the workspace’s people, no guests, bots or deactivated people', async () => {
        const kai = await person(`${uid()}@cliq.test`);
        const o = await org_of(kai.id);
        expect((await SlackService.people(o.org_id)).map((p) => p.id)).toEqual(['U1ELAN', 'U3MARIA', 'U2SAPAN']);
    });
});
