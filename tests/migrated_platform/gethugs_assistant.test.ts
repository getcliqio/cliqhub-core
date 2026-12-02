/**
 * The Hug Assistant through CliqHub (PLAN-cliq-hug-assistant.md, step 3), against the fake getHugs: a run's Hug offers it
 * when the org has it on with a key (and asks without it while getHugs hasn't caught up); a person's message from the
 * feed goes to the run's daemon as its own delivery — once, with the org's provider and model, never the key — or, for
 * someone who may not view the run, Core refuses through getHugs and nothing is queued; the daemon's reply pieces go to
 * getHugs in order (one reply), are never stored as run events, and only from the daemon that asked.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { FakeGethugs } from '../helpers/fake_gethugs.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { Hug, Org, OrgAgentSetting, OrgMember, OrgRole, RealmMember, User } from '../../src/models/index.js';
import { seed_default_roles_for_org } from '../../src/models/migrations/migrate_org_roles.js';
import { gethugs_partner } from '../../src/services/gethugs.service.js';
import { reset_gethugs_builtins } from '../../src/services/gethugs_hugs.js';
import { gethugs_reconcile } from '../../src/services/gethugs_reconcile.js';
import { assistant_replies, gethugs_assistant_message } from '../../src/services/gethugs_assistant.js';
import { update_hug_assistant } from '../../src/services/hug_assistant_setting.js';
import { HugsService } from '../../src/services/hugs.service.js';
import { NotificationService } from '../../src/services/notification.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { RunService } from '../../src/services/run.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `ga${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!has_postgres)('the Hug Assistant through CliqHub', () => {
    const orgs: string[] = [];
    let fake: FakeGethugs;
    let o: { org_id: string; realm_id: string; owner_id: string; bob: string; cat: string };

    async function person(): Promise<string> {
        const name = uid();
        const id = randomUUID();
        await User.create({ id, username: name, email: `${name}@cliq.test`, display_name: name, status: 'active', role: 'user', password_hash: 'x' } as never);
        return id;
    }
    /** An org in the fake getHugs: owner; Bob (operator of `ops`, asked); Cat (in the org, not in `ops`: may not view its runs). */
    async function reconciled_org() {
        const owner = await person();
        const org = await Org.create({ slug: uid(), display_name: 'Ask', status: 'active', owner_id: owner, activated_at: new Date() } as never);
        orgs.push(org.id);
        await seed_default_roles_for_org(org.id);
        const role = async (slug: string) => (await OrgRole.findOne({ where: { org_id: org.id, slug }, attributes: ['id'], raw: true }))!.id;
        await OrgMember.create({ org_id: org.id, user_id: owner, role: 'admin', role_id: await role('owner'), status: 'active', joined_at: new Date() } as never);
        const [bob, cat] = [await person(), await person()];
        for (const u of [bob, cat]) await OrgMember.create({ org_id: org.id, user_id: u, role: 'member', role_id: await role('member'), status: 'active', joined_at: new Date() } as never);
        await RealmService.create(owner, 'default', 'Main', { org_id: org.id });
        const ops = await RealmService.create(owner, uid(), 'Ops', { org_id: org.id });
        await RealmMember.create({ id: randomUUID(), realm_id: ops.id, member_type: 'user', member_id: bob, role: 'operator', created_at: Date.now() } as never);
        const bob_name = (await User.findByPk(bob, { raw: true }))!.username;
        await NotificationService.create_channel({ realm_id: ops.id, name: 'reviewers', destinations: [{ type: 'channel_ref', name: bob_name }] });
        await gethugs_reconcile(org.id, gethugs_partner());
        return { org_id: org.id, realm_id: ops.id, owner_id: owner, bob, cat };
    }
    const open = (run_id = `run-${uid()}`) => HugsService.create({
        hug_id: randomUUID(), run_id, daemon_id: 'daemon-1', realm_id: o.realm_id, phase: 'review', iteration: 1, actor_id: null,
        spec: { hug: { name: 'approval' }, title: 'Ship it?', params: { question: 'Ship?' }, channels: ['reviewers'], expires_in_min: 60 },
    } as never);
    const turn_on = async () => {
        await update_hug_assistant(o.org_id, { enabled: true, api_key: 'sk-ant-test' }, o.owner_id);
        await gethugs_reconcile(o.org_id, gethugs_partner());
    };
    const g_user = (cliq_id: string) => fake.user_by_ref(fake.org_by_ref(`org:${o.org_id}`)!.id, `user:${cliq_id}`);
    const outbox = async (hug_id: string) =>
        (await get_sequelize().query<{ endpoint: string; payload: string | Record<string, unknown> }>(
            `SELECT endpoint, payload FROM cliq.command_outbox WHERE payload::text LIKE :like ORDER BY created_at`, { replacements: { like: `%${hug_id}%` }, type: 'SELECT' as never },
        )).map((r) => ({ endpoint: r.endpoint, payload: (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown> }));
    const message = (gethugs_id: string, by: { id: string; name: string } | undefined, text: string, message_id = `msg_${uid()}`) => ({
        type: 'hug.assistant_message',
        hug: { id: gethugs_id },
        assistant_message: { thread_id: by?.id ?? 'usr_unknown', message_id, text, by: { user_id: by?.id ?? 'usr_unknown', name: by?.name ?? '?', external: null } },
    });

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
    afterEach(() => vi.unstubAllGlobals());
    afterAll(async () => {
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.hugs WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await OrgAgentSetting.destroy({ where: { org_id: orgs } });
            await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realm_members WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        await close_test_control_plane_store();
    });

    it('a run’s Hug offers it when the org has it on with a key; not otherwise; and asks without it while getHugs hasn’t caught up', async () => {
        await open();
        expect(fake.hugs.at(-1)!.body.assistant).toBeUndefined();
        await update_hug_assistant(o.org_id, { enabled: true }, o.owner_id); // no key yet
        await gethugs_reconcile(o.org_id, gethugs_partner());
        await open();
        expect(fake.hugs.at(-1)!.body.assistant).toBeUndefined();

        await update_hug_assistant(o.org_id, { api_key: 'sk-ant-test' }, o.owner_id);
        const run_id = `run-${uid()}`;
        await open(run_id);
        expect(fake.hugs.at(-1)!.body.assistant).toEqual({ label: 'Ask cliq about this run', scope: { run_id } });

        // On here, not yet in getHugs: the Hug is asked anyway, without it.
        fake.orgs.find((x) => x.id === fake.org_by_ref(`org:${o.org_id}`)!.id)!.assistant_enabled = false;
        await open();
        expect(fake.hugs.at(-1)!.body.assistant).toBeUndefined();
    });

    it('a person who may view the run: their message goes to the run’s daemon as its own delivery, once — provider and model, no key', async () => {
        await turn_on();
        const made = await open();
        const hug = (await Hug.findByPk(made.hug_id))!;
        const bob = g_user(o.bob)!;
        const m = message(hug.gethugs_id!, { id: bob.id, name: 'Bob' }, 'Why did review fail?', 'msg_1');
        await gethugs_assistant_message(m);
        await gethugs_assistant_message(m); // the feed read again: nothing more
        const queued = (await outbox(hug.id)).filter((r) => r.payload.type === 'assistant_message');
        expect(queued).toHaveLength(1);
        expect(queued[0]!.endpoint).toBe('/v1/hugs/deliver');
        expect(queued[0]!.payload).toMatchObject({
            hug_id: hug.id, run_id: hug.run_id, type: 'assistant_message',
            assistant: { thread_id: bob.id, message_id: 'msg_1', text: 'Why did review fail?', by: { user_id: o.bob, name: 'Bob' }, provider: 'anthropic', model: 'claude-opus-5-5' },
        });
        expect(JSON.stringify(queued)).not.toContain('sk-ant-test');
        // Not a Hug event the run's agent would read.
        expect((await get_sequelize().query(`SELECT 1 FROM cliq.hug_events WHERE hug_id = :id AND type LIKE 'assistant%'`, { replacements: { id: hug.id }, type: 'SELECT' as never })).length).toBe(0);
    });

    it('someone who may not view the run: Core refuses through getHugs; nothing reaches the daemon', async () => {
        await turn_on();
        const made = await open();
        const hug = (await Hug.findByPk(made.hug_id))!;
        const cat = g_user(o.cat)!;
        await gethugs_assistant_message(message(hug.gethugs_id!, { id: cat.id, name: 'Cat' }, 'Show me the logs'));
        expect((await outbox(hug.id)).filter((r) => r.payload.type === 'assistant_message')).toEqual([]);
        expect(fake.replies).toEqual([expect.objectContaining({ hug_id: hug.gethugs_id, thread_id: cat.id, text: 'You can’t ask about this run.', end: 'done' })]);
    });

    it('the daemon’s reply pieces go to getHugs in order as one reply, are never stored as run events, and only from the daemon that asked', async () => {
        await turn_on();
        const run_id = `run-${uid()}`;
        const made = await open(run_id);
        const hug = (await Hug.findByPk(made.hug_id))!;
        const piece = (p: Record<string, unknown>) => ({ event_type: 'hug.assistant_reply', payload_json: JSON.stringify({ hug_id: hug.id, thread_id: 'usr_bob', key: 'r1', ...p }), created_at: Date.now() });
        // Other events pass through to be stored as usual; the pieces don't.
        const other = { event_type: 'phase.log', payload_json: JSON.stringify({ line: 'still running' }), created_at: Date.now() };
        expect(await assistant_replies(run_id, 'daemon-1', [piece({ text: 'It failed ', steps: [{ tool: 'get_logs', input_summary: 'review', ok: true }] }), other])).toEqual([other]);
        const r = await RunService.ingest_events(run_id, 'daemon-1', hug.realm_id, [piece({ text: 'on a lint error.', end: 'done' })]);
        expect(r.count).toBe(0); // nothing stored
        expect(fake.replies.map((x) => [x.text, x.first, x.end])).toEqual([['It failed ', true, null], ['on a lint error.', false, 'done']]);
        expect(new Set(fake.replies.map((x) => x.reply_id)).size).toBe(1);
        const stored = await get_sequelize().query(`SELECT payload_json FROM cliq.team_run_events WHERE run_id = :run_id`, { replacements: { run_id }, type: 'SELECT' as never });
        expect(JSON.stringify(stored)).not.toContain('lint error');

        // Another daemon can't reply on this Hug.
        await RunService.ingest_events(run_id, 'daemon-2', hug.realm_id, [piece({ key: 'r2', text: 'Not mine', end: 'done' })]);
        expect(fake.replies).toHaveLength(2);
    });
});
