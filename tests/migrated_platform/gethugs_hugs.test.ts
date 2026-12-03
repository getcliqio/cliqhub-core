/**
 * PLAN-gethugs-step3-asking.md sub-step 2: an org's Hug is created in getHugs (a fake one) — built-in templates
 * read from getHugs by name, a team hug installed once per bundle, channel names translated, the run's `ref_id`,
 * `requester` and the daemon's id as the `Idempotency-Key` — and Core keeps its row under the daemon's id. Errors:
 * unknown channels and non-members as today's 422, getHugs down 503, the token 502, not set up yet 503,
 * run files `not_supported_yet`.
 */
import { randomUUID } from 'node:crypto';
import { hug_bundle_hash, to_hug_file } from '@getcliqio/cliq-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { FakeGethugs } from '../helpers/fake_gethugs.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { Daemon, Hug, Org, OrgMember, OrgRole, RealmMember, Run, StoredArtifact, Team, User, Workspace } from '../../src/models/index.js';
import { publish_version } from './helpers/version_files.js';
import { RealmTeamListService } from '../../src/services/realm_team_list.service.js';
import { RunService } from '../../src/services/run.service.js';
import { ArtifactStorageService } from '../../src/services/artifact_storage.service.js';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crash_and_emit } from '../../src/services/run_reaper.service.js';
import { seed_default_roles_for_org } from '../../src/models/migrations/migrate_org_roles.js';
import { gethugs_partner } from '../../src/services/gethugs.service.js';
import { reset_gethugs_builtins } from '../../src/services/gethugs_hugs.js';
import { ensure_personal_channel } from '../../src/services/per_user_channel.service.js';
import { gethugs_reconcile } from '../../src/services/gethugs_reconcile.js';
import { HugsService } from '../../src/services/hugs.service.js';
import { HugBundlesService } from '../../src/services/hug_bundles.service.js';
import { HugsGetInput } from '../../src/schemas/hug_types.js';
import { gethugs_sign_in_link } from '../../src/services/gethugs_sign_in.js';
import { gethugs_unanswered, gethugs_unanswered_forget } from '../../src/services/gethugs_unanswered.js';
import { run_gethugs_feed } from '../../src/services/gethugs_feed.js';
import { calculateJwkThumbprint, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { gethugs_apply } from '../../src/services/gethugs_events.js';
import { GETHUGS_FEED_LOCK_KEY, run_gethugs_feed } from '../../src/services/gethugs_feed.js';
import pg from 'pg';
import { database_url } from './helpers/control_plane_store.js';
import { HugBundle, HugEventRow } from '../../src/models/index.js';
import { NotificationService } from '../../src/services/notification.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { gethugs_notify, gethugs_notify_asked } from '../../src/services/gethugs_notify.js';
import { hug_channel_warnings } from '../../src/services/hug_channel_check.js';
import { hug_warnings_for_edit, with_hug_fields } from '../../src/services/huggable.js';
import { InAppNotification, NotificationRule } from '../../src/models/index.js';
import { DELIVERER_BY_PROVIDER } from '../../src/notifications/deliverers/index.js';
import type { EmailDeliverer } from '../../src/notifications/deliverers/email_deliverer.js';
import { NoopEmailSender } from '../../src/lib/email/noop_email_sender.js';
import type { EmailMessage, EmailSender } from '../../src/lib/email/email_sender.js';
import { use_test_link_env } from '../helpers/link_env.js';
import { PersonSettingsService } from '../../src/services/person_settings.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `gk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const bundle_of = (name: string, tag = '') => ({
    'hug.json': JSON.stringify({ name, title: `The ${name} hug`, entry: 'index.html', sdk_version: '0.1.0', definition: 'definition.mjs' }),
    'index.html': `<!doctype html><script type="module" src="./main.js"></script>${tag}`,
    'main.js': 'export {};',
    'definition.mjs': 'export default {};',
});

describe.skipIf(!has_postgres)('asking through getHugs', () => {
    const orgs: string[] = [];
    let fake: FakeGethugs;
    let o: { org_id: string; realm_id: string; owner_id: string; bob: { id: string; username: string; email: string } };

    async function person() {
        const name = uid();
        const id = randomUUID();
        await User.create({ id, username: name, email: `${name}@cliq.test`, display_name: name, status: 'active', role: 'user', password_hash: 'x' } as never);
        return { id, username: name, email: `${name}@cliq.test` };
    }
    /**
     * An org reconciled into the fake getHugs: owner, Bob (member of realm `ops`), channel `reviewers` in `ops` — Bob
     * (a reference to him): a huggable channel (no external destinations).
     */
    async function reconciled_org() {
        const owner = await person();
        const org = await Org.create({ slug: uid(), display_name: 'Ask', status: 'active', owner_id: owner.id, activated_at: new Date() } as never);
        orgs.push(org.id);
        await seed_default_roles_for_org(org.id);
        const role = async (slug: string) => (await OrgRole.findOne({ where: { org_id: org.id, slug }, attributes: ['id'], raw: true }))!.id;
        await OrgMember.create({ org_id: org.id, user_id: owner.id, role: 'admin', role_id: await role('owner'), status: 'active', joined_at: new Date() } as never);
        const bob = await person();
        await OrgMember.create({ org_id: org.id, user_id: bob.id, role: 'member', role_id: await role('member'), status: 'active', joined_at: new Date() } as never);
        await RealmService.create(owner.id, 'default', 'Main', { org_id: org.id });
        const ops = await RealmService.create(owner.id, uid(), 'Ops', { org_id: org.id });
        await RealmMember.create({ id: randomUUID(), realm_id: ops.id, member_type: 'user', member_id: bob.id, role: 'operator', created_at: Date.now() } as never);
        await NotificationService.create_channel({ realm_id: ops.id, name: 'reviewers', destinations: [{ type: 'channel_ref', name: bob.username }] });
        await gethugs_reconcile(org.id, gethugs_partner());
        return { org_id: org.id, realm_id: ops.id, owner_id: owner.id, bob };
    }
    const spec = (over: Record<string, unknown> = {}) => ({
        hug: { name: 'approval' },
        title: 'Ship it?',
        summary: 'Release 4.2',
        params: { question: 'Ship?' },
        channels: ['reviewers'],
        expires_in_min: 60,
        ...over,
    });
    const open = (over: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => HugsService.create({
        hug_id: randomUUID(), run_id: `run-${uid()}`, daemon_id: 'daemon-1', realm_id: o.realm_id, phase: 'review', iteration: 1,
        spec: spec(over), actor_id: null, ...input,
    } as never);

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        await open_test_control_plane_store();
    });
    beforeEach(async () => {
        fake = new FakeGethugs();
        vi.stubGlobal('fetch', fake.fetch);
        process.env.GETHUGS_URL = 'http://gethugs.test';
        process.env.GETHUGS_PARTNER_TOKEN = 'hugs_svc_test';
        process.env.GETHUGS_APP_URL = 'http://app.gethugs.test';
        reset_gethugs_builtins();
        o = await reconciled_org();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });
    afterAll(async () => {
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.hugs WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realm_teams WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realm_members WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        await close_test_control_plane_store();
    });

    it('a built-in hug opens getHugs’ template of that name; Core keeps its row under the daemon’s id; the link is getHugs’ page', async () => {
        const hug_id = randomUUID();
        const run_id = `run-${uid()}`;
        const out = await open({ channels: ['All realm members', o.bob.username, 'reviewers'] }, { hug_id, run_id });
        const h = fake.hugs[0]!;
        expect(out).toEqual({ hug_id, hug_url: `http://app.gethugs.test/hugs/${h.id}` });
        expect(h).toMatchObject({
            template: 'tpl_approval', ref_id: `cliqhub:run:${run_id}`, idempotency_key: hug_id, title: 'Ship it?',
            channels: ['all-workspace', o.bob.email],
            context: { org: o.org_id, realm: o.realm_id, run_id, phase: 'review', iteration: 1 },
        });
        expect(h.requester).toMatch(/· run run-/);
        expect(fake.calls).not.toContain('templates/create');

        const row = (await Hug.findByPk(hug_id, { raw: true }))!;
        expect(row).toMatchObject({ gethugs_id: h.id, status: 'open', run_id, hug_name: 'approval', hug_sha256: null });
        expect(row.gethugs_workspace_id).toBe(h.workspace_id);

        // A retry with the same id: the same Hug, also when Core lost its row (getHugs' Idempotency-Key).
        expect(await open({}, { hug_id, run_id })).toEqual(out);
        await Hug.destroy({ where: { id: hug_id } });
        expect(await open({ channels: ['All realm members', o.bob.username, 'reviewers'] }, { hug_id, run_id })).toEqual(out);
        expect(fake.hugs).toHaveLength(1);
    });

    it('a name without a bundle hash that isn’t a getHugs built-in is refused, naming the built-ins (PLAN-gethugs-step8-cutover.md decision 3)', async () => {
        const err = await open({ hug: { name: 'nope' } }).catch((e: unknown) => e) as { status_code: number; code: string; message: string };
        expect(err).toMatchObject({ status_code: 422, code: 'unknown_hug' });
        expect(err.message).toMatch(/'nope' isn't one of getHugs' built-in hugs \(.*approval.*\)/);
        expect(fake.hugs).toHaveLength(0);
        expect((await HugsService.create({
            hug_id: randomUUID(), run_id: `run-${uid()}`, daemon_id: 'daemon-1', realm_id: o.realm_id, phase: 'review', iteration: 1,
            spec: { ...spec(), hug: { name: 'approval', sha256: 'b'.repeat(64) } }, actor_id: null,
        } as never)).hug_url).toMatch(/^http:\/\/app\.gethugs\.test\/hugs\//);
        expect(fake.hugs.at(-1)!.template).toBe('tpl_approval');
    });

    it('a team hug is installed from its bundle once per bundle (asking cliqd for it as today); a new bundle is a new version', async () => {
        const files = bundle_of('review', uid());
        const hug = { name: 'review', sha256: hug_bundle_hash(files) };
        await expect(open({ hug })).rejects.toMatchObject({ status: 409, code: 'BUNDLE_MISSING' });
        await open({ hug }, { bundle: files, may_upload_bundle: true });
        const installed = fake.templates.find((t) => !t.builtin && t.org_id !== null)!;
        expect(installed.name).toMatch(/\/review$/);
        expect(fake.hugs.at(-1)!.template).toBe(installed.versions[0]!.id);

        await open({ hug });
        expect(fake.calls.filter((c) => c === 'templates/create' || c === 'templates/add_version')).toEqual(['templates/create']);

        const next = bundle_of('review', uid());
        await open({ hug: { name: 'review', sha256: hug_bundle_hash(next) } }, { bundle: next, may_upload_bundle: true });
        expect(installed.versions).toHaveLength(2);
        expect(fake.hugs.at(-1)!.template).toBe(installed.versions[1]!.id);
    });

    it('a team hug whose template was archived: its team installed again, 503 and the org marked (the reconcile restores it; cliqd retries); its team gone, getHugs’ refusal', async () => {
        const files = {
            'hug.json': JSON.stringify({ name: 'review', title: 'Hug review', description: 'Asks', sdk_version: '1.2.0', definition: 'definition.mjs' }),
            'index.html': `<!doctype html><script type="module" src="./main.js"></script><!-- ${uid()} -->`,
            'main.js': 'console.log(1)',
            'definition.mjs': 'export default {}',
        };
        const hug = { name: 'review', sha256: hug_bundle_hash(files) };
        await open({ hug }, { bundle: files, may_upload_bundle: true });
        fake.templates.find((t) => !t.builtin && t.org_id !== null)!.archived_at = Date.now();

        await expect(open({ hug })).rejects.toMatchObject({ status_code: 422, code: 'template_archived' });

        const name = `t-${uid()}`.slice(0, 30);
        const team = await Team.create({ id: randomUUID(), name, scope: 'acme', description: 't', author_id: o.owner_id, license: 'MIT', visibility: 'public', listed: 1, install_count: 0 } as never);
        const version_id = await publish_version(team.id, '1.0.0', { name: `@acme/${name}`, phases: [] }, { 'hugs/review.hug': to_hug_file(files) });
        await RealmTeamListService.add(o.realm_id, o.owner_id, { team_id: team.id, version_id });
        await get_sequelize().query('DELETE FROM cliq.gethugs_sync WHERE org_id = :org_id', { replacements: { org_id: o.org_id } });
        await expect(open({ hug })).rejects.toMatchObject({ status_code: 503, code: 'gethugs_not_ready' });
        const [marks] = await get_sequelize().query('SELECT 1 FROM cliq.gethugs_sync WHERE org_id = :org_id', { replacements: { org_id: o.org_id } });
        expect(marks).toHaveLength(1);
        expect(fake.hugs).toHaveLength(1);
    });

    it('refusals are 422, before getHugs is called: an unknown channel; a name leading only outside the realm', async () => {
        await expect(open({ channels: ['nowhere'] })).rejects.toMatchObject({ status_code: 422, code: 'unknown_channel' });
        const carol = await person();
        await OrgMember.create({ org_id: o.org_id, user_id: carol.id, role: 'member', status: 'active', joined_at: new Date() } as never);
        await expect(open({ channels: [carol.username] })).rejects.toMatchObject({ status_code: 422, code: 'no_one_can_answer' });
        expect(fake.calls).not.toContain('hugs/create');
        expect(fake.hugs).toHaveLength(0);
        expect(await Hug.count({ where: { org_id: o.org_id } })).toBe(0);
    });

    describe('CliqHub tells its people (PLAN-gethugs-partner-notifications.md §2)', () => {
        let stub: { sent: EmailMessage[]; configured: true; name: string; send: (m: EmailMessage) => Promise<{ message_id: string }> };
        const email = DELIVERER_BY_PROVIDER.email as EmailDeliverer;
        let restore_env: () => void = () => {};
        beforeEach(() => {
            restore_env = use_test_link_env();
            stub = { sent: [], configured: true, name: 'stub', async send(m) { this.sent.push(m); return { message_id: `<${this.sent.length}@t>` }; } };
            email.use_sender(stub as unknown as EmailSender);
        });
        afterEach(() => { email.use_sender(new NoopEmailSender()); restore_env(); });

        const items = async (user_id: string, hug_id: string) => (await InAppNotification.findAll({ where: { user_id }, order: [['created_at', 'ASC']], raw: true }))
            .filter((r) => (JSON.parse(r.payload_json) as { hug_id?: string }).hug_id === hug_id)
            .map((r) => ({ event: r.event, title: r.title, done: r.done_at != null, url: (JSON.parse(r.payload_json) as { url?: string }).url }));
        const emailed = (address: string) => stub.sent.filter((m) => m.to.some((t) => t.email === address));
        const gid = async (hug_id: string) => (await Hug.findByPk(hug_id, { raw: true }))!.gethugs_id;
        const bob_ref = () => ({ user_id: 'usr_bob', name: 'Bob', external: { source: 'cliqhub', id: `user:${o.bob.id}` } });

        it('asked: each person it asked, in-app with a link to the Hug in CliqHub; once; not others', async () => {
            const { hug_id } = await open({ channels: ['reviewers'] });
            expect(await items(o.bob.id, hug_id)).toEqual([{ event: 'hug.asked', title: 'Hug asked: Ship it?', done: false, url: expect.stringMatching(new RegExp(`/hugs/${hug_id}$`)) }]);
            expect(await items(o.owner_id, hug_id)).toEqual([]);
            await gethugs_notify_asked(hug_id);
            expect(await items(o.bob.id, hug_id)).toHaveLength(1);
        });

        it('answered: everyone it asked hears it; the answerer’s items are done; the same event twice tells once', async () => {
            const { hug_id } = await open({ channels: ['reviewers'] });
            const answered = { type: 'hug.responded', hug: { id: await gid(hug_id) }, seq: 1, response: { responder: bob_ref() } };
            await gethugs_notify(answered);
            await gethugs_notify(answered);
            expect(await items(o.bob.id, hug_id)).toEqual([
                expect.objectContaining({ event: 'hug.asked', done: true }),
                expect.objectContaining({ event: 'hug.answered', title: 'Hug answered: Ship it?' }),
            ]);
        });

        it('a reminder reaches only who getHugs says hasn’t answered — not the channel’s address', async () => {
            const ann = await person();
            await OrgMember.create({ org_id: o.org_id, user_id: ann.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            await RealmMember.create({ id: randomUUID(), realm_id: o.realm_id, member_type: 'user', member_id: ann.id, role: 'operator', created_at: Date.now() } as never);
            await gethugs_reconcile(o.org_id, gethugs_partner()!);
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'pair', destinations: [{ type: 'channel_ref', name: o.bob.username }, { type: 'channel_ref', name: ann.username }] });
            const { hug_id } = await open({ channels: ['pair'] });
            await gethugs_notify({ id: 'evt_9', type: 'hug.reminded', hug: { id: await gid(hug_id) }, seq: null, unanswered: [{ user_id: 'usr_ann', external: { source: 'cliqhub', id: `user:${ann.id}` } }] });
            expect((await items(ann.id, hug_id)).map((i) => i.event)).toEqual(['hug.asked', 'hug.reminded']);
            expect((await items(o.bob.id, hug_id)).map((i) => i.event)).toEqual(['hug.asked']);
        });

        it('closed, expired and cancelled tell everyone and mark every item done; a rule sends hug events to its channel too', async () => {
            const approvals = await NotificationService.create_channel({ realm_id: o.realm_id, name: 'approvals', destinations: [{ type: 'email', address: 'approvals@cliq.test' }] });
            const now = Date.now();
            await NotificationRule.create({ id: randomUUID(), realm_id: o.realm_id, org_id: null, team_slug: null, event: 'hug.*', channel_id: approvals.id, priority: 0, created_at: now, updated_at: now } as never);
            const { hug_id } = await open({ channels: ['reviewers'] });
            await gethugs_notify({ type: 'hug.closed', hug: { id: await gid(hug_id) }, seq: null, outcome: 'Shipped' });
            await gethugs_notify({ type: 'hug.closed', hug: { id: await gid(hug_id) }, seq: null, outcome: 'Shipped' });
            const bob = await items(o.bob.id, hug_id);
            expect(bob.map((i) => [i.event, i.done])).toEqual([['hug.asked', true], ['hug.closed', false]]);
            expect(bob[1]!.title).toBe('Hug closed: Ship it?');
            expect(emailed('approvals@cliq.test').map((m) => m.subject)).toEqual(['[CliqHub] Hug asked: Ship it?', '[CliqHub] Hug closed: Ship it?']);

            const other = await open({ channels: ['reviewers'] });
            await gethugs_notify({ type: 'hug.cancelled', hug: { id: await gid(other.hug_id) }, seq: 1, reason: 'The run ended' });
            expect((await items(o.bob.id, other.hug_id)).map((i) => i.event)).toEqual(['hug.asked', 'hug.cancelled']);
        });

        it('a rule gets an event about the Hug, not the Hug: what happened, no link to it — the people asked keep theirs', async () => {
            const watch = await NotificationService.create_channel({ realm_id: o.realm_id, name: 'watch', destinations: [{ type: 'email', address: 'watch@cliq.test' }] });
            const now = Date.now();
            await NotificationRule.create({ id: randomUUID(), realm_id: o.realm_id, org_id: null, team_slug: null, event: 'hug.*', channel_id: watch.id, priority: 0, created_at: now, updated_at: now } as never);
            const { hug_id } = await open({ channels: ['reviewers'] });
            await gethugs_notify({ id: 'evt_r1', type: 'hug.reminded', hug: { id: await gid(hug_id) }, seq: null, unanswered: [bob_ref()] });
            const watched = emailed('watch@cliq.test');
            expect(watched.map((m) => m.subject)).toEqual(['[CliqHub] Hug asked: Ship it?', '[CliqHub] Hug reminder sent: Ship it?']);
            for (const m of watched) {
                const body = `${m.text ?? ''}\n${m.html ?? ''}`;
                expect(body).not.toContain(`/hugs/${hug_id}`);
                expect(body).not.toMatch(/Answer in CliqHub|your input/i);
            }
            // The person asked still gets the Hug: its link, and the reminder in their own words.
            const bob = await items(o.bob.id, hug_id);
            expect(bob.map((i) => [i.event, i.title])).toEqual([['hug.asked', 'Hug asked: Ship it?'], ['hug.reminded', 'Reminder: Ship it?']]);
            expect(bob[1]!.url).toMatch(new RegExp(`/hugs/${hug_id}$`));
        });

        it('someone asked who also hears the event through a rule gets both: the event (no link to the Hug) and their Hug', async () => {
            await ensure_personal_channel(o.bob.id, o.bob.username); // as people normally have (Settings › How to reach me)
            const members = await NotificationService.ensure_realm_members_channel(o.realm_id);
            const now = Date.now();
            await NotificationRule.create({ id: randomUUID(), realm_id: o.realm_id, org_id: null, team_slug: null, event: 'hug.*', channel_id: members.id, priority: 0, created_at: now, updated_at: now } as never);
            const { hug_id } = await open({ channels: ['reviewers'] });
            // Bob gets both; neither stands in for the other. His Hug: its id and link, to answer.
            expect(await items(o.bob.id, hug_id)).toEqual([{ event: 'hug.asked', title: 'Hug asked: Ship it?', done: false, url: expect.stringMatching(new RegExp(`/hugs/${hug_id}$`)) }]);
            // The event, to the realm (Bob sees it as a member): what happened, no Hug id, no link to it.
            const realm_rows = await InAppNotification.findAll({ where: { realm_id: o.realm_id, user_id: null, event: 'hug.asked' } as never, raw: true });
            expect(realm_rows.map((r) => r.title)).toEqual(['Hug asked: Ship it?']);
            const event = JSON.parse(realm_rows[0]!.payload_json) as { hug_id?: string; url?: string };
            expect(event.hug_id).toBeUndefined();
            expect(event.url ?? '').not.toContain('/hugs/');
        });

        it('the Hug tells its people itself: with Hug events switched off entirely, every notice still arrives (PLAN-resources-not-events.md)', async () => {
            const { EventSubmitService } = await import('../../src/services/events_service.js');
            const submit = EventSubmitService.submit.bind(EventSubmitService);
            const raised: string[] = [];
            const spy = vi.spyOn(EventSubmitService, 'submit').mockImplementation(async (body, opts) => {
                if (String(body.type).startsWith('hug.')) { raised.push(String(body.type)); throw new Error('no Hug events'); }
                return submit(body, opts);
            });
            try {
                const { hug_id } = await open({ channels: ['reviewers'] });
                await gethugs_notify({ id: 'evt_off_1', type: 'hug.reminded', hug: { id: await gid(hug_id) }, seq: null, unanswered: [bob_ref()] });
                await gethugs_notify({ type: 'hug.closed', hug: { id: await gid(hug_id) }, seq: null, outcome: 'Shipped' });
                expect((await items(o.bob.id, hug_id)).map((i) => [i.event, i.done])).toEqual([['hug.asked', true], ['hug.reminded', true], ['hug.closed', false]]);
                expect((await items(o.bob.id, hug_id))[0]!.url).toMatch(new RegExp(`/hugs/${hug_id}$`));
                expect(raised).toEqual(['hug.asked', 'hug.reminded', 'hug.closed']); // tried, refused, and nothing above cared
            } finally {
                spy.mockRestore();
            }
        });

        it('a Hug’s updates reach the people it asks even if they had switched one — or everything — off (PLAN §S)', async () => {
            await PersonSettingsService.set(o.bob.id, 'all', 'hug.asked', 'off');
            await PersonSettingsService.set(o.bob.id, 'all', '*', 'off');
            const { hug_id } = await open({ channels: ['reviewers'] });
            expect((await items(o.bob.id, hug_id)).map((i) => i.event)).toEqual(['hug.asked']);
            await PersonSettingsService.set(o.bob.id, 'all', 'hug.asked', null);
            await PersonSettingsService.set(o.bob.id, 'all', '*', null);
        });
    });

    describe('CliqHub resolves the names into people (PLAN-gethugs-partner-notifications.md §2)', () => {
        const in_realm = async (p: { id: string }) => {
            await OrgMember.create({ org_id: o.org_id, user_id: p.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            await RealmMember.create({ id: randomUUID(), realm_id: o.realm_id, member_type: 'user', member_id: p.id, role: 'operator', created_at: Date.now() } as never);
            await gethugs_reconcile(o.org_id, gethugs_partner()!); // people are mirrored into getHugs
        };
        const sent = () => fake.hugs[fake.hugs.length - 1]!.channels;
        const row = async (hug_id: string) => (await Hug.findByPk(hug_id, { raw: true }))!;

        it('an org channel, its references resolved in the run’s realm', async () => {
            const ann = await person();
            await in_realm(ann);
            await NotificationService.create_channel({ org_id: o.org_id, name: 'oncall', destinations: [{ type: 'channel_ref', name: ann.username }] } as never);
            await open({ channels: ['oncall'] });
            expect(sent()).toEqual([ann.email]);
        });

        it('references are followed; the Hug keeps whom each name reached', async () => {
            const ann = await person();
            await in_realm(ann);
            const team = await NotificationService.create_channel({ realm_id: o.realm_id, name: 'team', destinations: [{ type: 'channel_ref', name: 'reviewers' }, { type: 'channel_ref', name: ann.username }] });
            const { hug_id } = await open({ channels: ['team', 'All realm members'] });
            expect(sent().sort()).toEqual(['all-workspace', o.bob.email, ann.email].sort());
            const audience = (await row(hug_id)).audience;
            const team_entry = audience.asked.find((a) => a.name === 'team')!;
            expect(team_entry.user_ids.sort()).toEqual([o.bob.id, ann.id].sort());
            expect(team_entry.channel_ids).toContain(team.id);
            expect(audience.asked.find((a) => a.name === 'All realm members')).toMatchObject({ everyone: true, user_ids: [] });
            expect(audience.emails).toMatchObject({ [o.bob.id]: o.bob.email, [ann.id]: ann.email });
        });

        it('the built-ins by their names — all-realm-members, current-realm-members, all-org-members — ask everyone in the realm, as their labels do', async () => {
            for (const name of ['all-realm-members', 'current-realm-members', 'all-org-members', 'All org members']) {
                const { hug_id } = await open({ channels: [name] });
                expect(sent()).toEqual(['all-workspace']);
                expect((await row(hug_id)).audience.asked).toEqual([expect.objectContaining({ name, everyone: true })]);
            }
        });

        it('a channel with external destinations isn’t huggable — directly or through a channel it names: the ask is refused, the realm told (PLAN §R)', async () => {
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'ops-list', destinations: [{ type: 'channel_ref', name: o.bob.username }, { type: 'email', address: 'ops@cliq.test' }] });
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'via', destinations: [{ type: 'channel_ref', name: 'ops-list' }] });
            await expect(open({ channels: ['ops-list'] })).rejects.toMatchObject({ status_code: 422, code: 'not_huggable' });
            await expect(open({ channels: ['reviewers', 'via'] })).rejects.toMatchObject({ status_code: 422, code: 'not_huggable' });
            expect(fake.calls).not.toContain('hugs/create');
            const [notices] = await get_sequelize().query("SELECT title FROM cliq.events WHERE type = 'notification.unknown_channel' AND realm_id = :realm_id ORDER BY created_at", { replacements: { realm_id: o.realm_id } });
            expect((notices as Array<{ title: string }>).map((n) => n.title)).toEqual(expect.arrayContaining(['Can\u2019t ask channel: ops-list'.replace('\u2019', "'"), "Can't ask channel: via"]));
        });

        it('someone a channel leads to outside the realm isn’t asked, and is recorded; the rest are asked', async () => {
            const carol = await person();
            await OrgMember.create({ org_id: o.org_id, user_id: carol.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'mixed', destinations: [{ type: 'channel_ref', name: carol.username }, { type: 'channel_ref', name: o.bob.username }] });
            const { hug_id } = await open({ channels: ['mixed'] });
            expect(sent()).toEqual([o.bob.email]);
            expect((await row(hug_id)).audience.not_asked).toEqual([{ user_id: carol.id, name: carol.username, via: 'mixed' }]);
            // The run's Hug says so (a warning for now).
            const left = [{ user_id: carol.id, name: carol.username, via: 'mixed', reason: 'not_in_realm' }];
            expect((await HugsService.get(hug_id)).not_asked).toEqual(left);
            const run_id = (await row(hug_id)).run_id;
            expect((await HugsService.list_for_run({ user_id: o.owner_id, run_id })).hugs[0]!.not_asked).toEqual(left);
        });

        it('channels say whether they’re huggable, and which installed teams’ Hugs ask them; an edit adding external destinations says what it does (PLAN §R)', async () => {
            const name = `t-${uid()}`.slice(0, 30);
            const team = await Team.create({ id: randomUUID(), name, scope: 'acme', description: 't', author_id: o.owner_id, license: 'MIT', visibility: 'public', listed: 1, install_count: 0 } as never);
            const version_id = await publish_version(team.id, '1.0.0', { name: `@acme/${name}`, phases: [{ name: 'review', hug: { channels: ['reviewers'] } }] });
            await get_sequelize().query('INSERT INTO cliq.realm_teams (id, realm_id, team_id, version_id, created_at) VALUES (:id, :realm_id, :team_id, :version_id, now())',
                { replacements: { id: randomUUID(), realm_id: o.realm_id, team_id: team.id, version_id } }).catch(async () => {
                await RealmTeamListService.add(o.realm_id, o.owner_id, { team_id: team.id, version_id });
            });
            const list = await with_hug_fields(await NotificationService.list_channels({ realm_id: o.realm_id }));
            const reviewers = list.find((c) => c.name === 'reviewers')!;
            expect(reviewers.huggable).toEqual({ ok: true });
            expect(reviewers.used_for_hugs).toEqual([expect.objectContaining({ team: `@acme/${name}`, phase: 'review' })]);

            const before = await NotificationService.get_channel(reviewers.id);
            const after = await NotificationService.update_channel({ id: reviewers.id, destinations: [{ type: 'channel_ref', name: o.bob.username }, { type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
            expect(await hug_warnings_for_edit(before as never, after as never)).toEqual([`External destinations make reviewers not huggable: Hugs can't ask it. @acme/${name} asks it.`]);
            const now = (await with_hug_fields(await NotificationService.list_channels({ realm_id: o.realm_id }))).find((c) => c.name === 'reviewers')!;
            expect(now.huggable).toEqual({ ok: false, reason: 'Has external destinations (email, Slack channels or webhooks)' });
            // Unused channels are warned too; an edit that adds nothing external says nothing.
            const spare = await NotificationService.create_channel({ realm_id: o.realm_id, name: 'spare', destinations: [{ type: 'channel_ref', name: o.bob.username }] });
            const spare_after = await NotificationService.update_channel({ id: spare.id, destinations: [{ type: 'email', address: 'x@cliq.test' }] });
            expect(await hug_warnings_for_edit(spare as never, spare_after as never)).toEqual(["External destinations make spare not huggable: Hugs can't ask it."]);
            expect(await hug_warnings_for_edit(spare_after as never, spare_after as never)).toEqual([]);
        });

        it('installing a team checks its Hug channel names in the realm: unknown ones, and ones leading outside it', async () => {
            const carol = await person();
            await OrgMember.create({ org_id: o.org_id, user_id: carol.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            const name = `t-${uid()}`.slice(0, 30);
            const team = await Team.create({ id: randomUUID(), name, scope: 'acme', description: 't', author_id: o.owner_id, license: 'MIT', visibility: 'public', listed: 1, install_count: 0 } as never);
            const version_id = await publish_version(team.id, '1.0.0', {
                name: `@acme/${name}`,
                phases: [
                    { name: 'review', hug: { channels: ['reviewers', 'devops', '${{ inputs.who }}'] } },
                    { name: 'approve', hug: { channels: ['All realm members', carol.username] } },
                    { name: 'notify', hug: { channels: ['loud', 'empty'] } },
                    { name: 'build' },
                ],
            });
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'loud', destinations: [{ type: 'channel_ref', name: o.bob.username }, { type: 'webhook', url: 'https://hooks.example.test/x' }] });
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'empty', destinations: [{ type: 'cliqhub' }] });
            expect(await hug_channel_warnings(o.org_id, o.realm_id, [{ team: `@acme/${name}`, version_id }])).toEqual([
                { team: `@acme/${name}`, phase: 'review', name: 'devops', problem: 'unknown' },
                { team: `@acme/${name}`, phase: 'approve', name: carol.username, problem: 'not_in_realm', people: [carol.username] },
                { team: `@acme/${name}`, phase: 'notify', name: 'loud', problem: 'not_huggable' },
                { team: `@acme/${name}`, phase: 'notify', name: 'empty', problem: 'no_one' },
            ]);
        });

        it('a person by username, in the realm; a deactivated one isn’t asked', async () => {
            await open({ channels: [o.bob.username] });
            expect(sent()).toEqual([o.bob.email]);
            const dan = await person();
            await in_realm(dan);
            await User.update({ status: 'suspended' } as never, { where: { id: dan.id } });
            await expect(open({ channels: [dan.username] })).rejects.toMatchObject({ status_code: 422, code: 'unknown_channel' });
        });

        it('at most 200 people reach getHugs; more is refused before calling it', async () => {
            const many = Array.from({ length: 201 }, () => ({ id: randomUUID(), username: uid() }));
            await User.bulkCreate(many.map((p) => ({ id: p.id, username: p.username, email: `${p.username}@cliq.test`, display_name: p.username, status: 'active', role: 'user', password_hash: 'x' })) as never);
            await OrgMember.bulkCreate(many.map((p) => ({ org_id: o.org_id, user_id: p.id, role: 'member', status: 'active', joined_at: new Date() })) as never);
            await RealmMember.bulkCreate(many.map((p) => ({ id: randomUUID(), realm_id: o.realm_id, member_type: 'user', member_id: p.id, role: 'operator', created_at: Date.now() })) as never);
            await NotificationService.create_channel({ realm_id: o.realm_id, name: 'crowd', destinations: many.map((p) => ({ type: 'channel_ref', name: p.username })) });
            await expect(open({ channels: ['crowd'] })).rejects.toMatchObject({ status_code: 422, code: 'too_many_people' });
            expect(fake.calls).not.toContain('hugs/create');
        });
    });

    it('getHugs down: 503 (cliqd retries); the token refused: 502; the org not set up yet: 503, and it is marked', async () => {
        fake.fail_with = 401;
        await expect(open()).rejects.toMatchObject({ status_code: 502, code: 'gethugs_auth' });
        fake.fail_with = null;

        const bare = await reconciled_org();
        await get_sequelize().query('DELETE FROM cliq.gethugs_links WHERE org_id = :org_id', { replacements: { org_id: bare.org_id } });
        await get_sequelize().query('DELETE FROM cliq.gethugs_sync WHERE org_id = :org_id', { replacements: { org_id: bare.org_id } });
        await expect(HugsService.create({ hug_id: randomUUID(), run_id: 'run-x', daemon_id: 'd', realm_id: bare.realm_id, phase: 'p', iteration: 0, spec: spec(), actor_id: null } as never))
            .rejects.toMatchObject({ status_code: 503, code: 'gethugs_not_ready' });
        const [marks] = await get_sequelize().query('SELECT 1 FROM cliq.gethugs_sync WHERE org_id = :org_id', { replacements: { org_id: bare.org_id } });
        expect(marks).toHaveLength(1);
    });

    it('getHugs unavailable: 503', async () => {
        fake.fail_with = 503;
        await expect(open()).rejects.toMatchObject({ status_code: 503, code: 'gethugs_unavailable' });
    }, 60_000);

    it('refuses an invalid spec, one without an expiry, and one from an older cliq (templates): 422', async () => {
        await expect(open({ files: [{ name: 'x' }, { name: 'x' }] })).rejects.toMatchObject({ status_code: 422, message: expect.stringContaining("'x' is listed twice") });
        await expect(open({ params: { big: 'x'.repeat(257 * 1024) } })).rejects.toMatchObject({ status_code: 422, message: expect.stringContaining('params is larger') });
        await expect(open({ hug: { name: 'Bad Name' } })).rejects.toMatchObject({ status_code: 422 });
        await expect(open({ expires_in_min: undefined })).rejects.toMatchObject({ status_code: 422, message: expect.stringContaining('expires') });
        await expect(open({ expires_in_min: 10_081 })).rejects.toMatchObject({ status_code: 422 });
        await expect(open({ hug: undefined, template: 'form' })).rejects.toMatchObject({ status_code: 422, code: 'invalid_hug', message: expect.stringContaining('update cliq') });
        expect(fake.hugs).toHaveLength(0);
    });

    it('a run’s Hugs (hugs/get { run_id }): every round of every phase, oldest first, any status, with iteration and outcome', async () => {
        const run_id = `run-${uid()}`;
        const round1 = await open({}, { run_id, phase: 'review', iteration: 0 });
        await HugsService.close({ hug_id: round1.hug_id, outcome: 'Rejected by Ann', daemon_id: 'daemon-1' });
        await Hug.update({ outcome: 'Rejected by Ann' }, { where: { id: round1.hug_id } });
        const round2 = await open({}, { run_id, phase: 'review', iteration: 1 });
        const other = await open({}, { run_id: `run-${uid()}` });
        const { hugs, total } = await HugsService.list_for_run({ user_id: o.bob.id, run_id });
        expect(total).toBe(2);
        expect(hugs.map((h) => [h.hug_id, h.phase, h.iteration, h.status, h.outcome])).toEqual([
            [round1.hug_id, 'review', 0, 'closed', 'Rejected by Ann'],
            [round2.hug_id, 'review', 1, 'open', null],
        ]);
        expect(hugs.some((h) => h.hug_id === other.hug_id)).toBe(false);
        expect((await HugsService.list_for_run({ user_id: o.bob.id, run_id, statuses: ['open'] })).hugs.map((h) => h.hug_id)).toEqual([round2.hug_id]);
        expect(HugsGetInput.safeParse({ run_id }).success).toBe(true);
        expect(HugsGetInput.safeParse({}).success).toBe(false);
    });

    it('unused team hug bundles are swept; those of open or recently closed Hugs, new ones and just-resolved ones stay', async () => {
        const day = 24 * 60 * 60 * 1000;
        const stored = async (name: string) => {
            const { sha256 } = await HugBundlesService.store(bundle_of(name, uid()), null);
            await HugBundle.update({ created_at: new Date(Date.now() - 2 * day), last_used_at: new Date(Date.now() - 2 * day) }, { where: { sha256 } });
            return sha256;
        };
        const unused = await stored('sweep-unused');
        const old_closed = await stored('sweep-old');
        const recent_closed = await stored('sweep-recent');
        const old_open = await stored('sweep-open');
        const fresh = (await HugBundlesService.store(bundle_of('sweep-fresh', uid()), null)).sha256;
        // Old, but a Hug being opened just resolved it (its row isn't written yet): it stays.
        const resolving = await stored('sweep-resolving');
        await HugBundlesService.resolve({ name: 'sweep-resolving', sha256: resolving }, { may_upload: false, realm_id: 'r' });
        for (const [sha256, days] of [[old_closed, 100], [recent_closed, 10]] as const) {
            const { hug_id } = await open();
            await Hug.update({ hug_sha256: sha256, status: 'closed', closed_at: new Date(Date.now() - days * day) }, { where: { id: hug_id } });
        }
        // An open Hug keeps its bundle however old both are.
        const { hug_id: open_id } = await open();
        await Hug.update({ hug_sha256: old_open, created_at: new Date(Date.now() - 200 * day) }, { where: { id: open_id } });
        expect(await HugBundlesService.sweep_unused()).toBeGreaterThanOrEqual(2);
        const left = (await HugBundle.findAll({ where: { sha256: [unused, old_closed, recent_closed, old_open, fresh, resolving] }, raw: true })).map((b) => b.sha256);
        expect(left.sort()).toEqual([recent_closed, old_open, fresh, resolving].sort());
        expect(await HugBundlesService.read_files(unused)).toBeNull();
        expect(await HugBundlesService.read_files(recent_closed)).not.toBeNull();
    });

    describe('run files shown with a Hug (PLAN-gethugs-step5-files.md)', () => {
        // Files go to a local folder, never to the object store a developer's shell may point at (S3_*).
        const saved: Record<string, string | undefined> = {};
        beforeAll(() => {
            for (const k of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'STORAGE_BACKEND', 'ARTIFACTS_LOCAL_DIR']) saved[k] = process.env[k];
            for (const k of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) delete process.env[k];
            process.env.STORAGE_BACKEND = 'local';
            process.env.ARTIFACTS_LOCAL_DIR = mkdtempSync(path.join(tmpdir(), 'gethugs-files-'));
        });
        afterAll(() => {
            if (process.env.ARTIFACTS_LOCAL_DIR?.includes('gethugs-files-')) rmSync(process.env.ARTIFACTS_LOCAL_DIR, { recursive: true, force: true });
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        });

        /** A running run of a daemon, with one ready run file. */
        async function run_with_file(text = 'quarterly numbers') {
            const run_id = `run-${uid()}`;
            const daemon_id = `daemon-${uid()}`;
            const workspace_id = `ws-${uid()}`;
            await Daemon.create({ id: daemon_id, api_key_hash: 'h', hostname: 'd', ip: '127.0.0.1', port: 4900, public_url: 'http://127.0.0.1:4900', status: 'online', last_heartbeat: Date.now(), capacity: 5, created_at: Date.now(), last_registered_at: Date.now() } as never);
            await Workspace.create({ id: workspace_id, path: `/tmp/${workspace_id}`, created_at: Date.now(), updated_at: Date.now() } as never);
            await Run.create({ run_id, workspace_id, team_id: 't', state: 'running', started_at: Date.now(), realm_id: o.realm_id, daemon_id } as never);
            const bytes = Buffer.from(text);
            const file = await new ArtifactStorageService().upload({
                stream: Readable.from([bytes]), content_length: bytes.length, content_type: 'text/plain', name: 'report.txt',
                target: { kind: 'run', run_id, phase: 'review' }, uploaded_by: null,
            });
            return { run_id, daemon_id, file };
        }
        const attachment = (f: { artifact_id: string; name: string; size: number; content_type: string; sha256: string }) =>
            ({ artifact_id: f.artifact_id, name: f.name, size: f.size, content_type: f.content_type, sha256: f.sha256 });

        it("an attachment becomes a document of the workspace, attached with its run file id as its ref (which a document block names); uploaded once, a retry reuses it", async () => {
            const { run_id, daemon_id, file } = await run_with_file();
            const hug_id = randomUUID();
            const over = {
                attachments: [attachment(file)],
                params: { prompt: 'Approve?', context: [{ type: 'text', text: 'See the report' }, { type: 'document', ref: file.artifact_id, label: 'Report' }] },
            };
            await open(over, { hug_id, run_id, daemon_id });
            expect(fake.documents).toHaveLength(1);
            const doc = fake.documents[0]!;
            expect([doc.name, new TextDecoder().decode(doc.bytes), doc.workspace_id]).toEqual(['report.txt', 'quarterly numbers', fake.hugs[0]!.workspace_id]);
            expect(fake.hugs[0]!.body.attachments).toEqual([{ document_id: doc.document_id, ref: file.artifact_id }]);
            // Params go to getHugs unchanged: the block names the file by the ref it is attached with.
            expect(fake.hugs[0]!.body.params.context).toEqual([{ type: 'text', text: 'See the report' }, { type: 'document', ref: file.artifact_id, label: 'Report' }]);
            // Core's row keeps cliq's own attachments.
            expect((await Hug.findByPk(hug_id, { raw: true }))!.attachments).toEqual([attachment(file)]);

            await Hug.destroy({ where: { id: hug_id } });
            await open(over, { hug_id, run_id, daemon_id });
            expect(fake.calls.filter((c) => c === 'documents/upload')).toHaveLength(1);
            await Run.destroy({ where: { run_id } });
        });

        it('files in an answer come back as ready run files of the Hug’s slots, in cliq’s shape; each once', async () => {
            const { run_id, daemon_id } = await run_with_file();
            const hug_id = randomUUID();
            await open({ files: [{ name: 'attachment' }, { name: 'docs', multiple: true }] }, { hug_id, run_id, daemon_id });
            const g_id = (await Hug.findByPk(hug_id, { raw: true }))!.gethugs_id!;
            const bob = fake.user_by_ref(fake.org_by_ref(`org:${o.org_id}`)!.id, `user:${o.bob.id}`)!.id;
            const one = fake.answer_file(g_id, 'attachment', 'notes.txt', 'hello from bob');
            const two = fake.answer_file(g_id, 'docs', 'a.txt', 'A');
            const three = fake.answer_file(g_id, 'docs', 'b.txt', 'BB');
            fake.respond(g_id, bob, { name: 'Bob', attachment: one, docs: [two, three] });
            const feed = fake.feed.filter((e) => e.type === 'hug.responded').at(-1)!;
            expect(await gethugs_apply(feed as never)).toBe(true);

            const [event] = await HugEventRow.findAll({ where: { hug_id }, raw: true });
            const values = (event!.payload as { response: { values: Record<string, any> } }).response.values;
            expect(values.name).toBe('Bob');
            expect(Object.keys(values.attachment).sort()).toEqual(['artifact_id', 'content_type', 'document_id', 'name', 'sha256', 'size']);
            expect(values.attachment).toMatchObject({ document_id: one.document_id, name: 'notes.txt', size: 14, content_type: 'text/plain' });
            expect(values.docs.map((d: { name: string; size: number }) => [d.name, d.size])).toEqual([['a.txt', 1], ['b.txt', 2]]);
            const stored = await StoredArtifact.findByPk(values.attachment.artifact_id, { raw: true });
            expect(stored).toMatchObject({ run_id, source: 'hug', hug_id, hug_requested_input: 'attachment', uploaded_by: o.bob.id });
            const back = await new ArtifactStorageService().download(values.attachment.artifact_id, null);
            expect(Buffer.from(await new Response(back.body).arrayBuffer()).toString()).toBe('hello from bob');

            // The same event again: nothing stored again; a changed answer that keeps a file reuses its run file.
            const files_before = await StoredArtifact.count({ where: { hug_id } });
            expect(await gethugs_apply(feed as never)).toBe(false);
            fake.respond(g_id, bob, { name: 'Bob', attachment: one, docs: [] });
            await gethugs_apply(fake.feed.filter((e) => e.type === 'hug.responded').at(-1)! as never);
            expect(await StoredArtifact.count({ where: { hug_id } })).toBe(files_before);
            await Run.destroy({ where: { run_id } });
        });

        it('a file that can’t be downloaded leaves the answer unapplied — it comes again, files and all', async () => {
            const { run_id, daemon_id } = await run_with_file();
            const hug_id = randomUUID();
            await open({ files: [{ name: 'attachment' }] }, { hug_id, run_id, daemon_id });
            const g_id = (await Hug.findByPk(hug_id, { raw: true }))!.gethugs_id!;
            const bob = fake.user_by_ref(fake.org_by_ref(`org:${o.org_id}`)!.id, `user:${o.bob.id}`)!.id;
            fake.respond(g_id, bob, { name: 'Bob', attachment: fake.answer_file(g_id, 'attachment', 'n.txt', 'x') });
            const feed = fake.feed.filter((e) => e.type === 'hug.responded').at(-1)!;
            fake.fail_with = 503;
            await expect(gethugs_apply(feed as never)).rejects.toThrow();
            fake.fail_with = null;
            expect(await HugEventRow.count({ where: { hug_id } })).toBe(0);
            expect((await Hug.findByPk(hug_id, { raw: true }))!.gethugs_seq).toBe(0);
            expect(await gethugs_apply(feed as never)).toBe(true);
            expect(await HugEventRow.count({ where: { hug_id } })).toBe(1);
            await Run.destroy({ where: { run_id } });
        }, 60_000);

        it('a file that is not a file of the run is refused', async () => {
            const a = await run_with_file();
            const b = await run_with_file();
            await expect(open({ attachments: [attachment(a.file)] }, { run_id: b.run_id, daemon_id: b.daemon_id }))
                .rejects.toMatchObject({ status_code: 422, code: 'invalid_hug' });
            expect(fake.documents).toHaveLength(0);
            await Run.destroy({ where: { run_id: [a.run_id, b.run_id] } });
        });
    });

    describe('close, progress, the run’s end', () => {
        it('the daemon that opened it closes it in getHugs; Core’s row takes getHugs’ status; another daemon may not', async () => {
            const { hug_id } = await open();
            await expect(HugsService.close({ hug_id, outcome: 'approved', daemon_id: 'other' })).rejects.toMatchObject({ status_code: 403 });
            expect(await HugsService.close({ hug_id, outcome: 'approved', daemon_id: 'daemon-1' })).toEqual({ status: 'closed' });
            expect(fake.hugs[0]).toMatchObject({ status: 'closed', outcome: 'approved' });
            expect((await Hug.findByPk(hug_id, { raw: true }))!).toMatchObject({ status: 'closed', outcome: 'approved' });
        });

        it('hugs/update: the status line goes to getHugs; only the daemon that opened it; an ended Hug is left alone', async () => {
            const { hug_id } = await open();
            expect(await HugsService.update({ hug_id, daemon_id: 'daemon-1', progress: '  2 of 3   answered ' })).toEqual({ status: 'open' });
            expect(fake.hugs[0]!.progress).toBe('2 of 3 answered');
            expect((await Hug.findByPk(hug_id, { raw: true }))!.progress).toBe('2 of 3 answered');
            await expect(HugsService.update({ hug_id, daemon_id: 'other', progress: 'nope' })).rejects.toMatchObject({ status_code: 403 });
            await expect(HugsService.update({ hug_id: 'nope', daemon_id: 'daemon-1', progress: 'x' })).rejects.toMatchObject({ status_code: 404 });
            await HugsService.close({ hug_id, outcome: 'approved', daemon_id: 'daemon-1' });
            expect(await HugsService.update({ hug_id, daemon_id: 'daemon-1', progress: 'late' })).toEqual({ status: 'closed' });
            expect(fake.hugs[0]!.progress).toBe('2 of 3 answered');
        });

        it('the run’s end cancels its open Hugs with one call by ref_id; again, nothing to do', async () => {
            const run_id = `run-${uid()}`;
            await open({}, { run_id });
            await open({}, { run_id });
            const other = await open();
            expect(await HugsService.cancel_for_run(run_id)).toBe(2);
            expect(fake.calls.filter((c) => c === 'hugs/cancel')).toHaveLength(1);
            expect(fake.hugs.map((h) => h.status)).toEqual(['cancelled', 'cancelled', 'open']);
            expect(await Hug.count({ where: { run_id, status: 'cancelled' } })).toBe(2);
            expect((await Hug.findByPk(other.hug_id, { raw: true }))!.status).toBe('open');
            expect(await HugsService.cancel_for_run(run_id)).toBe(0);
            expect(fake.calls.filter((c) => c === 'hugs/cancel')).toHaveLength(1);
        });

        it('the crash paths end a run’s Hugs too: a daemon restart (crash_stale) and the reaper', async () => {
            const make_run = async () => {
                const run_id = `run-${uid()}`;
                const daemon_id = `daemon-${uid()}`;
                const workspace_id = `ws-${uid()}`;
                await Daemon.create({ id: daemon_id, api_key_hash: 'h', hostname: 'd', ip: '127.0.0.1', port: 4900, public_url: 'http://127.0.0.1:4900', status: 'online', last_heartbeat: Date.now(), capacity: 5, created_at: Date.now(), last_registered_at: Date.now() } as never);
                await Workspace.create({ id: workspace_id, path: `/tmp/${workspace_id}`, created_at: Date.now(), updated_at: Date.now() } as never);
                await Run.create({ run_id, workspace_id, team_id: 't', state: 'running', started_at: Date.now(), realm_id: o.realm_id, daemon_id } as never);
                await open({}, { run_id, daemon_id });
                return { run_id, daemon_id };
            };
            const a = await make_run();
            expect(await RunService.crash_stale(a.daemon_id)).toBe(1);
            expect((await Hug.findOne({ where: { run_id: a.run_id }, raw: true }))!.status).toBe('cancelled');

            const b = await make_run();
            expect(await crash_and_emit(`"run_id" = :run_id`, { run_id: b.run_id }, 'lease expired')).toBe(1);
            expect((await Hug.findOne({ where: { run_id: b.run_id }, raw: true }))!.status).toBe('cancelled');
            expect(fake.hugs.map((h) => h.status)).toEqual(['cancelled', 'cancelled']);
            await Run.destroy({ where: { run_id: [a.run_id, b.run_id] } });
            await Daemon.destroy({ where: { id: [a.daemon_id, b.daemon_id] } });
        });
    });

    describe('events from getHugs (PLAN-gethugs-step4-answers.md)', () => {
        const events = async (hug_id: string) => (await HugEventRow.findAll({ where: { hug_id }, order: [['seq', 'ASC']], raw: true }))
            .map((e) => ({ seq: e.seq, type: e.type, payload: e.payload }));
        const delivered = async (hug_id: string) => {
            const [rows] = await get_sequelize().query(
                `SELECT payload FROM cliq.command_outbox WHERE endpoint = '/v1/hugs/deliver' AND payload::jsonb->>'hug_id' = :hug_id ORDER BY created_at, (payload::jsonb->>'seq')::int`,
                { replacements: { hug_id } },
            );
            return (rows as Array<{ payload: unknown }>).map((r) => {
                const p = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as { type: string; seq: number };
                return `${p.seq}:${p.type}`;
            });
        };
        const g = async (hug_id: string) => (await Hug.findByPk(hug_id, { raw: true }))!.gethugs_id!;
        const responded = (gethugs_id: string, seq: number, values: Record<string, unknown>) => ({
            type: 'hug.responded', hug: { id: gethugs_id }, seq,
            response: {
                response_id: `rsp_${seq}`, responder: { user_id: 'usr_bob', name: 'Bob in getHugs', external: { source: 'cliqhub', id: `user:${o.bob.id}` } },
                via: ['reviewers'], values, summary: 'Approved', responded_at: 1_795_400_000_000, changed: seq > 1,
            },
        });

        it('an answer reaches the daemon as a response by the cliq person; the same event twice is applied once; a changed answer is its own', async () => {
            const { hug_id } = await open();
            const id = await g(hug_id);
            expect(await gethugs_apply(responded(id, 1, { approved: true }))).toBe(true);
            expect(await gethugs_apply(responded(id, 1, { approved: true }))).toBe(false);
            expect(await gethugs_apply(responded(id, 2, { approved: false }))).toBe(true);
            const got = await events(hug_id);
            expect(got.map((e) => `${e.seq}:${e.type}`)).toEqual(['1:response', '2:response']);
            expect(got[0]!.payload).toEqual({ response: {
                response_id: 'rsp_1', responder: { user_id: o.bob.id, name: o.bob.username }, via: ['reviewers'],
                values: { approved: true }, summary: 'Approved', responded_at: new Date(1_795_400_000_000).toISOString(),
            } });
            expect(await delivered(hug_id)).toEqual(['1:response', '2:response']);
            expect((await Hug.findByPk(hug_id, { raw: true }))!.gethugs_seq).toBe(2);
        });

        it("via comes back in the Hug's cliq channel names (a person's email → every name that led to them, all-workspace → the everyone channel it named); others kept", async () => {
            const { hug_id } = await open({ channels: ['All realm members', o.bob.username, 'reviewers'] });
            const event = responded(await g(hug_id), 1, { decision: 'approve' });
            event.response.via = [o.bob.email, 'all-workspace', 'not-asked'];
            expect(await gethugs_apply(event)).toBe(true);
            const [first] = await events(hug_id);
            expect((first!.payload as { response: { via: string[] } }).response.via).toEqual([o.bob.username, 'reviewers', 'All realm members', 'not-asked']);
        });

        it('Core’s reads (PLAN-gethugs-step6-ui-link.md): the getHugs page, each person’s latest answer, responded', async () => {
            const run_id = `run-${uid()}`;
            const { hug_id } = await open({}, { run_id });
            const id = await g(hug_id);
            await gethugs_apply(responded(id, 1, { approved: true }));
            await gethugs_apply(responded(id, 2, { approved: false }));

            const detail = await HugsService.get(hug_id);
            expect(detail.hug_url).toBe(`http://app.gethugs.test/hugs/${id}`);
            expect(detail.responses).toEqual([{
                response_id: 'rsp_2', responder: { user_id: o.bob.id, name: o.bob.username }, via: ['reviewers'],
                values: { approved: false }, summary: 'Approved', responded_at: new Date(1_795_400_000_000).toISOString(),
            }]);
            expect(detail).not.toHaveProperty('viewer');

            const list = await HugsService.list_for_run({ user_id: o.bob.id, run_id });
            expect(list.hugs.map((h) => [h.hug_url, h.responded])).toEqual([[`http://app.gethugs.test/hugs/${id}`, true]]);
            const others = await HugsService.list_for_run({ user_id: (await person()).id, run_id }).catch(() => ({ hugs: [] }));
            expect(others.hugs.every((h) => !h.responded)).toBe(true);
        });

        it('expired reaches the daemon once; anything after the Hug ended is not delivered', async () => {
            const { hug_id } = await open();
            const id = await g(hug_id);
            expect(await gethugs_apply({ type: 'hug.expired', hug: { id }, seq: 1 })).toBe(true);
            expect((await Hug.findByPk(hug_id, { raw: true }))!.status).toBe('expired');
            await gethugs_apply({ type: 'hug.cancelled', hug: { id }, seq: 2, reason: 'late' });
            await gethugs_apply(responded(id, 3, { approved: true }));
            expect(await delivered(hug_id)).toEqual(['1:expired']);
        });

        it('the run’s end tells the daemon once; getHugs’ own cancel event then changes nothing', async () => {
            const run_id = `run-${uid()}`;
            const { hug_id } = await open({}, { run_id });
            await HugsService.cancel_for_run(run_id);
            expect(await delivered(hug_id)).toEqual(['1:cancelled']);
            expect((await events(hug_id))[0]!.payload).toEqual({ reason: 'The run ended' });
            await gethugs_apply({ type: 'hug.cancelled', hug: { id: await g(hug_id) }, seq: 1, reason: 'The run ended' });
            expect(await delivered(hug_id)).toEqual(['1:cancelled']);
        });

        it('a cancel in getHugs (not the run’s end) reaches the daemon with its reason; closed and other events tell it nothing', async () => {
            const { hug_id } = await open();
            const id = await g(hug_id);
            expect(await gethugs_apply({ type: 'hug.reminded', hug: { id }, seq: null })).toBe(false);
            expect(await gethugs_apply({ type: 'hug.cancelled', hug: { id }, seq: 1, reason: 'Not needed' })).toBe(true);
            expect((await events(hug_id)).map((e) => [e.type, e.payload])).toEqual([['cancelled', { reason: 'Not needed' }]]);

            const other = await open();
            await HugsService.close({ hug_id: other.hug_id, outcome: 'done', daemon_id: 'daemon-1' });
            await gethugs_apply({ type: 'hug.closed', hug: { id: await g(other.hug_id) }, seq: null, outcome: 'done' });
            expect(await delivered(other.hug_id)).toEqual([]);
            expect(await gethugs_apply({ type: 'hug.responded', hug: { id: 'hug_not_ours' }, seq: 1 })).toBe(false);
        });
        it('a daemon catches up on its own Hugs only: events after each cursor, and each Hug’s status', async () => {
            const mine = await open();
            const other = await open({}, { daemon_id: 'daemon-2' });
            await gethugs_apply(responded(await g(mine.hug_id), 1, { approved: true }));
            await gethugs_apply(responded(await g(mine.hug_id), 2, { approved: false }));
            await gethugs_apply(responded(await g(other.hug_id), 1, { approved: true }));
            const out = await HugsService.get_events({ daemon_id: 'daemon-1', cursors: [{ hug_id: mine.hug_id, after_seq: 1 }, { hug_id: other.hug_id, after_seq: 0 }] });
            expect(out.events.map((e) => [e.hug_id, e.seq, e.type])).toEqual([[mine.hug_id, 2, 'response']]);
            expect(out.hugs).toEqual([{ hug_id: mine.hug_id, status: 'open', last_seq: 2 }]);
            expect(out.has_more).toBe(false);
        });

        it('the events of Hugs that ended more than 7 days ago are deleted; an ended Hug still reports how it ended', async () => {
            const old = await open();
            const recent = await open();
            for (const h of [old, recent]) {
                await gethugs_apply(responded(await g(h.hug_id), 1, { approved: true }));
                await HugsService.close({ hug_id: h.hug_id, outcome: 'done', daemon_id: 'daemon-1' });
            }
            await Hug.update({ closed_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) }, { where: { id: old.hug_id } });
            expect(await HugsService.delete_old_events()).toBeGreaterThanOrEqual(1);
            expect(await HugEventRow.count({ where: { hug_id: old.hug_id } })).toBe(0);
            expect(await HugEventRow.count({ where: { hug_id: recent.hug_id } })).toBe(1);
            const out = await HugsService.get_events({ daemon_id: 'daemon-1', cursors: [{ hug_id: old.hug_id, after_seq: 0 }] });
            expect(out.events).toEqual([]);
            expect(out.hugs).toEqual([{ hug_id: old.hug_id, status: 'closed', last_seq: 1 }]);
        });
    });

    describe('the feed reader (PLAN-gethugs-step4-answers.md)', () => {
        const delivered = async (hug_id: string) => {
            const [rows] = await get_sequelize().query(
                `SELECT payload FROM cliq.command_outbox WHERE endpoint = '/v1/hugs/deliver' AND payload::jsonb->>'hug_id' = :hug_id ORDER BY created_at, (payload::jsonb->>'seq')::int`,
                { replacements: { hug_id } },
            );
            return (rows as Array<{ payload: unknown }>).map((r) => {
                const p = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as { type: string; seq: number };
                return `${p.seq}:${p.type}`;
            });
        };
        const g = async (hug_id: string) => (await Hug.findByPk(hug_id, { raw: true }))!.gethugs_id!;
        const bob_in_gethugs = () => fake.user_by_ref(fake.org_by_ref(`org:${o.org_id}`)!.id, `user:${o.bob.id}`)!.id;
        const read = () => run_gethugs_feed(gethugs_partner()!, { wait_s: 0 });
        const set_cursor = (cursor: string | null) => cursor === null
            ? get_sequelize().query(`DELETE FROM cliq.settings WHERE key = 'gethugs.feed_cursor'`)
            : get_sequelize().query(`UPDATE cliq.settings SET value = :cursor WHERE key = 'gethugs.feed_cursor'`, { replacements: { cursor } });

        beforeEach(async () => { await set_cursor(null); });
        afterAll(async () => { await set_cursor(null); });

        it('starts from now (recovering open Hugs), then applies each answer once; a restart that re-reads applies nothing twice', async () => {
            const { hug_id } = await open();
            fake.respond(await g(hug_id), bob_in_gethugs(), { approved: true });
            // No cursor yet: the feed starts at its end, and the open Hug re-reads its own events.
            expect(await read()).toMatchObject({ ran: true, recovered: true, applied: 1 });
            expect(await delivered(hug_id)).toEqual(['1:response']);

            fake.respond(await g(hug_id), bob_in_gethugs(), { approved: false });
            expect(await read()).toMatchObject({ applied: 1, recovered: false });
            expect(await delivered(hug_id)).toEqual(['1:response', '2:response']);

            await set_cursor('0');
            expect(await read()).toMatchObject({ applied: 0 });
            expect(await delivered(hug_id)).toEqual(['1:response', '2:response']);
        });

        it('an answer given before Core stored its row arrives with the catch-up after create, once', async () => {
            await read();
            fake.on_create = (h) => fake.respond(h.id, bob_in_gethugs(), { approved: true });
            const { hug_id } = await open();
            fake.on_create = null;
            expect(await delivered(hug_id)).toEqual(['1:response']);
            await read();
            expect(await delivered(hug_id)).toEqual(['1:response']);
        });

        it('an expired cursor: start again from now and re-read the open Hugs — what came meanwhile arrives once', async () => {
            const { hug_id } = await open();
            await read();
            fake.respond(await g(hug_id), bob_in_gethugs(), { approved: true });
            fake.expire(await g(hug_id));
            fake.feed_kept_from = fake.feed.length + 1;
            expect(await read()).toMatchObject({ recovered: true, applied: 2 });
            expect(await delivered(hug_id)).toEqual(['1:response', '2:expired']);
            expect(await read()).toMatchObject({ applied: 0 });
        });

        it('one reader: while another process holds the lock, nothing is read; other callers’ Hugs are skipped', async () => {
            const other = new pg.Client({ connectionString: database_url });
            await other.connect();
            try {
                await other.query('SELECT pg_advisory_lock($1)', [GETHUGS_FEED_LOCK_KEY]);
                expect(await read()).toEqual({ ran: false, applied: 0, recovered: false });
                await other.query('SELECT pg_advisory_unlock($1)', [GETHUGS_FEED_LOCK_KEY]);
            } finally {
                await other.end();
            }
            await read();
            fake.feed.push({ id: 'evt_x', type: 'hug.responded', seq: 1, hug: { id: 'hug_someone_elses', ref_id: null, status: 'open' } });
            expect(await read()).toMatchObject({ ran: true, applied: 0 });
        });
    });

    describe('sign-in links (PLAN-gethugs-step7-sign-in.md)', () => {
        let public_key: CryptoKey;
        let kid: string;
        beforeAll(async () => {
            const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
            public_key = pair.publicKey as CryptoKey;
            kid = await calculateJwkThumbprint(await exportJWK(pair.publicKey));
            process.env.GETHUGS_SIGNIN_JWK = JSON.stringify(await exportJWK(pair.privateKey));
            process.env.GETHUGS_PARTNER_ID = 'prt_test';
        });
        afterAll(() => {
            delete process.env.GETHUGS_SIGNIN_JWK;
            delete process.env.GETHUGS_PARTNER_ID;
        });
        const statement_of = (url: string) => {
            expect(url.startsWith('http://app.gethugs.test/sign-in/statement#')).toBe(true);
            return url.split('#')[1]!;
        };

        it('a Hug: a statement for the person, landing on its getHugs page (with its workspace) — exactly getHugs’ claims, 60 s, once', async () => {
            const { hug_id } = await open();
            const row = (await Hug.findByPk(hug_id, { raw: true }))!;
            const g_id = `${row.gethugs_id!}?workspace_id=${row.gethugs_workspace_id!}`; // with its workspace, so a closed Hug opens too
            const { url } = await gethugs_sign_in_link({ user_id: o.bob.id, hug_id });
            const jws = statement_of(url);
            expect(decodeProtectedHeader(jws)).toEqual({ alg: 'EdDSA', kid });
            const { payload } = await jwtVerify(jws, public_key, { issuer: 'prt_test', audience: 'http://app.gethugs.test' });
            expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iss', 'jti', 'next', 'org', 'src', 'sub']);
            expect(payload).toMatchObject({ src: 'cliqhub', org: `org:${o.org_id}`, sub: `user:${o.bob.id}`, next: `/hugs/${g_id}` });
            expect(payload.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(60);
            const again = statement_of((await gethugs_sign_in_link({ user_id: o.bob.id, hug_id })).url);
            expect((await jwtVerify(again, public_key)).payload.jti).not.toBe(payload.jti);
        });

        it('a way back (PLAN-gethugs-partner-ux.md §3): return_url only on CliqHub’s own origin; anything else is dropped', async () => {
            process.env.PUBLIC_APP_URL = 'http://cliqhub.test';
            const claims_of = async (return_url?: string) =>
                (await jwtVerify(statement_of((await gethugs_sign_in_link({ user_id: o.bob.id, org_id: o.org_id, return_url })).url), public_key)).payload;
            expect((await claims_of('http://cliqhub.test/r/ops/runs/1?tab=hugs')).return_url).toBe('http://cliqhub.test/r/ops/runs/1?tab=hugs');
            for (const other of ['https://evil.test/x', 'http://cliqhub.test.evil.test/x', 'http://user:pw@cliqhub.test/x', 'not a url']) {
                expect([other, (await claims_of(other)).return_url]).toEqual([other, undefined]);
            }
            expect(Object.keys(await claims_of()).includes('return_url')).toBe(false);
        });

        it('for getHugs inside CliqHub’s page (§4): the embed’s sign-in page, the same statement', async () => {
            const { url } = await gethugs_sign_in_link({ user_id: o.bob.id, org_id: o.org_id, embed: true });
            expect(url.startsWith('http://app.gethugs.test/embed/prt_test/sign-in/statement#')).toBe(true);
            expect((await jwtVerify(url.split('#')[1]!, public_key)).payload).toMatchObject({ next: '/hugs', org: `org:${o.org_id}` });
        });

        it('the inbox of an org: next /hugs', async () => {
            const { url } = await gethugs_sign_in_link({ user_id: o.bob.id, org_id: o.org_id });
            expect((await jwtVerify(statement_of(url), public_key)).payload).toMatchObject({ next: '/hugs', org: `org:${o.org_id}` });
        });

        it('refused: someone who can’t see the Hug, a non-member, a person not in getHugs yet; no key here is an error', async () => {
            const { hug_id } = await open();
            const stranger = await person();
            await expect(gethugs_sign_in_link({ user_id: stranger.id, hug_id })).rejects.toMatchObject({ status_code: 404 });
            await expect(gethugs_sign_in_link({ user_id: stranger.id, org_id: o.org_id })).rejects.toMatchObject({ status_code: 403 });
            // A member cliqhub hasn't provisioned to getHugs yet.
            await OrgMember.create({ org_id: o.org_id, user_id: stranger.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            await expect(gethugs_sign_in_link({ user_id: stranger.id, org_id: o.org_id })).rejects.toMatchObject({ status_code: 409, code: 'not_in_gethugs' });
            const saved = process.env.GETHUGS_SIGNIN_JWK;
            delete process.env.GETHUGS_SIGNIN_JWK;
            delete process.env.GETHUGS_PARTNER_ID;
            try {
                await expect(gethugs_sign_in_link({ user_id: o.bob.id, org_id: o.org_id })).rejects.toThrow(/Missing required env var/);
            } finally {
                process.env.GETHUGS_SIGNIN_JWK = saved;
                process.env.GETHUGS_PARTNER_ID = 'prt_test';
            }
        });
    });

    describe('unanswered Hugs for the HUGs badge (PLAN-gethugs-partner-ux.md §1)', () => {
        beforeEach(() => gethugs_unanswered_forget());

        it('counts a person’s unanswered Hugs from getHugs, newest first; cached; a feed event refreshes the org', async () => {
            const first = await open({ title: 'First' });
            await open({ title: 'Second' });
            const w = await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id });
            expect([w.total, w.in_gethugs, w.items.map((h) => h.title)]).toEqual([2, true, ['Second', 'First']]);

            // Cached: a new Hug isn't seen until the org's entries are forgotten (by the feed reader, below).
            await open({ title: 'Third' });
            expect((await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id })).total).toBe(2);
            const asks = () => fake.calls.filter((c) => c === 'hugs/get').length;
            const before = asks();
            await run_gethugs_feed(gethugs_partner(), { wait_s: 0 });
            expect((await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id })).total).toBe(3);
            expect(asks()).toBe(before + 1);

            // Bob answers one: once the feed brings it, it's off his count.
            const bob = fake.user_by_ref(fake.org_by_ref(`org:${o.org_id}`)!.id, `user:${o.bob.id}`)!.id;
            fake.respond((await Hug.findByPk(first.hug_id, { raw: true }))!.gethugs_id!, bob, { decision: 'approve' });
            await run_gethugs_feed(gethugs_partner(), { wait_s: 0 });
            const after = await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id, limit: 1 });
            expect([after.total, after.items.map((h) => h.title)]).toEqual([2, ['Third']]);
        });

        it('getHugs down: the last answer (stale), else no count — never an error; a non-member is refused; not in getHugs: 0', async () => {
            await open();
            expect((await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id })).total).toBe(1);
            fake.fail_with = 503;
            gethugs_unanswered_forget('another-org');
            const stale = await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id, limit: 10 });
            expect(stale.total).toBe(1);
            gethugs_unanswered_forget();
            expect(await gethugs_unanswered({ user_id: o.bob.id, org_id: o.org_id })).toEqual({ total: null, items: [], in_gethugs: true });
            fake.fail_with = null;

            const stranger = await person();
            await expect(gethugs_unanswered({ user_id: stranger.id, org_id: o.org_id })).rejects.toMatchObject({ status_code: 403 });
            await OrgMember.create({ org_id: o.org_id, user_id: stranger.id, role: 'member', status: 'active', joined_at: new Date() } as never);
            expect(await gethugs_unanswered({ user_id: stranger.id, org_id: o.org_id })).toEqual({ total: 0, items: [], in_gethugs: false });
        });
    });
});

