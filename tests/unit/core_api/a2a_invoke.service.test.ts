import { describe, it, expect, vi, beforeEach } from 'vitest';
import { hub_legacy_uuid } from '../../../src/lib/hub_legacy_uuid.js';

// Version content is read from files (PLAN-team-bundle S1.4b).
vi.mock('../../../src/services/version_content.js', () => ({
    version_content: vi.fn(async () => null),
    latest_version_content: vi.fn(async () => null),
    version_contents: vi.fn(async () => new Map()),
}));
vi.mock('../../../src/models/index.js', () => ({
    Realm: { findByPk: vi.fn() },
    Run: { findByPk: vi.fn() },
    RunArtifact: { findAll: vi.fn(async () => []) },
    RunPhase: { findAll: vi.fn(async () => []) },
    StoredArtifact: { findAll: vi.fn(async () => []) },
    RealmMember: { findOne: vi.fn() },
    Team: { findOne: vi.fn() },
    TeamVersion: { findOne: vi.fn() },
}));
// The stored-file repository imports its model directly.
vi.mock('../../../src/models/stored_artifact.model.js', async () => ({
    StoredArtifact: ((await import('../../../src/models/index.js')) as any).StoredArtifact,
}));

// The realm's teams come from their service (PLAN-team-bundle S4.1), each with the version the realm runs.
vi.mock('../../../src/services/realm_team_list.service.js', () => ({
    RealmTeamListService: { find: vi.fn(async () => null) },
}));

vi.mock('../../../src/services/artifact_storage.service.js', () => ({
    download_url_for: (id: string) => `https://hub.test/v1/artifacts/download?artifact_id=${id}`,
}));

vi.mock('../../../src/services/realm_a2a.service.js', () => ({
    RealmA2aService: {
        is_enabled: vi.fn(),
    },
}));

vi.mock('../../../src/services/dispatch.service.js', () => ({
    DispatchService: {
        enqueue: vi.fn(),
    },
}));

vi.mock('../../../src/services/queue.service.js', () => ({
    QueueService: {
        get: vi.fn(),
    },
}));

vi.mock('../../../src/services/in_app_notification.service.js', () => ({
    InAppNotificationService: {
        create_from_payload: vi.fn(),
    },
}));

vi.mock('../../../src/services/events_service.js', () => ({
    EventSubmitService: {
        submit: vi.fn(),
    },
}));

vi.mock('../../../src/lib/api_error.js', () => ({
    ApiError: {
        forbidden: (msg: string) => Object.assign(new Error(msg), { status_code: 403 }),
        not_found: (msg: string) => Object.assign(new Error(msg), { status_code: 404 }),
        bad_request: (msg: string) => Object.assign(new Error(msg), { status_code: 400 }),
    },
}));

import { A2aInvokeService } from '../../../src/services/a2a_invoke.service.js';
import { Realm, Run, RealmMember, RunArtifact, RunPhase, StoredArtifact } from '../../../src/models/index.js';
import { Team as HubTeam } from '../../../src/models/index.js';
import { version_content } from '../../../src/services/version_content.js';
import { RealmTeamListService } from '../../../src/services/realm_team_list.service.js';
import { RealmA2aService } from '../../../src/services/realm_a2a.service.js';
import { DispatchService } from '../../../src/services/dispatch.service.js';
import { QueueService } from '../../../src/services/queue.service.js';
import { InAppNotificationService } from '../../../src/services/in_app_notification.service.js';
import { EventSubmitService } from '../../../src/services/events_service.js';

describe('A2aInvokeService', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(RealmA2aService.is_enabled).mockResolvedValue(true);
        vi.mocked(Realm.findByPk).mockResolvedValue({
            id: 'r1',
            deleted: false,
            owner_user_id: '42',
        } as any);
        vi.mocked(HubTeam.findOne).mockImplementation((async (q: any) =>
            q?.where?.name === 'hello-world' ? { id: hub_legacy_uuid(10), name: 'hello-world' } : null) as any);
        vi.mocked(RealmTeamListService.find).mockImplementation((async (_realm: string, team_id: string) =>
            team_id === hub_legacy_uuid(10)
                ? { id: 'rt1', realm_id: 'r1', team_id, version_id: 'v1', scope: 'cliq', slug: 'hello-world', version: '1.0.0' }
                : null) as any);
        vi.mocked(version_content).mockResolvedValue({
            version_id: 'v1', version: '1.0.0', inputs: [{ name: 'message', required: true }],
        } as any);
    });

    it('enqueues a Hub run for a valid skill', async () => {
        vi.mocked(DispatchService.enqueue).mockResolvedValue({
            item: {
                id: 'q1',
                realm_id: 'r1',
                status: 'running',
                run_id: 'run-1',
                error: null,
                results: null,
                payload: { team_id: 'cliq/hello-world' },
            },
        } as any);

        const task = await A2aInvokeService.invoke_skill({
            realm_id: 'r1',
            skill_id: 'cliq/hello-world',
            inputs: { message: 'hi' },
        });

        expect(DispatchService.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
                realm_id: 'r1',
                kind: 'run',
                user_id: '42',
                payload: expect.objectContaining({
                    // The skill is @cliq/hello-world; the run is started by the catalog team's id (S4.3).
                    team_id: hub_legacy_uuid(10),
                    inputs: { message: 'hi' },
                }),
            }),
        );
        expect(task.id).toBe('q1');
        expect(task.status.state).toBe('working');
        expect(task.metadata.run_id).toBe('run-1');
    });

    it('rejects missing required inputs', async () => {
        await expect(
            A2aInvokeService.invoke_skill({
                realm_id: 'r1',
                skill_id: 'cliq/hello-world',
                inputs: {},
            }),
        ).rejects.toMatchObject({ status_code: 400 });
        expect(DispatchService.enqueue).not.toHaveBeenCalled();
    });

    it('rejects unknown skill', async () => {
        await expect(
            A2aInvokeService.invoke_skill({
                realm_id: 'r1',
                skill_id: 'cliq/other',
                inputs: { message: 'x' },
            }),
        ).rejects.toMatchObject({ status_code: 404 });
    });

    it('rejects when A2A disabled', async () => {
        vi.mocked(RealmA2aService.is_enabled).mockResolvedValue(false);
        await expect(
            A2aInvokeService.invoke_skill({
                realm_id: 'r1',
                skill_id: 'cliq/hello-world',
                inputs: { message: 'x' },
            }),
        ).rejects.toMatchObject({ status_code: 403 });
    });

    it('get_task maps queue status', async () => {
        vi.mocked(QueueService.get).mockResolvedValue({
            id: 'q1',
            realm_id: 'r1',
            status: 'completed',
            run_id: 'run-1',
            error: null,
            results: [{ ok: true }],
            payload: { team_id: 'cliq/hello-world' },
        } as any);
        vi.mocked(Run.findByPk).mockResolvedValue({ state: 'completed' } as any);

        const task = await A2aInvokeService.get_task('q1', 'r1');
        expect(task.status.state).toBe('completed');
        expect(task.artifacts?.[0].parts[0].data).toEqual([{ ok: true }]);
    });

    // A claimed run leaves its queue item `running`; the run's `state` decides the task state.
    it.each([
        ['completed', 'completed'],
        ['failed', 'failed'],
        ['crashed', 'failed'],
        ['cancelled', 'canceled'],
        ['running', 'working'],
        ['awaiting_input', 'working'],
    ])('get_task reports run state %s as %s while the queue item is still running', async (run_state, task_state) => {
        vi.mocked(QueueService.get).mockResolvedValue({
            id: 'q2',
            realm_id: 'r1',
            status: 'running',
            run_id: 'run-2',
            error: null,
            results: null,
            payload: { team_id: 'cliq/hello-world' },
        } as any);
        vi.mocked(Run.findByPk).mockResolvedValue({ state: run_state } as any);

        const task = await A2aInvokeService.get_task('q2', 'r1');
        expect(task.status.state).toBe(task_state);
        if (run_state === 'completed') {
            expect(task.artifacts?.[0].parts[0].data).toMatchObject({ run_id: 'run-2', status: 'completed' });
        }
    });

    // A1.1: the item got its final status when the run ended; that status is kept even if the run is resumed.
    it('get_task keeps a settled queue item final whatever the run is doing now', async () => {
        vi.mocked(QueueService.get).mockResolvedValue({
            id: 'q3', realm_id: 'r1', status: 'failed', run_id: 'run-3',
            error: 'daemon unresponsive', results: null, payload: { team_id: 'cliq/hello-world' },
        } as any);
        vi.mocked(Run.findByPk).mockResolvedValue({ state: 'running' } as any);

        const task = await A2aInvokeService.get_task('q3', 'r1');
        expect(task.status).toEqual({ state: 'failed', message: 'daemon unresponsive' });
    });

    it('get_task gives the run error when a still-running item falls back to a failed run', async () => {
        vi.mocked(QueueService.get).mockResolvedValue({
            id: 'q4', realm_id: 'r1', status: 'running', run_id: 'run-4',
            error: null, results: null, payload: { team_id: 'cliq/hello-world' },
        } as any);
        vi.mocked(Run.findByPk).mockResolvedValue({ state: 'crashed', error: 'lease expired' } as any);

        const task = await A2aInvokeService.get_task('q4', 'r1');
        expect(task.status).toEqual({ state: 'failed', message: 'lease expired' });
    });

    // A1.2: a completed run's outputs come back as A2A artifacts.
    describe('run outputs as artifacts (A1.2)', () => {
        const completed_item = {
            id: 'q5', realm_id: 'r1', status: 'completed', run_id: 'run-5', error: null,
            results: null, payload: { team_id: 'cliq/hello-world' }, updated_at: 1_764_000_000_000,
        };

        beforeEach(() => {
            vi.mocked(QueueService.get).mockResolvedValue(completed_item as any);
            vi.mocked(Run.findByPk).mockResolvedValue({ state: 'completed' } as any);
            vi.mocked(RunPhase.findAll).mockResolvedValue([
                { phase: 'plan', sequence: 0 }, { phase: 'build', sequence: 1 }, { phase: 'review', sequence: 2 },
            ] as any);
        });

        it('returns the last phase output as final, then the other outputs in phase order, files, and the run', async () => {
            vi.mocked(RunArtifact.findAll).mockResolvedValue([
                { id: 'a3', phase: 'review', kind: 'output', content: 'ship it' },
                { id: 'a1', phase: 'plan', kind: 'output', content: 'old plan' },
                { id: 'a2', phase: 'build', kind: 'output', content: 'built' },
                { id: 'a4', phase: 'plan', kind: 'output', content: 'the plan' },
            ] as any);
            vi.mocked(StoredArtifact.findAll).mockResolvedValue([
                { id: 'f1', phase: 'build', name: 'report.pdf', description: 'Build report', mime_type: 'application/pdf', size_bytes: '42', source: 'daemon' },
                { id: 'f2', phase: 'review', name: 'answer.png', description: null, mime_type: 'image/png', size_bytes: 7, source: 'hug' },
            ] as any);

            const task = await A2aInvokeService.get_task('q5', 'r1');

            expect(task.kind).toBe('task');
            expect(task.status).toEqual({ state: 'completed', timestamp: new Date(1_764_000_000_000).toISOString() });
            expect(task.artifacts).toEqual([
                { artifactId: 'rec:a3', name: 'output', description: 'Final output (phase review)',
                  parts: [{ kind: 'text', text: 'ship it' }], metadata: { phase: 'review', final: true, truncated: false } },
                { artifactId: 'rec:a4', name: 'plan.output',
                  parts: [{ kind: 'text', text: 'the plan' }], metadata: { phase: 'plan', final: false, truncated: false } },
                { artifactId: 'rec:a2', name: 'build.output',
                  parts: [{ kind: 'text', text: 'built' }], metadata: { phase: 'build', final: false, truncated: false } },
                { artifactId: 'f1', name: 'report.pdf', description: 'Build report',
                  parts: [{ kind: 'file', file: { name: 'report.pdf', mimeType: 'application/pdf', uri: 'https://hub.test/v1/artifacts/download?artifact_id=f1' } }],
                  metadata: { phase: 'build', size_bytes: 42 } },
                { artifactId: 'run:run-5', name: 'run', parts: [{ kind: 'data', data: { run_id: 'run-5', status: 'completed' } }] },
            ]);
            expect(RunArtifact.findAll).toHaveBeenCalledWith(expect.objectContaining({ where: { run_id: 'run-5', kind: 'output' } }));
        });

        it('caps output text and leaves out later outputs past the task total', async () => {
            const big = 'x'.repeat(300 * 1024);
            vi.mocked(RunPhase.findAll).mockResolvedValue(
                Array.from({ length: 6 }, (_, i) => ({ phase: `p${i}`, sequence: i })) as any,
            );
            vi.mocked(RunArtifact.findAll).mockResolvedValue(
                Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, phase: `p${i}`, kind: 'output', content: big })) as any,
            );

            const task = await A2aInvokeService.get_task('q5', 'r1');
            const outputs = task.artifacts!.filter((a) => a.artifactId.startsWith('rec:'));
            const text_len = outputs.reduce((n, a) => n + (a.parts[0] as { text: string }).text.length, 0);

            expect(outputs[0]).toMatchObject({ name: 'output', metadata: { phase: 'p5', final: true, truncated: true } });
            expect((outputs[0].parts[0] as { text: string }).text).toHaveLength(256 * 1024);
            expect(text_len).toBeLessThanOrEqual(1024 * 1024);
            expect(outputs.map((a) => a.metadata?.phase)).toEqual(['p5', 'p0', 'p1', 'p2']);
            expect(outputs[0].metadata?.omitted_phase_outputs).toEqual(['p3', 'p4']);
        });

        it('keeps the queue result and gives no run outputs for a failed task', async () => {
            vi.mocked(QueueService.get).mockResolvedValue({ ...completed_item, status: 'failed', error: 'boom' } as any);
            vi.mocked(Run.findByPk).mockResolvedValue({ state: 'failed' } as any);
            vi.mocked(RunArtifact.findAll).mockResolvedValue([{ id: 'a1', phase: 'plan', kind: 'output', content: 'x' }] as any);

            const task = await A2aInvokeService.get_task('q5', 'r1');
            expect(task.status.state).toBe('failed');
            expect(task.artifacts).toBeUndefined();
            expect(RunArtifact.findAll).not.toHaveBeenCalled();
        });

        it('a run with no outputs still returns the queue result and the run reference', async () => {
            vi.mocked(QueueService.get).mockResolvedValue({ ...completed_item, results: [{ ok: true }] } as any);
            vi.mocked(RunArtifact.findAll).mockResolvedValue([]);
            vi.mocked(StoredArtifact.findAll).mockResolvedValue([]);

            const task = await A2aInvokeService.get_task('q5', 'r1');
            expect(task.artifacts?.map((a) => a.artifactId)).toEqual(['result:q5', 'run:run-5']);
        });
    });

    it('notify_member creates in-app notification for realm member', async () => {
        vi.mocked(RealmMember.findOne).mockResolvedValue({ member_id: '99' } as any);
        vi.mocked(InAppNotificationService.create_from_payload).mockResolvedValue({
            id: 'n1',
        } as any);
        vi.mocked(EventSubmitService.submit).mockResolvedValue({} as any);

        const task = await A2aInvokeService.invoke_skill({
            realm_id: 'r1',
            skill_id: 'notify_member',
            inputs: { member_id: '99', message: 'hello' },
        });

        expect(InAppNotificationService.create_from_payload).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'a2a.notify_member',
                message: 'hello',
                realm_id: 'r1',
            }),
        );
        expect(EventSubmitService.submit).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'custom.a2a.notify_member' }),
        );
        expect(task.status.state).toBe('completed');
        expect(DispatchService.enqueue).not.toHaveBeenCalled();
    });

    it('notify_member rejects non-members', async () => {
        vi.mocked(RealmMember.findOne).mockResolvedValue(null as any);
        await expect(
            A2aInvokeService.invoke_skill({
                realm_id: 'r1',
                skill_id: 'notify_member',
                inputs: { member_id: 'nope', message: 'x' },
            }),
        ).rejects.toMatchObject({ status_code: 400 });
    });
});
