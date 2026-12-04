/**
 * Slice 1.3 — audit that RunService state transitions emit lifecycle
 * events onto the Hub event bus exactly once per transition. These
 * events power the JIRA plugin (and any other subscriber) — the
 * plugin needs `run.started` to post an "in progress" comment,
 * `run.completed` to close the issue, `run.failed`/`run.crashed`
 * to reopen it, and the phase.* events to render the "awaiting
 * input" badge.
 *
 * Verification hits the HubEvent row directly rather than the fan-out
 * layer so we're testing the emission contract, not delivery
 * side-effects (which are covered separately by fanout tests).
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { hub_legacy_uuid } from '../../src/lib/hub_legacy_uuid.js';
import { randomUUID } from 'node:crypto';

import { RunService } from '../../src/services/run.service.js';
import { to_run_data } from '../../src/lib/mappers.js';
import { backfill_run_resumed_at, RESUMED_AT_BACKFILL_KEY } from '../../src/models/migrations/control_plane_schema_migrations.js';
import { get_sequelize } from '../../src/lib/sequelize.js';
import { RealmService } from '../../src/services/realm.service.js';
import { ScopeService } from '../../src/services/control_scope_service.js';
import { WorkspaceService } from '../../src/services/workspace.service.js';
import {
    close_test_control_plane_store,
    open_test_control_plane_store,
    postgres_reachable,
} from './helpers/control_plane_store.js';
import { make_daemon_team_row } from './helpers/daemon_team_row.js';
import {
    Daemon,
    HubEvent,
    Realm,
    RealmMember,
    Run,
    RunEvent,
    Setting,
    RunPhase,
} from '../../src/models/index.js';

let workspace_id: string;
let team_id: string;
let scope_id: string;
let realm_id: string;
const daemon_id = randomUUID();
const has_postgres = await postgres_reachable();
const uid = () => `life-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
    if (!has_postgres) return;
    process.env.CLIQ_BFF_LOG_LEVEL = 'error';
    await open_test_control_plane_store();

    const scope = await ScopeService.add(`lc-scope-${uid()}`);
    scope_id = scope.id;
    const team = await make_daemon_team_row(scope_id, `lc-team-${uid()}`, '1.0', null, '{}');
    team_id = team.get('id') as string;
    const { record } = await WorkspaceService.upsert_by_path(`/tmp/lc-ws-${uid()}`);
    workspace_id = record.id;

    await Daemon.create({
        id: daemon_id,
        api_key_hash: 'lc-test',
        user_id: hub_legacy_uuid(1),
        user_email: 'lc@test.local',
        hostname: 'lc-test',
        ip: null, port: null, public_url: null,
        status: 'online',
        last_heartbeat: Date.now(),
        capacity: 5,
        created_at: Date.now(),
        last_registered_at: Date.now(),
    });

    /** Seeded numeric user id — RealmService.create needs a real user row
     *  to resolve/create a personal org for the NOT NULL realms.org_id. */
    const realm = await RealmService.create(hub_legacy_uuid(1), `lc-${uid()}`.slice(0, 40), 'LC');
    realm_id = realm.id;
    // Daemon must be attributed to the realm so RunService.create
    // records realm_id and lifecycle events can route.
    await RealmMember.create({
        id: randomUUID(),
        realm_id,
        member_type: 'daemon',
        member_id: daemon_id,
        role: 'member',
        created_at: Date.now(),
    } as unknown as Record<string, unknown>);
});

beforeEach(async () => {
    if (!has_postgres) return;
    await RunEvent.destroy({ where: {} });
    await RunPhase.destroy({ where: {} });
    await Run.destroy({ where: {} });
    await HubEvent.destroy({ where: {} });
});

afterAll(async () => {
    if (!has_postgres) return;
    await HubEvent.destroy({ where: {} });
    await Run.destroy({ where: {} });
    await RealmMember.destroy({ where: { realm_id } });
    await Realm.destroy({ where: { id: realm_id } });
    await Daemon.destroy({ where: { id: daemon_id } });
    await close_test_control_plane_store();
});

async function events_for(run_id: string): Promise<Array<{ type: string; payload: Record<string, unknown> }>> {
    const rows = await HubEvent.findAll({
        where: { run_id },
        order: [['created_at', 'ASC']],
    });
    return rows.map((r) => {
        let payload: Record<string, unknown> = {};
        try { payload = JSON.parse((r as unknown as { payload_json: string }).payload_json); } catch { /* ignore */ }
        return { type: r.type, payload };
    });
}

describe.skipIf(!has_postgres)('RunService lifecycle events', () => {

    it('create emits run.started once with realm/daemon context', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id,
            daemon_id,
            run_name: 'lc-started',
        });
        const evs = await events_for(run_id);
        expect(evs.map((e) => e.type)).toEqual(['run.started']);
        expect(evs[0].payload.run_name).toBe('lc-started');
        expect(evs[0].payload.team_id).toBe(team_id);
    });

    it('idempotent re-create of an already-running run does not double-emit run.started', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-idem',
        });
        await RunService.create(workspace_id, team_id, {
            run_id, realm_id, daemon_id, run_name: 'lc-idem',
        });
        const evs = await events_for(run_id);
        expect(evs.filter((e) => e.type === 'run.started')).toHaveLength(1);
    });

    it('a run keeps its own history: complete with the event log empty (PLAN-resources-not-events.md)', async () => {
        const { RunHistoryService } = await import('../../src/services/run_history.service.js');
        // No realm or daemon: no event is even emitted, and the history is there anyway.
        const run_id = await RunService.create(workspace_id, team_id, { run_name: 'lc-own-history' });
        await RunService.complete(run_id, 'failed', 'Sub-team failed');
        await RunHistoryService.record_resume_request(run_id, 'design', null);
        await RunService.create(workspace_id, team_id, { run_id, run_name: 'lc-own-history' });
        await RunService.complete(run_id, 'completed');
        await HubEvent.destroy({ where: { run_id } });
        const h = await RunHistoryService.history(run_id);
        expect(h.map((e) => e.type)).toEqual(['run.started', 'run.failed', 'run.resume_requested', 'run.resumed', 'run.completed']);
        expect(h[1]).toMatchObject({ error: 'Sub-team failed' });
        expect(h[2]).toMatchObject({ from_phase: 'design' });
    });

    it('re-create of a terminal run does emit run.started (real transition back into running)', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-restart',
        });
        await RunService.complete(run_id, 'completed');
        await RunService.create(workspace_id, team_id, {
            run_id, realm_id, daemon_id, run_name: 'lc-restart',
        });
        const started = (await events_for(run_id)).filter((e) => e.type === 'run.started');
        expect(started).toHaveLength(2);
    });

    it.each([
        ['completed', 'run.completed'],
        ['failed', 'run.failed'],
        ['cancelled', 'run.cancelled'],
        ['crashed', 'run.crashed'],
    ] as const)('complete(%s) emits %s once', async (state, event_type) => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: `lc-${state}`,
        });
        await RunService.complete(run_id, state, state === 'failed' ? 'boom' : undefined);
        const evs = await events_for(run_id);
        expect(evs.map((e) => e.type)).toContain(event_type);
        const terminal = evs.filter((e) => e.type === event_type);
        expect(terminal).toHaveLength(1);
        if (state === 'failed') {
            expect(terminal[0].payload.error).toBe('boom');
        }
    });

    it('complete is idempotent — re-reporting the same terminal state does not re-emit', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-dup-complete',
        });
        await RunService.complete(run_id, 'completed');
        await RunService.complete(run_id, 'completed');
        await RunService.complete(run_id, 'completed');
        const done = (await events_for(run_id)).filter((e) => e.type === 'run.completed');
        expect(done).toHaveLength(1);
    });

    it('set_awaiting_input raises no event (the phase posts its own Hug); resume emits phase.resumed', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-await',
        });
        // Phase context is required by the schema; simulate the
        // daemon's set-current-phase call.
        await RunService.set_current_pid(run_id, 12345, 'plan');

        await RunService.set_awaiting_input(run_id);
        await RunService.set_awaiting_input(run_id); // Idempotent — no re-emit.
        await RunService.resume(run_id);
        await RunService.resume(run_id); // Idempotent — where clause gates.

        const evs = await events_for(run_id);
        expect(evs.filter((e) => e.type === 'phase.waiting')).toHaveLength(0);
        expect(evs.filter((e) => e.type === 'phase.resumed')).toHaveLength(1);
    });

    it('a phase reported awaiting_input parks the run; runs/resume runs it; activity changes neither (step 5)', async () => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-await-status' });
        await RunService.set_current_pid(run_id, 12345, 'plan');
        const state = async () => (await Run.findByPk(run_id, { raw: true }))!.state;

        // Activity alone: nothing happens to the run.
        await RunService.ingest_events(run_id, daemon_id, realm_id, [{ event_type: 'phase.waiting', phase: 'plan', created_at: Date.now() }]);
        expect(await state()).toBe('running');

        await RunService.update_phases_status(run_id, [{ phase: 'plan', status: 'awaiting_input' }]);
        expect(await state()).toBe('awaiting_input');
        await RunService.ingest_events(run_id, daemon_id, realm_id, [{ event_type: 'phase.resumed', phase: 'plan', created_at: Date.now() }]);
        expect(await state()).toBe('awaiting_input');
        await RunService.resume(run_id);
        expect(await state()).toBe('running');
    });

    it('a send-back reported with the phase status is in the run’s history, with the event log empty (step 5)', async () => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-sent-back' });
        await RunService.update_phases_status(run_id, [{ phase: 'build', status: 'ready', sent_back: { by: 'review', reason: 'Totals off by one.', iteration: 1, max_iterations: 3 } }]);
        await HubEvent.destroy({ where: { run_id } });
        const { RunHistoryService } = await import('../../src/services/run_history.service.js');
        expect(await RunHistoryService.route_backs(run_id)).toEqual([
            expect.objectContaining({ phase: 'build', routed_by: 'review', reason: 'Totals off by one.', iteration: 1, max_iterations: 3 }),
        ]);
        // Send-backs aren't lifecycle entries.
        expect((await RunHistoryService.history(run_id)).map((e) => e.type)).toEqual(['run.started']);
    });

    it('the daemon’s heartbeat renews its live runs’ leases; activity does not (step 6)', async () => {
        const live = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-lease-live' });
        const waiting = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-lease-wait' });
        const ended = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-lease-ended' });
        await RunService.set_awaiting_input(waiting);
        await RunService.complete(ended, 'completed');
        await Run.update({ lease_expires_at: 1 }, { where: { run_id: [live, waiting] } });
        const lease = async (id: string) => Number((await Run.findByPk(id, { raw: true }))!.lease_expires_at ?? 0);

        // Activity keeps nothing alive.
        await RunService.ingest_events(live, daemon_id, realm_id, [{ event_type: 'phase.log', phase: 'plan', created_at: Date.now() }]);
        expect(await lease(live)).toBe(1);

        // Another daemon can't renew them; an ended run isn't renewed.
        expect(await RunService.renew_leases('other-daemon', [live, waiting])).toBe(0);
        expect(await lease(live)).toBe(1);
        expect(await RunService.renew_leases(daemon_id, [live, waiting, ended, live])).toBe(2);
        expect(await lease(live)).toBeGreaterThan(Date.now());
        expect(await lease(waiting)).toBeGreaterThan(Date.now());
        expect((await Run.findByPk(ended, { raw: true }))!.lease_expires_at ?? null).toBeNull();
    });

    it('list_recent ended_since_ms: runs that ended since then, by end time (the dashboard’s last 24 hours)', async () => {
        const recent = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-ended-recent' });
        const old = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-ended-old' });
        const live = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'lc-ended-live' });
        await RunService.complete(recent, 'cancelled');
        await RunService.complete(old, 'completed');
        // Started long ago and ended just now still counts; ended two days ago doesn't.
        await Run.update({ started_at: Date.now() - 3 * 86_400_000 }, { where: { run_id: recent } });
        await Run.update({ completed_at: Date.now() - 2 * 86_400_000 }, { where: { run_id: old } });

        const since = Date.now() - 86_400_000;
        const { runs } = await RunService.list_recent(50, undefined, {
            site_admin: true, realm_id, state: ['completed', 'failed', 'crashed', 'cancelled'], ended_since_ms: since,
        });
        const ids = runs.map((r) => r.run_id);
        expect(ids).toContain(recent);
        expect(ids).not.toContain(old);
        expect(ids).not.toContain(live);
    });

    it('skips emit when run has no realm_id (nothing to route to)', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            daemon_id, run_name: 'lc-no-realm',
        });
        await Run.update({ realm_id: null }, { where: { run_id } });
        await RunService.complete(run_id, 'completed');
        const evs = await events_for(run_id);
        // create still fired run.started (had realm at that moment via
        // daemon attribution) — but complete happened with realm=null,
        // so no run.completed row.
        expect(evs.filter((e) => e.type === 'run.completed')).toHaveLength(0);
    });

    it('crash_stale emits run.crashed for every still-running row on the daemon', async () => {
        const a = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-cs-a',
        });
        const b = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-cs-b',
        });
        await RunService.crash_stale(daemon_id);
        const crashed_a = (await events_for(a)).filter((e) => e.type === 'run.crashed');
        const crashed_b = (await events_for(b)).filter((e) => e.type === 'run.crashed');
        expect(crashed_a).toHaveLength(1);
        expect(crashed_b).toHaveLength(1);
        expect(crashed_a[0].payload.error).toBe('daemon restarted');
    });

    it('lifecycle event payload includes origin when set on the run', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-origin-hub', origin: 'hub',
        });
        const evs = await events_for(run_id);
        const started = evs.find((e) => e.type === 'run.started');
        expect(started).toBeTruthy();
        expect(started!.payload.origin).toBe('hub');

        // Complete and verify the terminal event carries origin too.
        await RunService.complete(run_id, 'completed');
        const after = await events_for(run_id);
        const completed = after.find((e) => e.type === 'run.completed');
        expect(completed).toBeTruthy();
        expect(completed!.payload.origin).toBe('hub');
    });

    it('lifecycle event payload omits origin when run has no origin', async () => {
        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-no-origin',
        });
        const evs = await events_for(run_id);
        const started = evs.find((e) => e.type === 'run.started');
        expect(started).toBeTruthy();
        // origin is conditionally included — absent when null.
        expect(started!.payload).not.toHaveProperty('origin');
    });

    it('reaper emits run.crashed when it collects lease-expired rows', async () => {
        const { _reap_for_tests } = await import(
            '../../src/services/run_reaper.service.js'
        );

        const run_id = await RunService.create(workspace_id, team_id, {
            realm_id, daemon_id, run_name: 'lc-reap',
        });
        // Force the lease to already be expired; the reaper's WHERE
        // clause picks this up on the next scan.
        await Run.update(
            { lease_expires_at: Date.now() - 60_000 },
            { where: { run_id } },
        );

        await _reap_for_tests();

        const crashed = (await events_for(run_id)).filter((e) => e.type === 'run.crashed');
        expect(crashed).toHaveLength(1);
        expect(crashed[0].payload.error).toBe('run lease expired');
    });
});

describe.skipIf(!has_postgres)('Run resumed_at', () => {
    const resumed_at_of = async (run_id: string) => {
        const row = await Run.findByPk(run_id);
        return to_run_data(row!);
    };

    it('a new run has no resumed_at', async () => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'ra-new' });
        expect((await resumed_at_of(run_id)).resumed_at).toBeNull();
    });

    it('re-registering a live run (running or awaiting input) does not set it', async () => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'ra-live' });
        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        await RunService.set_awaiting_input(run_id);
        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        expect((await resumed_at_of(run_id)).resumed_at).toBeNull();
    });

    it.each(['completed', 'failed', 'crashed', 'cancelled'] as const)(
        'an ended (%s) run going live again records resumed_at and keeps started_at', async (state) => {
            const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: `ra-${state}` });
            const first = await resumed_at_of(run_id);
            await RunService.complete(run_id, state);

            const before = Date.now();
            await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
            const after = await resumed_at_of(run_id);

            expect(after.started_at).toBe(first.started_at);
            expect(after.resumed_at).toBeGreaterThanOrEqual(before);
            expect(after.state).toBe('running');
        });

    it('a later re-register of the resumed run keeps its resumed_at; the next resume moves it', async () => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: 'ra-twice' });
        await RunService.complete(run_id, 'crashed', 'daemon unresponsive');
        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        const first_resume = (await resumed_at_of(run_id)).resumed_at!;

        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        expect((await resumed_at_of(run_id)).resumed_at).toBe(first_resume);

        await RunService.complete(run_id, 'failed', 'boom');
        await new Promise((r) => setTimeout(r, 5));
        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        expect((await resumed_at_of(run_id)).resumed_at).toBeGreaterThan(first_resume);
    });
});

describe.skipIf(!has_postgres)('backfill_run_resumed_at (runs resumed before Core API 10)', () => {
    const T0 = 1_760_000_000_000;
    const event = (run_id: string, type: string, at: number) => HubEvent.create({
        id: randomUUID(), type, occurred_at: new Date(at).toISOString(), realm_id, run_id,
        payload_json: '{}', created_at: at,
    } as never);
    const run_started_at = async (name: string) => {
        const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: name });
        await Run.update({ started_at: T0 } as never, { where: { run_id } });
        return run_id;
    };
    const resumed_at = async (run_id: string) => to_run_data((await Run.findByPk(run_id))!).resumed_at;

    beforeEach(async () => {
        await Setting.destroy({ where: { key: RESUMED_AT_BACKFILL_KEY } });
    });

    it('fills each empty run from its latest run.resumed, else its latest run.resume_requested, once', async () => {
        const daemon_reported = await run_started_at('bf-resumed');
        await event(daemon_reported, 'run.resume_requested', T0 + 1_000);
        await event(daemon_reported, 'run.resumed', T0 + 2_000);
        await event(daemon_reported, 'run.resume_requested', T0 + 5_000);
        await event(daemon_reported, 'run.resumed', T0 + 6_000);

        const requested_only = await run_started_at('bf-requested');
        await event(requested_only, 'run.resume_requested', T0 + 3_000);

        const never = await run_started_at('bf-never');
        await event(never, 'run.started', T0 + 10);

        const before_start = await run_started_at('bf-before');
        await event(before_start, 'run.resumed', T0 - 1);

        const already = await run_started_at('bf-already');
        await Run.update({ resumed_at: T0 + 9_000 } as never, { where: { run_id: already } });
        await event(already, 'run.resumed', T0 + 4_000);

        expect(await backfill_run_resumed_at(get_sequelize())).toBe(2);

        expect(await resumed_at(daemon_reported)).toBe(T0 + 6_000);
        expect(await resumed_at(requested_only)).toBe(T0 + 3_000);
        expect(await resumed_at(never)).toBeNull();
        expect(await resumed_at(before_start)).toBeNull();
        expect(await resumed_at(already)).toBe(T0 + 9_000);

        // Runs once: the marker is taken, so a later boot changes nothing.
        await Run.update({ resumed_at: null } as never, { where: { run_id: requested_only } });
        expect(await backfill_run_resumed_at(get_sequelize())).toBe(0);
        expect(await resumed_at(requested_only)).toBeNull();
    });
});
