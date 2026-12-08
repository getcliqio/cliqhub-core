/**
 * Scheduled runs (PLAN-scheduled-runs.md): schedules as a realm's resource, and the sweep that fires them into the
 * realm's run queue. The run queue itself (offer to daemons, claim, dispatch) and the team-installed check are mocked;
 * the schedules tables, the sweep's lock, permissions and the recorded fires are real.
 */
import { vi, describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { hub_legacy_uuid } from '../../src/lib/hub_legacy_uuid.js';

vi.mock('../../src/auth/password.js', () => ({
	hash_password: vi.fn().mockResolvedValue('hash'),
	verify_password: vi.fn().mockResolvedValue(true),
}));

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { RealmService } from '../../src/services/realm.service.js';
import { DispatchService } from '../../src/services/dispatch.service.js';
import { ScheduleService, WAIT_FOR_DAEMON_MS, MAX_SCHEDULES_PER_REALM } from '../../src/services/schedule.service.js';
import { run_schedule_sweep } from '../../src/services/schedule_sweep.service.js';
import { HubEvent, Realm, RealmMember, Run, Workspace } from '../../src/models/index.js';

const has_postgres = await postgres_reachable();
const OWNER = hub_legacy_uuid(1);
const OTHER = hub_legacy_uuid(2);
const TEAM = '11111111-2222-4333-8444-555555555555';
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const q = async <T = Record<string, unknown>>(sql: string, replacements: Record<string, unknown> = {}) =>
	await get_sequelize().query(sql, { replacements, type: 'SELECT' as never }) as unknown as T[];

describe.skipIf(!has_postgres)('scheduled runs', () => {
	let realm_id: string;
	let online: string[];
	let enqueued: Array<Record<string, unknown>>;

	beforeAll(async () => {
		if (!has_postgres) return;
		process.env.CLIQ_BFF_LOG_LEVEL = 'error';
		await open_test_control_plane_store();
	});
	beforeEach(async () => {
		if (!has_postgres) return;
		await get_sequelize().query('DELETE FROM cliq.schedules');
		realm_id = (await RealmService.create(OWNER, `s-${uid()}`.slice(0, 40), 'Schedules')).id;
		online = ['d1'];
		enqueued = [];
		vi.spyOn(DispatchService, 'check_schedulable').mockResolvedValue(undefined);
		vi.spyOn(RealmService, 'list_online_daemon_ids_in_realm').mockImplementation(async () => online);
		vi.spyOn(DispatchService, 'enqueue').mockImplementation(async (input) => {
			const run_id = `run-${uid()}`;
			enqueued.push({ ...input, run_id });
			return { item: { id: randomUUID(), run_id } } as never;
		});
	});
	afterEach(() => vi.restoreAllMocks());
	afterAll(async () => {
		if (!has_postgres) return;
		await get_sequelize().query('DELETE FROM cliq.schedules');
		await RealmMember.destroy({ where: {} });
		await Realm.destroy({ where: {} });
		await close_test_control_plane_store();
	});

	const make = (over: Record<string, unknown> = {}) => ScheduleService.create({
		realm_id, name: 'Nightly parse', team_id: TEAM, inputs: { name: 'x' }, cron: '0 9 * * 1-5', timezone: 'America/Los_Angeles', ...over,
	}, OWNER);
	const due = async (id: string, at = Date.now() - 1000) => get_sequelize().query('UPDATE cliq.schedules SET next_run_at = :at WHERE id = :id', { replacements: { id, at } });
	const fires = async (id: string) => q<{ result: string; reason: string | null; run_id: string | null }>('SELECT result, reason, run_id FROM cliq.schedule_fires WHERE schedule_id = :id ORDER BY id', { id });

	it('create: owned by its creator, on, its next time worked out; bad times and other people are refused', async () => {
		const s = await make();
		expect(s).toMatchObject({ realm_id, name: 'Nightly parse', owner_id: OWNER, enabled: true, overlap: 'skip', last_result: null });
		expect(s.next_run_at).toBeGreaterThan(Date.now());
		expect(new Date(s.next_run_at!).getUTCMinutes()).toBe(0);
		await expect(make({ cron: '* * * * *' })).rejects.toMatchObject({ status_code: 422, code: 'invalid_schedule' });
		await expect(make({ timezone: 'Mars/Olympus' })).rejects.toMatchObject({ status_code: 422 });
		await expect(ScheduleService.create({ realm_id, name: 'x', team_id: TEAM, cron: '0 9 * * *', timezone: 'UTC' }, OTHER)).rejects.toMatchObject({ status_code: 403 });
	});

	it('at most 50 in a realm', async () => {
		const now = Date.now();
		for (let i = 0; i < MAX_SCHEDULES_PER_REALM; i++) {
			await get_sequelize().query(`INSERT INTO cliq.schedules (id, realm_id, name, team_id, cron, timezone, owner_id, created_by, created_at, updated_at) VALUES (:id, :realm_id, 'x', :team, '0 9 * * *', 'UTC', :o, :o, :now, :now)`, { replacements: { id: randomUUID(), realm_id, team: TEAM, o: OWNER, now } });
		}
		await expect(make()).rejects.toMatchObject({ status_code: 422, code: 'too_many_schedules' });
	});

	it('the sweep fires a due schedule into the run queue as its owner, records it, and works out the next time from now', async () => {
		const s = await make();
		await due(s.schedule_id, Date.now() - 3 * 86_400_000); // missed for days: fires once, not a burst
		expect(await run_schedule_sweep()).toBe(1);
		expect(enqueued).toHaveLength(1);
		expect(enqueued[0]).toMatchObject({ realm_id, kind: 'run', user_id: OWNER, payload: expect.objectContaining({ team_id: TEAM, inputs: { name: 'x' }, schedule_id: s.schedule_id, run_name: expect.stringMatching(/^nightly-parse-\d{4}-\d{2}-\d{2}-\d{4}$/) }) });
		const after = (await ScheduleService.find(s.schedule_id))!;
		expect(after).toMatchObject({ last_result: 'started', last_run_id: enqueued[0]!.run_id, waiting_since: null });
		expect(after.next_run_at).toBeGreaterThan(Date.now());
		expect(await fires(s.schedule_id)).toEqual([{ result: 'started', reason: null, run_id: enqueued[0]!.run_id }]);
		// Not due again: nothing more.
		await run_schedule_sweep();
		expect(enqueued).toHaveLength(1);
		// Recorded first, then its event for rules.
		expect(await HubEvent.count({ where: { type: 'schedule.fired', realm_id } })).toBe(1);
	});

	it('two sweeps at once (two Core instances): the schedule fires once', async () => {
		const s = await make();
		await due(s.schedule_id);
		const results = await Promise.all([run_schedule_sweep(), run_schedule_sweep()]);
		expect(results.filter((r) => r === null)).toHaveLength(1);
		expect(enqueued).toHaveLength(1);
	});

	it('overlap skip: not while its last run is still going; allow fires anyway', async () => {
		const s = await make();
		const run_id = `run-${uid()}`;
		const workspace_id = `ws-${uid()}`;
		await Workspace.create({ id: workspace_id, path: `/tmp/${workspace_id}`, created_at: Date.now(), updated_at: Date.now() } as never);
		await Run.create({ run_id, workspace_id, team_id: 't', state: 'running', started_at: Date.now(), realm_id } as never);
		await get_sequelize().query('UPDATE cliq.schedules SET last_run_id = :run_id WHERE id = :id', { replacements: { run_id, id: s.schedule_id } });
		await due(s.schedule_id);
		await run_schedule_sweep();
		expect(enqueued).toHaveLength(0);
		expect((await ScheduleService.find(s.schedule_id))!).toMatchObject({ last_result: 'skipped', last_reason: 'its last run is still going' });

		await ScheduleService.update({ schedule_id: s.schedule_id, overlap: 'allow' }, OWNER);
		await due(s.schedule_id);
		await run_schedule_sweep();
		expect(enqueued).toHaveLength(1);
		await Run.destroy({ where: { run_id } });
		await Workspace.destroy({ where: { id: workspace_id } });
	});

	it('no daemon online: it waits up to 10 minutes, fires when one comes back; after that it’s missed', async () => {
		const s = await make();
		online = [];
		const t0 = Date.now();
		await due(s.schedule_id, t0 - 1000);
		await run_schedule_sweep(t0);
		expect((await ScheduleService.find(s.schedule_id))!).toMatchObject({ waiting_since: t0, last_result: null });
		online = ['d1'];
		await run_schedule_sweep(t0 + 60_000);
		expect(enqueued).toHaveLength(1);
		expect((await ScheduleService.find(s.schedule_id))!).toMatchObject({ waiting_since: null, last_result: 'started' });

		online = [];
		const t1 = Date.now();
		await due(s.schedule_id, t1 - 1000);
		await run_schedule_sweep(t1);
		await run_schedule_sweep(t1 + WAIT_FOR_DAEMON_MS + 1000);
		expect((await ScheduleService.find(s.schedule_id))!).toMatchObject({ waiting_since: null, last_result: 'missed', last_reason: 'no daemon online in this realm' });
		expect(await HubEvent.count({ where: { type: 'schedule.missed', realm_id } })).toBe(1);
	});

	it('an owner who may no longer start runs there: the schedule pauses itself and says why', async () => {
		const s = await make();
		await get_sequelize().query('UPDATE cliq.schedules SET owner_id = :o WHERE id = :id', { replacements: { o: OTHER, id: s.schedule_id } });
		await due(s.schedule_id);
		await run_schedule_sweep();
		expect(enqueued).toHaveLength(0);
		expect((await ScheduleService.find(s.schedule_id))!).toMatchObject({ enabled: false, paused_reason: 'its owner can no longer start this team’s runs in this realm', last_result: 'paused' });
		// Paused: the sweep leaves it alone.
		await due(s.schedule_id);
		await run_schedule_sweep();
		expect(await fires(s.schedule_id)).toHaveLength(1);
	});

	it('update: owner or realm admin; switching on clears a pause and works out the next time; take over makes an admin the owner', async () => {
		const s = await make();
		await expect(ScheduleService.update({ schedule_id: s.schedule_id, name: 'Nope' }, OTHER)).rejects.toMatchObject({ status_code: 403 });
		const off = await ScheduleService.update({ schedule_id: s.schedule_id, enabled: false }, OWNER);
		expect(off).toMatchObject({ enabled: false, paused_reason: null });
		const on = await ScheduleService.update({ schedule_id: s.schedule_id, enabled: true, cron: '30 6 * * *', timezone: 'UTC' }, OWNER);
		expect(on.enabled).toBe(true);
		expect(new Date(on.next_run_at!).getUTCHours()).toBe(6);
		expect(new Date(on.next_run_at!).getUTCMinutes()).toBe(30);
		// The realm's owner is its admin: may take it over.
		const took = await ScheduleService.update({ schedule_id: s.schedule_id, take_over: true }, OWNER);
		expect(took.owner_id).toBe(OWNER);
		await expect(ScheduleService.update({ schedule_id: s.schedule_id, cron: '* * * * *' }, OWNER)).rejects.toMatchObject({ code: 'invalid_schedule' });
	});

	it('run_now fires once now (its next time stays); get_by_id lists its fires and next five times; delete removes it', async () => {
		const s = await make();
		const out = await ScheduleService.run_now(s.schedule_id, OWNER);
		expect(out).toMatchObject({ result: 'started', run_id: enqueued[0]!.run_id });
		const got = await ScheduleService.get(s.schedule_id);
		expect(got.next_run_at).toBe(s.next_run_at);
		expect(got.fires).toEqual([{ at: expect.any(Number), result: 'started', reason: null, run_id: enqueued[0]!.run_id }]);
		expect(got.upcoming).toHaveLength(5);
		online = [];
		expect(await ScheduleService.run_now(s.schedule_id, OWNER)).toMatchObject({ result: 'missed', reason: 'no daemon online in this realm' });
		await expect(ScheduleService.run_now(s.schedule_id, OTHER)).rejects.toMatchObject({ status_code: 403 });
		await ScheduleService.remove(s.schedule_id, OWNER);
		expect(await ScheduleService.find(s.schedule_id)).toBeNull();
		expect(await q('SELECT 1 FROM cliq.schedule_fires WHERE schedule_id = :id', { id: s.schedule_id })).toHaveLength(0);
	});
});
