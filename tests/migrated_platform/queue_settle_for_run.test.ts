/**
 * PLAN-a2a-svantic A1.1 — a dispatch queue item gets its final status when its run ends, whichever way the run
 * ends (complete, fail_if_live, the reaper), so A2A `tasks/get` and `message/stream` read it from the item.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import { hub_legacy_uuid } from '../../src/lib/hub_legacy_uuid.js';
import { RunService } from '../../src/services/run.service.js';
import { QueueService } from '../../src/services/queue.service.js';
import { A2aInvokeService } from '../../src/services/a2a_invoke.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { ScopeService } from '../../src/services/control_scope_service.js';
import { WorkspaceService } from '../../src/services/workspace.service.js';
import { crash_and_emit } from '../../src/services/run_reaper.service.js';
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
    RealmDispatchQueue,
    RealmMember,
    Run,
    RunEvent,
    RunPhase,
} from '../../src/models/index.js';

let workspace_id: string;
let team_id: string;
let realm_id: string;
const daemon_id = randomUUID();
const has_postgres = await postgres_reachable();
const uid = () => `settle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
    if (!has_postgres) return;
    process.env.CLIQ_BFF_LOG_LEVEL = 'error';
    await open_test_control_plane_store();

    const scope = await ScopeService.add(`st-scope-${uid()}`);
    const team = await make_daemon_team_row(scope.id, `st-team-${uid()}`, '1.0', null, '{}');
    team_id = team.get('id') as string;
    const { record } = await WorkspaceService.upsert_by_path(`/tmp/st-ws-${uid()}`);
    workspace_id = record.id;

    await Daemon.create({
        id: daemon_id,
        api_key_hash: 'st-test',
        user_id: hub_legacy_uuid(1),
        user_email: 'st@test.local',
        hostname: 'st-test',
        ip: null, port: null, public_url: null,
        status: 'online',
        last_heartbeat: Date.now(),
        capacity: 5,
        created_at: Date.now(),
        last_registered_at: Date.now(),
    });

    const realm = await RealmService.create(hub_legacy_uuid(1), `st-${uid()}`.slice(0, 40), 'ST');
    realm_id = realm.id;
    await Realm.update({ a2a_enabled: true } as any, { where: { id: realm_id } });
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
    await RealmDispatchQueue.destroy({ where: { realm_id } });
});

afterAll(async () => {
    if (!has_postgres) return;
    await RealmDispatchQueue.destroy({ where: { realm_id } });
    await RunEvent.destroy({ where: {} });
    await RunPhase.destroy({ where: {} });
    await HubEvent.destroy({ where: { realm_id } });
    await Run.destroy({ where: { realm_id } });
    await RealmMember.destroy({ where: { realm_id } });
    await Realm.destroy({ where: { id: realm_id } });
    await Daemon.destroy({ where: { id: daemon_id } });
    await close_test_control_plane_store();
});

/** A claimed queue item whose run is live, as dispatch_claimed_run leaves it. */
async function running_item(): Promise<{ item_id: string; run_id: string }> {
    const run_id = await RunService.create(workspace_id, team_id, { realm_id, daemon_id, run_name: `st-${uid()}` });
    const item = await QueueService.create({
        realm_id,
        kind: 'run',
        payload: { team_id: 'cliq/hello-world' },
        submitted_by: String(hub_legacy_uuid(1)),
    });
    await QueueService.claim(item.id, daemon_id);
    await QueueService.set_results(item.id, { status: 'running', run_id });
    return { item_id: item.id, run_id };
}

describe.skipIf(!has_postgres)('QueueService.settle_for_run (A1.1)', () => {
    it.each([
        ['completed', 'completed', 'completed', null],
        ['failed', 'failed', 'failed', 'boom'],
        ['crashed', 'failed', 'failed', 'run crashed'],
        ['cancelled', 'cancelled', 'canceled', 'run cancelled'],
    ] as const)('RunService.complete(%s) leaves the item %s and tasks/get %s', async (run_state, item_status, task_state, error) => {
        const { item_id, run_id } = await running_item();

        await RunService.complete(run_id, run_state, run_state === 'failed' ? 'boom' : undefined);

        const item = await QueueService.get(item_id);
        expect(item.status).toBe(item_status);
        expect(item.error).toBe(error);

        const task = await A2aInvokeService.get_task(item_id, realm_id);
        expect(task.status.state).toBe(task_state);
        expect(task.metadata.run_id).toBe(run_id);
    });

    it('a live run leaves its item running', async () => {
        const { item_id, run_id } = await running_item();
        expect(await QueueService.settle_for_run(run_id)).toBe(0);
        expect((await QueueService.get(item_id)).status).toBe('running');
        expect((await A2aInvokeService.get_task(item_id, realm_id)).status.state).toBe('working');
    });

    it('fail_if_live fails the item with the run error', async () => {
        const { item_id, run_id } = await running_item();
        await RunService.fail_if_live(run_id, 'daemon refused the run');
        const item = await QueueService.get(item_id);
        expect(item).toMatchObject({ status: 'failed', error: 'daemon refused the run' });
    });

    it('the reaper crashing a run fails its item', async () => {
        const { item_id, run_id } = await running_item();
        await crash_and_emit(`"run_id" = :run_id`, { run_id }, 'lease expired');
        const item = await QueueService.get(item_id);
        expect(item).toMatchObject({ status: 'failed', error: 'lease expired' });
    });

    it('a final item keeps its status when the run is resumed and ends again', async () => {
        const { item_id, run_id } = await running_item();
        await RunService.complete(run_id, 'crashed', 'daemon unresponsive');
        // Resume: the daemon re-registers the same run, then it completes.
        await RunService.create(workspace_id, team_id, { run_id, realm_id, daemon_id });
        await RunService.complete(run_id, 'completed');

        const item = await QueueService.get(item_id);
        expect(item).toMatchObject({ status: 'failed', error: 'daemon unresponsive' });
        expect((await A2aInvokeService.get_task(item_id, realm_id)).status.state).toBe('failed');
    });

    it('tasks/get returns a completed run\'s phase output as the final artifact (A1.2)', async () => {
        const { item_id, run_id } = await running_item();
        await RunService.create_artifact({ run_id, phase: 'only', kind: 'output', name: 'output.md', content: 'all done' });
        await RunService.create_artifact({ run_id, phase: 'only', kind: 'chat_transcript', name: 'chat', content: 'internal' });
        await RunService.complete(run_id, 'completed');

        const task = await A2aInvokeService.get_task(item_id, realm_id);
        expect(task.status.state).toBe('completed');
        expect(task.artifacts?.[0]).toMatchObject({
            name: 'output', parts: [{ kind: 'text', text: 'all done' }], metadata: { phase: 'only', final: true },
        });
        expect(task.artifacts?.map((a) => a.name)).toEqual(['output', 'run']);
    });
});
