/**
 * Unit tests for DispatchService — verifies AuthZ gating, daemon
 * resolution, and the _post_to_daemon transport layer through
 * the public dispatch_run / cancel_run / install_team methods.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { hub_legacy_uuid } from '../../src/lib/hub_legacy_uuid.js';

// ── Mocks — must appear before importing the module under test ──────

// Version content is read from files (PLAN-team-bundle S1.4b).
vi.mock('../../src/services/version_content.js', () => ({
    version_content: vi.fn(async () => null),
    latest_version_content: vi.fn(async () => null),
    version_contents: vi.fn(async () => new Map()),
}));
vi.mock('../../src/models/index.js', () => ({
    Workspace: { findByPk: vi.fn(), findOne: vi.fn(), create: vi.fn() },
    Run: { findByPk: vi.fn() },
    DaemonTeam: {
        findByPk: vi.fn(),
        findOne: vi.fn(),
        findAll: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        /** Uninstalled slots are read through unscoped(); the mock is one table. */
        unscoped() { return this; },
    },
    Daemon: { findByPk: vi.fn(), findAll: vi.fn() },
    Scope: { findByPk: vi.fn(), findOne: vi.fn() },
    ScopeMember: {},
    Team: { findByPk: vi.fn(), findOne: vi.fn() },
    TeamVersion: { findOne: vi.fn(), findAll: vi.fn() },
    TeamFile: { findAll: vi.fn() },
    TeamVersionSubTeam: {},
    RealmMember: { findOne: vi.fn() },
    Realm: {},
    RealmAgentSetting: {},
    UserRealmAgentSetting: {},
    OrgAgentSetting: {},
    User: {},
    WorkspaceTeam: {},
    NotificationChannel: {},
    NotificationRule: {},
    NotificationSubscription: {},
    Org: {},
    OrgMember: {},
    OrgRole: {},
    ApiToken: {},
    AccountInvite: {},
    RealmInvite: {},
    RealmDispatchKey: {},
    RealmDispatchQueue: {},
    RealmA2aSetting: {},
    AgentCatalog: {},
    AccountAgentSetting: {},
    AccountMeshSetting: {},
    DaemonConfig: {},
    Draft: {},
    AuditLog: {},
    DownloadLog: {},
    Setting: {},
    TeamTag: {},
    Agent: {},
    Container: {},
    RunEvent: {},
    RunLog: {},
    RunLogLine: {},
    RunLogChunk: {},
    RunPhase: {},
    RunArtifact: {},
    RunSpan: {},
    WorkspaceSecret: {},
    InAppNotification: {},
    WebhookDelivery: {},
    ChannelDestination: {},
    HubEvent: {},
    CustomEvent: {},
    Review: {},
    ReviewMessage: {},
    HugDelivery: {},
    StoredArtifact: {},
}));

// A daemon installs a team only from its realm's list (PLAN-team-bundle S4.2).
const REALM_TEAM = { id: 'rt-1', realm_id: 'realm-1', team_id: hub_legacy_uuid(1), version_id: 'v-1', scope: 'my-scope', slug: 'my-team', version: '1.0.0' };
vi.mock('../../src/services/realm_team_list.service.js', () => ({
    RealmTeamListService: { find: vi.fn(), tree: vi.fn(async () => []) },
}));
vi.mock('../../src/services/teams_install_service.js', () => ({
    TeamService: { install_slot: vi.fn(async () => ({ id: 'team-1', created: true })), install_tree_slots: vi.fn(async () => undefined) },
}));

vi.mock('../../src/services/run.service.js', () => ({
    RunService: { create: vi.fn(async () => 'run-001') },
}));

vi.mock('../../src/services/access.service.js', () => ({
    AccessService: {
        assert_can_observe_daemon: vi.fn(async () => undefined),
        list_daemon_ids_for_user: vi.fn(async () => ['daemon-1']),
        assert_realm_access: vi.fn(async () => undefined),
    },
}));

vi.mock('../../src/services/realm.service.js', () => ({
    RealmService: {
        list_online_daemon_ids_in_realm: vi.fn(async () => []),
        list_daemon_ids_for_user: vi.fn(async () => ['daemon-1']),
        list_realms_for_daemon: vi.fn(async () => []),
        assert_member: vi.fn(async () => undefined),
    },
}));

vi.mock('../../src/services/dispatch_auth.service.js', () => ({
    DispatchAuthService: {
        authorization_header: vi.fn(async () => 'Bearer test-dispatch-token'),
        mint_token: vi.fn(async () => ({
            token: 'test-dispatch-token',
            expires_in: 300,
            realm_id: 'realm-1',
        })),
    },
}));

vi.mock('../../src/services/queue.service.js', () => ({
    QueueService: {
        get: vi.fn(),
        mark_offered: vi.fn(async (id: string) => ({ id, status: 'offered' })),
        set_results: vi.fn(async (id: string, patch: Record<string, unknown>) => ({
            id,
            ...patch,
        })),
        create: vi.fn(),
        settle_for_run: vi.fn(async () => 1),
    },
}));

vi.mock('../../src/lib/log.js', () => ({
    get_logger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// Mock command outbox — dispatch now uses durable enqueue instead of direct fetch.
vi.mock('../../src/services/command_outbox.service.js', () => ({
    command_outbox_enqueue: vi.fn(async () => 'mock-tx-id'),
}));

vi.mock('../../src/lib/sequelize.js', () => ({
    get_sequelize: () => ({
        query: vi.fn(async () => [{ oldest_created_at: null }]),
    }),
}));

vi.mock('../../src/services/hugs.service.js', () => ({
    HugsService: {
        cancel_for_run: vi.fn(async () => 0),
    },
}));

import { Workspace, Run, DaemonTeam, Daemon, Scope, Team, TeamVersion, RealmMember } from '../../src/models/index.js';
import { version_content } from '../../src/services/version_content.js';
import { derive_version_content } from '../../src/services/package_parser.js';
import { DispatchService } from '../../src/services/dispatch.service.js';
import { RealmTeamListService } from '../../src/services/realm_team_list.service.js';
import { TeamService } from '../../src/services/teams_install_service.js';
import { AccessService } from '../../src/services/access.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { QueueService } from '../../src/services/queue.service.js';
import { RunService } from '../../src/services/run.service.js';
import { command_outbox_enqueue } from '../../src/services/command_outbox.service.js';

const mock_enqueue = vi.mocked(command_outbox_enqueue);

// ── Helpers ─────────────────────────────────────────────────────────

/** Builds a fake Daemon row. */
function make_daemon(overrides: Record<string, unknown> = {}) {
    return {
        id: 'daemon-1',
        public_url: 'https://daemon.test:8443',
        status: 'online',
        last_heartbeat: Date.now(),
        ...overrides,
    };
}

/** Builds a fake Workspace row. */
function make_workspace(overrides: Record<string, unknown> = {}) {
    return {
        id: 'ws-1',
        path: '/home/user/project',
        daemon_id: 'daemon-1',
        ...overrides,
    };
}

/** Builds a fake Team row. */
function make_team(overrides: Record<string, unknown> = {}) {
    return {
        id: 'team-1',
        scope_id: 'scope-1',
        slug: 'my-team',
        manifest: 'name: my-team\nversion: "1.0.0"\nphases: []\n',
        version: '1.0.0',
        description: 'test team',
        dependencies: null,
        ...overrides,
    };
}

/** Minimal dispatch_run input. */
function make_dispatch_input(overrides: Record<string, unknown> = {}) {
    return {
        workspace_id: 'ws-1',
        team_id: 'team-1',
        daemon_id: 'daemon-1',
        user_id: 'user-1',
        run_context: {
            inputs: {},
            id: undefined,
            labels: undefined,
        },
        ...overrides,
    };
}

/** Creates a mock fetch Response. */
function ok_response(body: unknown = {}): Response {
    return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
    } as unknown as Response;
}

function error_response(status = 500, body = 'error'): Response {
    return {
        ok: false,
        status,
        json: async () => ({ error: body }),
        text: async () => body,
    } as unknown as Response;
}

// ── Setup ───────────────────────────────────────────────────────────

let mock_fetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
    vi.clearAllMocks();
    mock_fetch = vi.fn();
    vi.stubGlobal('fetch', mock_fetch);

    // Default mock returns — overridden per test as needed
    vi.mocked(Workspace.findByPk).mockResolvedValue(make_workspace() as any);
    vi.mocked(DaemonTeam.findByPk).mockResolvedValue(make_team() as any);
    vi.mocked(Team.findByPk).mockResolvedValue({
        id: hub_legacy_uuid(1),
        name: 'my-team',
        scope: 'my-scope',
        description: 'test team',
    } as any);
    vi.mocked(Team.findOne).mockResolvedValue(null as any);
    vi.mocked(TeamVersion.findOne).mockResolvedValue({
        team_id: hub_legacy_uuid(1),
        version: '1.0.0',
        workflow_json: 'name: my-team\nversion: "1.0.0"\nphases: []\n',
    } as any);
    // Semver-aware latest lookup now uses findAll — return same fixture
    // so the "highest version" pick lands on this row.
    vi.mocked(TeamVersion.findAll).mockResolvedValue([{
        id: 'v-1', team_id: hub_legacy_uuid(1),
        version: '1.0.0',
    }] as any);
    // The version's content, from its files (PLAN-team-bundle S1.4b).
    vi.mocked(version_content).mockResolvedValue({ version_id: 'v-1', ...derive_version_content({ 'team.yml': 'name: my-team\nversion: "1.0.0"\nphases: []\n' }) });
    vi.mocked(Daemon.findByPk).mockResolvedValue(make_daemon() as any);
    vi.mocked(Daemon.findAll).mockResolvedValue([make_daemon()] as any);
    vi.mocked(Scope.findOne).mockResolvedValue({ id: 'scope-1', slug: 'my-scope' } as any);
    vi.mocked(Scope.findByPk).mockResolvedValue({ id: 'scope-1', slug: 'my-scope' } as any);
    vi.mocked(DaemonTeam.findOne).mockResolvedValue(null as any);
    vi.mocked(DaemonTeam.create).mockResolvedValue(make_team() as any);
    vi.mocked(AccessService.list_daemon_ids_for_user).mockResolvedValue(['daemon-1']);
    vi.mocked(RealmService.list_realms_for_daemon).mockResolvedValue([]);
    vi.mocked(RealmMember.findOne).mockResolvedValue({ realm_id: 'realm-1' } as any);
    vi.mocked(RealmTeamListService.find).mockResolvedValue(REALM_TEAM as any);
});

// ── dispatch_run ────────────────────────────────────────────────────

describe('DispatchService.dispatch_run', () => {

    it('enqueues execute command via outbox on happy path', async () => {
        const result = await DispatchService.dispatch_run(make_dispatch_input());

        expect(result.run_id).toBe('run-001');
        expect(result.daemon_id).toBe('daemon-1');

        expect(mock_enqueue).toHaveBeenCalledWith(
            'daemon-1',
            '/v1/execute',
            expect.objectContaining({
                run_id: 'run-001',
                workspace_dir: '/home/user/project',
            }),
        );
    });

    it('throws forbidden when user_id is missing', async () => {
        await expect(
            DispatchService.dispatch_run(make_dispatch_input({ user_id: '' })),
        ).rejects.toThrow(/Not authenticated/);
    });

    it('allows missing workspace when workspace_path is provided', async () => {
        vi.mocked(Workspace.findByPk).mockResolvedValueOnce(null as any);

        const result = await DispatchService.dispatch_run(
            make_dispatch_input({ workspace_path: '/tmp/project' }),
        );
        expect(result.run_id).toBe('run-001');
        expect(result.daemon_id).toBe('daemon-1');
        expect(mock_enqueue).toHaveBeenCalled();
    });

    it("a team Core has no row for is still sent by id (the daemon refuses it if it hasn't got it)", async () => {
        vi.mocked(DaemonTeam.findByPk).mockResolvedValueOnce(null as any);

        const result = await DispatchService.dispatch_run(make_dispatch_input());
        expect(result.run_id).toBe('run-001');
        expect(result.daemon_id).toBe('daemon-1');
        expect(mock_enqueue).toHaveBeenCalled();
    });

    it('throws not_found when no daemon is available', async () => {
        vi.mocked(Daemon.findByPk).mockResolvedValue(null as any);
        vi.mocked(Daemon.findAll).mockResolvedValue([] as any);
        vi.mocked(AccessService.list_daemon_ids_for_user).mockResolvedValue([]);

        await expect(
            DispatchService.dispatch_run(make_dispatch_input()),
        ).rejects.toThrow(/Daemon .* not found/i);
    });

    // Note: Tests for public_url validation, offline daemon rejection,
    // and transport errors were removed — dispatch now enqueues to the
    // command outbox. Delivery and retry are tested in command_outbox.test.ts.

    it('sends workspace_dir and the version by id — no manifest travels (S5.6)', async () => {
        vi.mocked(DaemonTeam.findByPk).mockResolvedValue(make_team({ version_id: 'v-1' }) as any);
        await DispatchService.dispatch_run(make_dispatch_input());

        const payload = mock_enqueue.mock.calls[0][2] as Record<string, unknown>;
        expect(payload.workspace_dir).toBe('/home/user/project');
        expect(payload).not.toHaveProperty('manifest_yaml');
        expect(payload).toMatchObject({ team_id: 'team-1', version_id: 'v-1', version: '1.0.0' });
        expect(payload.run_id).toBe('run-001');
    });

    it('sends the run name CliqHub generated, so the daemon shows the same name', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({ run_name: 'steadfast-cobalt-ridge' } as never);
        await DispatchService.dispatch_run(make_dispatch_input());

        const payload = mock_enqueue.mock.calls[0][2] as Record<string, unknown>;
        expect(payload.run_name).toBe('steadfast-cobalt-ridge');
    });

    it('sends a run name the caller chose as is', async () => {
        await DispatchService.dispatch_run(make_dispatch_input({ run_name: 'nightly-parsers' }));

        const payload = mock_enqueue.mock.calls[0][2] as Record<string, unknown>;
        expect(payload.run_name).toBe('nightly-parsers');
    });

});

// ── cancel_run ──────────────────────────────────────────────────────

describe('DispatchService.cancel_run', () => {

    it('enqueues cancel to outbox on success', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-cancel',
            run_id: 'run-cancel',
            daemon_id: 'daemon-1',
            state: 'running',
            lease_expires_at: null,
        } as any);

        const result = await DispatchService.cancel_run('run-cancel', [], 'user-1');

        expect(result).toEqual({ cancelled: true, mode: 'queued' });
        expect(mock_enqueue).toHaveBeenCalledWith(
            'daemon-1',
            '/v1/cancel',
            expect.objectContaining({ run_id: 'run-cancel' }),
        );
    });

    it('throws forbidden when user_id is missing', async () => {
        await expect(
            DispatchService.cancel_run('run-1', []),
        ).rejects.toThrow(/Not authenticated/);
    });

    it('throws not_found when run does not exist', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce(null as any);

        await expect(
            DispatchService.cancel_run('run-missing', [], 'user-1'),
        ).rejects.toThrow(/not found/i);
    });

    it('hub-terminates when run has no daemon_id', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-no-daemon',
            run_id: 'run-no-daemon',
            daemon_id: null,
            state: 'running',
            lease_expires_at: null,
        } as any);

        const result = await DispatchService.cancel_run('run-no-daemon', [], 'user-1');
        expect(result).toEqual({ cancelled: true, mode: 'hub_terminated' });
        expect(mock_enqueue).not.toHaveBeenCalled();
        // The run ended Hub-side: its queue item, if any, ends with it (PLAN-a2a-svantic A1.1).
        expect(QueueService.settle_for_run).toHaveBeenCalled();
    });

    it('hub-terminates when daemon row is missing', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-orphan',
            run_id: 'run-orphan',
            daemon_id: 'daemon-gone',
            state: 'running',
            lease_expires_at: null,
        } as any);
        vi.mocked(Daemon.findByPk).mockResolvedValueOnce(null as any);

        const result = await DispatchService.cancel_run('run-orphan', [], 'user-1');
        expect(result).toEqual({ cancelled: true, mode: 'hub_terminated' });
        expect(mock_enqueue).not.toHaveBeenCalled();
    });
});

// ── resume ──────────────────────────────────────────────────────────

describe('DispatchService.resume', () => {

    it('enqueues resume to outbox with from_phase on success', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-resume',
            daemon_id: 'daemon-1',
        } as any);

        const result = await DispatchService.resume(
            'run-resume',
            'phase-2',
            [],
            'user-1',
        );

        expect(result).toEqual({ resumed: true, from_phase: 'phase-2' });
        expect(mock_enqueue).toHaveBeenCalledWith(
            'daemon-1',
            '/v1/resume',
            expect.objectContaining({ run_id: 'run-resume', from_phase: 'phase-2' }),
        );
    });

    it('throws forbidden when user_id is missing', async () => {
        await expect(
            DispatchService.resume('run-1', 'phase-1', []),
        ).rejects.toThrow(/Not authenticated/);
    });

    it('throws not_found when run does not exist', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce(null as any);

        await expect(
            DispatchService.resume('run-missing', 'phase-1', [], 'user-1'),
        ).rejects.toThrow(/not found/i);
    });

    it('throws 409 run/stranded when run has no daemon_id', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-no-daemon',
            run_id: 'run-no-daemon',
            daemon_id: null,
        } as any);

        await expect(
            DispatchService.resume('run-no-daemon', 'phase-1', [], 'user-1'),
        ).rejects.toMatchObject({ status_code: 409, code: 'run/stranded' });
    });

    it('throws 409 run/daemon_stranded when daemon row is missing', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-orphan',
            run_id: 'run-orphan',
            daemon_id: 'daemon-gone',
        } as any);
        vi.mocked(Daemon.findByPk).mockResolvedValueOnce(null as any);

        await expect(
            DispatchService.resume('run-orphan', 'phase-1', [], 'user-1'),
        ).rejects.toMatchObject({ status_code: 409, code: 'run/daemon_stranded' });
    });

    it('throws 409 run/daemon_offline when heartbeat is stale (5 min old)', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-offline',
            run_id: 'run-offline',
            daemon_id: 'daemon-offline',
        } as any);
        vi.mocked(Daemon.findByPk).mockResolvedValueOnce(make_daemon({
            id: 'daemon-offline',
            name: 'sleepy-daemon',
            last_heartbeat: Date.now() - (5 * 60_000),
        }) as any);

        await expect(
            DispatchService.resume('run-offline', 'phase-1', [], 'user-1'),
        ).rejects.toMatchObject({ status_code: 409, code: 'run/daemon_offline' });
        expect(mock_enqueue).not.toHaveBeenCalled();
    });

    it('throws 409 run/daemon_stranded when heartbeat is >24h old', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-abandoned',
            run_id: 'run-abandoned',
            daemon_id: 'daemon-gone',
        } as any);
        vi.mocked(Daemon.findByPk).mockResolvedValueOnce(make_daemon({
            id: 'daemon-gone',
            name: 'ghost-daemon',
            last_heartbeat: Date.now() - (25 * 60 * 60_000),
        }) as any);

        await expect(
            DispatchService.resume('run-abandoned', 'phase-1', [], 'user-1'),
        ).rejects.toMatchObject({ status_code: 409, code: 'run/daemon_stranded' });
        expect(mock_enqueue).not.toHaveBeenCalled();
    });

    it('enqueues resume when heartbeat is fresh (30s old)', async () => {
        vi.mocked(Run.findByPk).mockResolvedValueOnce({
            id: 'run-live',
            run_id: 'run-live',
            daemon_id: 'daemon-1',
        } as any);
        vi.mocked(Daemon.findByPk).mockResolvedValueOnce(make_daemon({
            id: 'daemon-1',
            last_heartbeat: Date.now() - 30_000,
        }) as any);

        const result = await DispatchService.resume('run-live', 'phase-x', [], 'user-1');

        expect(result).toEqual({ resumed: true, from_phase: 'phase-x' });
        expect(mock_enqueue).toHaveBeenCalledWith(
            'daemon-1',
            '/v1/resume',
            expect.objectContaining({ run_id: 'run-live', from_phase: 'phase-x' }),
        );
    });

});

// ── install_team ────────────────────────────────────────────────────

describe('DispatchService.install_team', () => {

    it('throws forbidden when user_id is missing', async () => {
        await expect(
            DispatchService.install_team({ team_id: 'team-1', user_id: '', daemon_ids: ['d1'] }),
        ).rejects.toThrow(/Not authenticated/);
    });

    it('throws bad_request when both daemon_ids and realm_id provided', async () => {
        await expect(
            DispatchService.install_team({
                team_id: 'team-1',
                user_id: 'user-1',
                daemon_ids: ['d1'],
                realm_id: 'realm-1',
            }),
        ).rejects.toThrow(/not both/i);
    });

    it('throws bad_request when neither daemon_ids nor realm_id provided', async () => {
        await expect(
            DispatchService.install_team({
                team_id: 'team-1',
                user_id: 'user-1',
            }),
        ).rejects.toThrow(/requires daemon_ids or realm_id/i);
    });

    it('throws not_found when team does not exist', async () => {
        vi.mocked(Team.findByPk).mockResolvedValue(null as any);
        vi.mocked(Team.findOne).mockResolvedValue(null as any);
        vi.mocked(TeamVersion.findOne).mockResolvedValue(null as any);
        vi.mocked(TeamVersion.findAll).mockResolvedValue([] as any);
        vi.mocked(DaemonTeam.findByPk).mockResolvedValue(null as any);

        await expect(
            DispatchService.install_team({
                team_id: '999',
                user_id: 'user-1',
                daemon_ids: ['daemon-1'],
            }),
        ).rejects.toThrow(/not found/i);
    });

    it('enqueues install to each target daemon via outbox', async () => {
        const result = await DispatchService.install_team({
            team_id: hub_legacy_uuid(1), // catalog team UUID
            user_id: 'user-1',
            daemon_ids: ['daemon-1'],
        });

        expect(result.team_id).toBe('team-1');
        expect(result.results).toHaveLength(1);
        expect(result.results[0].ok).toBe(true);

        // Catalog ids only: the daemon downloads the version and gets its row id back (S4.2); and its sub-team tree (S8).
        expect(mock_enqueue).toHaveBeenCalledWith('daemon-1', '/v1/install', { team_id: hub_legacy_uuid(1), version_id: 'v-1', tree: [], agent_settings: undefined });
        expect(TeamService.install_slot).toHaveBeenCalledWith(expect.objectContaining({ daemon_id: 'daemon-1', realm_team: REALM_TEAM, slug: 'my-team' }));
    });

    it('sends the realm team\'s resolved sub-team tree with the install (PLAN-team-bundle S8)', async () => {
        const tree = [{ parent_version_id: 'v-1', ref: '@acme/leaf@1.0.0', team_id: 'leaf', version_id: 'leaf-v1' }];
        vi.mocked(RealmTeamListService.tree).mockResolvedValueOnce(tree);
        await DispatchService.install_team({ team_id: hub_legacy_uuid(1), user_id: 'user-1', daemon_ids: ['daemon-1'] });
        expect(mock_enqueue).toHaveBeenCalledWith('daemon-1', '/v1/install', expect.objectContaining({ tree }));
        expect(TeamService.install_tree_slots).toHaveBeenCalledWith('daemon-1', REALM_TEAM.id, tree);
    });

    it("a daemon whose realm doesn't run the team gets nothing: add it to the realm first", async () => {
        vi.mocked(RealmTeamListService.find).mockResolvedValue(null);
        await expect(DispatchService.install_team({ team_id: hub_legacy_uuid(1), user_id: 'user-1', daemon_ids: ['daemon-1'] }))
            .rejects.toThrow(/isn't on this daemon's realm\. Add it to the realm first/);
        expect(TeamService.install_slot).not.toHaveBeenCalled();
        expect(mock_enqueue).not.toHaveBeenCalled();
    });

    it('passes force:true in outbox payload when force is set', async () => {
        const result = await DispatchService.install_team({
            team_id: hub_legacy_uuid(1),
            user_id: 'user-1',
            daemon_ids: ['daemon-1'],
            force: true,
        });

        expect(result.results[0].ok).toBe(true);
        const payload = mock_enqueue.mock.calls[0][2] as Record<string, unknown>;
        expect(payload.force).toBe(true);
    });
});

// ── dispatch_claimed_run (team + workspace resolution) ──────────────

describe('DispatchService.enqueue — a run names its team by id (PLAN-team-bundle S4.3)', () => {
    it('refuses @scope/slug with 422 before anything is queued', async () => {
        vi.mocked(QueueService.create).mockClear();
        await expect(DispatchService.enqueue({ realm_id: 'realm-1', kind: 'run', user_id: 'user-1', payload: { team_id: 'cliq/hello-world' } }))
            .rejects.toMatchObject({ status_code: 422, code: 'invalid_params' });
        expect(QueueService.create).not.toHaveBeenCalled();
    });
});

describe('DispatchService.dispatch_claimed_run', () => {
    /** The catalog team the run names (PLAN-team-bundle S4.3: runs name their team by id). */
    const CATALOG = '7e2d4c1a-3b5f-4a6e-9c8d-1f2e3a4b5c6d';
    const claimed_item = {
        id: 'q1',
        realm_id: 'realm-1',
        kind: 'run' as const,
        payload: {
            team_id: CATALOG,
            run_name: 'ui-run',
        },
        status: 'claimed',
        claimed_by: 'daemon-1',
        priority: 0,
        submitted_by: '3',
        submitted_at: Date.now(),
        created_at: Date.now(),
        updated_at: Date.now(),
        results: null,
        error: null,
        run_id: null,
        claimed_at: Date.now(),
    };

    beforeEach(() => {
        vi.mocked(Scope.findOne).mockResolvedValue({ id: 'scope-cliq', slug: 'cliq' } as any);
        // The daemon's row is found by the catalog team (PLAN-team-bundle S4.2).
        vi.mocked(Team.findByPk).mockResolvedValue({ id: CATALOG, name: 'hello-world', scope: 'cliq' } as any);
        vi.mocked(DaemonTeam.findByPk).mockResolvedValue(null as any);
        vi.mocked(DaemonTeam.findOne).mockResolvedValue({
            id: 'team-daemon-row',
            team_id: CATALOG,
            daemon_id: 'daemon-1',
            scope_id: 'scope-cliq',
            slug: 'hello-world',
            manifest: 'name: x\nphases: []\n',
        } as any);
        vi.mocked(Workspace.findByPk).mockResolvedValue(null as any);
        vi.mocked(Workspace.findOne).mockResolvedValue(null as any);
        vi.mocked(Workspace.create).mockImplementation(async (row: any) => row);
        vi.mocked(QueueService.set_results).mockImplementation(async (id, patch) => ({
            ...claimed_item,
            id,
            ...patch,
        } as any));
        mock_fetch.mockResolvedValue(ok_response({ accepted: true }));
    });

    it('resolves the catalog team to the claiming daemon team row', async () => {
        const updated = await DispatchService.dispatch_claimed_run(claimed_item as any, {
            user_id: 'user-1',
        });

        expect(DaemonTeam.findOne).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ daemon_id: 'daemon-1', team_id: CATALOG }) }),
        );
        expect(RunService.create).toHaveBeenCalledWith(
            expect.any(String),
            'team-daemon-row',
            expect.objectContaining({ daemon_id: 'daemon-1' }),
        );
        expect(updated.status).toBe('running');
        expect(updated.run_id).toBe('run-001');
    });

    it("a run naming another daemon's row runs the claiming daemon's row for the same catalog team", async () => {
        const other_row = '6f1d3c2a-9b8e-4d7c-a1b2-c3d4e5f60718';
        vi.mocked(DaemonTeam.findByPk).mockResolvedValue({ id: other_row, team_id: CATALOG, daemon_id: 'daemon-2' } as any);

        await DispatchService.dispatch_claimed_run(
            { ...claimed_item, payload: { team_id: other_row, run_name: 'ui-run' } } as any,
            { user_id: 'user-1' },
        );

        expect(DaemonTeam.findOne).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ daemon_id: 'daemon-1', team_id: CATALOG }) }),
        );
        expect(RunService.create).toHaveBeenCalledWith(expect.any(String), 'team-daemon-row', expect.any(Object));
    });

    it('reuses an existing workspace when workspace_path already exists', async () => {
        vi.mocked(Workspace.findOne).mockResolvedValue({
            id: 'ws-existing',
            path: '/Users/me/proj',
            daemon_id: 'daemon-1',
        } as any);

        await DispatchService.dispatch_claimed_run(
            {
                ...claimed_item,
                payload: {
                    team_id: CATALOG,
                    workspace_path: '/Users/me/proj',
                },
            } as any,
            { user_id: 'user-1' },
        );

        expect(Workspace.create).not.toHaveBeenCalled();
        expect(RunService.create).toHaveBeenCalledWith(
            'ws-existing',
            'team-daemon-row',
            expect.any(Object),
        );
    });

    it('fails clearly when the team is not on the claiming daemon', async () => {
        vi.mocked(DaemonTeam.findOne).mockResolvedValue(null as any);

        await expect(
            DispatchService.dispatch_claimed_run(claimed_item as any, {
                user_id: 'user-1',
            }),
        ).rejects.toThrow(/not installed on the claiming daemon/i);
    });
});

describe('DispatchService.offer_and_dispatch_run', () => {
    it('marks failed and throws when no online daemons', async () => {
        vi.mocked(RealmService.list_online_daemon_ids_in_realm).mockResolvedValueOnce([]);
        vi.mocked(QueueService.set_results).mockResolvedValueOnce({
            id: 'q1',
            status: 'failed',
            error: 'No online daemons in this realm — enroll a daemon and retry',
        } as any);

        await expect(
            DispatchService.offer_and_dispatch_run(
                {
                    id: 'q1',
                    realm_id: 'realm-1',
                    kind: 'run',
                    payload: { team_id: 'cliq/hello-world' },
                    status: 'queued',
                } as any,
                { user_id: 'user-1' },
            ),
        ).rejects.toThrow(/No online daemons/i);

        expect(QueueService.set_results).toHaveBeenCalledWith(
            'q1',
            expect.objectContaining({ status: 'failed' }),
        );
    });
});

// ── query_daemon / settings push (cliqd's one wire) ─────────────────

/** Pinned cliqd replies — copy of the daemon's wire fixture (keep in sync). */
const WIRE = JSON.parse(readFileSync(
    fileURLToPath(new URL('../fixtures/daemon_wire/daemon_replies.json', import.meta.url)),
    'utf8',
)) as Record<string, Record<string, { status: number; body: unknown; core?: { error_msg: string } }>>;

/** A fetch Response for a pinned reply. */
function pinned_response(name: 'teams_get' | 'workspaces_get' | 'teams_get_invalid'): Response {
    const { status, body } = WIRE.query![name]!;
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    } as unknown as Response;
}

describe('DispatchService.query_daemon', () => {
    it('POSTs the plain input (plus tx_id, no envelope, no extra header) and returns data', async () => {
        mock_fetch.mockResolvedValueOnce(pinned_response('teams_get'));
        const data = await DispatchService.query_daemon<{ teams: unknown[] }>('daemon-1', '/v1/teams/get', {}, 'user-1');
        expect(data).toEqual((WIRE.query!.teams_get!.body as { data: unknown }).data);

        const [url, init] = mock_fetch.mock.calls[0]!;
        expect(url).toBe('https://daemon.test:8443/v1/teams/get');
        expect(JSON.parse(init.body as string)).toEqual({ tx_id: expect.any(String) });
        expect(Object.keys(init.headers as Record<string, string>).map((h) => h.toLowerCase()))
            .not.toContain('accept-envelope');
    });

    it('returns data.workspaces for workspaces/get', async () => {
        mock_fetch.mockResolvedValueOnce(pinned_response('workspaces_get'));
        const data = await DispatchService.query_daemon<{ workspaces: unknown[] }>('daemon-1', '/v1/workspaces/get', {}, 'user-1');
        expect(data.workspaces.length).toBeGreaterThan(0);
    });

    it('a daemon failure is a 503 carrying the daemon code and message', async () => {
        mock_fetch.mockResolvedValueOnce(pinned_response('teams_get_invalid'));
        await expect(DispatchService.query_daemon('daemon-1', '/v1/teams/get', { scope: '' }, 'user-1'))
            .rejects.toMatchObject({ status_code: 503, message: `Daemon query failed: ${WIRE.query!.teams_get_invalid!.core!.error_msg}` });
    });

    it('a pre-2.0 SDK envelope reply is not taken as data', async () => {
        mock_fetch.mockResolvedValueOnce(ok_response({ type: 'ok', payload: { data: { teams: [] } } }));
        await expect(DispatchService.query_daemon('daemon-1', '/v1/teams/get', {}, 'user-1'))
            .rejects.toMatchObject({ status_code: 503 });
    });
});

describe('DispatchService.push_agent_settings_to_realm', () => {
    it('enqueues settings/set with the plain input for each key', async () => {
        vi.spyOn(DispatchService as unknown as { _get_online_daemons_for_realm: () => Promise<unknown[]> }, '_get_online_daemons_for_realm')
            .mockResolvedValueOnce([make_daemon()]);
        await DispatchService.push_agent_settings_to_realm({ realm_id: 'realm-1', agent_name: 'git', settings: { token_ttl: '60', provider: null } });
        expect(mock_enqueue).toHaveBeenCalledWith('daemon-1', '/v1/settings/set', { workspace_dir: null, key: 'agents.git.token_ttl', value: '60' });
        // A null value removes the key on the daemon.
        expect(mock_enqueue).toHaveBeenCalledWith('daemon-1', '/v1/settings/set', { workspace_dir: null, key: 'agents.git.provider', value: null });
    });
});
