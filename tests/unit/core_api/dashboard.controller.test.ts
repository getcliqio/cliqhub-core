import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import { hub_legacy_uuid } from '../../../src/lib/hub_legacy_uuid.js';

vi.mock('../../../src/models/index.js', () => ({
    Workspace: { count: vi.fn(async () => 0) },
    DaemonTeam: { count: vi.fn(async () => 0) },
    Agent: { count: vi.fn(async () => 0) },
    Realm: { findByPk: vi.fn(), findAll: vi.fn(async () => []) },
    Run: {
        count: vi.fn(async () => 0),
        findAll: vi.fn(async () => []),
    },
    InAppNotification: { findAll: vi.fn(async () => []) },
    RealmMember: { findAll: vi.fn(async () => []) },
    Hug: { findAll: vi.fn(async () => []) },
}));

// The caller's realm levels (route_policy/visible.ts): admin everywhere in these tests.
vi.mock('../../../src/auth/route_policy/visible.js', () => ({ realm_levels: vi.fn(async () => new Map()) }));

vi.mock('../../../src/services/daemon.service.js', () => ({
    DaemonService: {
        list: vi.fn(),
    },
}));

vi.mock('../../../src/services/realm.service.js', () => ({
    RealmService: {
        list_daemon_ids_for_user: vi.fn(async () => []),
        list_daemon_ids_for_user_in_org: vi.fn(async () => []),
        list_realms_by_daemon_ids: vi.fn(async () => new Map()),
        list_for_user: vi.fn(async () => ({ realms: [], total: 0 })),
    },
}));

vi.mock('../../../src/services/run.service.js', () => ({
    RunService: {
        list_recent: vi.fn(async () => ({ runs: [], total: 0 })),
    },
}));

import { DashboardController } from '../../../src/controllers/dashboard_controller.js';
import { RealmService } from '../../../src/services/realm.service.js';
import { RunService } from '../../../src/services/run.service.js';
import { Realm } from '../../../src/models/index.js';

const ORG_A = hub_legacy_uuid(10);
const USER_A = hub_legacy_uuid(1);

function mock_res() {
    const res = {
        status_code: 200,
        body: null as unknown,
        status(code: number) {
            this.status_code = code;
            return this;
        },
        json(body: unknown) {
            this.body = body;
            return this;
        },
    };
    return res as unknown as Response & { status_code: number; body: unknown };
}

function make_req(body: Record<string, unknown>, user_id: string = USER_A) {
    return {
        body,
        user: { user_id },
        auth: {
            user: { id: user_id, username: 'alice', role: 'user' },
            org_ids: [ORG_A],
            org_slugs: ['alice'],
            scopes: [],
            auth_via: 'pat',
        },
    } as unknown as Request;
}

/** A run row as `RunService.list_recent` returns it (only what the summary reads). */
const row = (run_id: string, state: string, extra: Record<string, unknown> = {}) => ({
    run_id, run_name: run_id, state, team_id: 't1', team_label: '@cliq/hello-hug', realm_id: 'r1', current_phase: 'review',
    started_at: '1000', completed_at: state === 'running' || state === 'awaiting_input' ? null : 2000, ...extra,
});

type Filters = { state?: string[]; ended_since_ms?: number; realm_id?: string; org_id?: string; user_id?: string; sort_by?: string };

describe('DashboardController.summary (PLAN-dashboard.md)', () => {
    const dashboard = new DashboardController();
    const calls = () => vi.mocked(RunService.list_recent).mock.calls.map(([limit, , f]) => ({ limit, ...(f as Filters) }));

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(Realm.findAll).mockResolvedValue([{ id: 'r1', slug: 'cliq.default' }] as never);
        // By the state filter: live runs, runs that ended, and the three outcome counts.
        vi.mocked(RunService.list_recent).mockImplementation(async (_limit, _d, f) => {
            const st = (f as Filters).state ?? [];
            if (st.includes('running')) return { runs: [row('live-1', 'running'), row('wait-1', 'awaiting_input', { current_phase: 'human-review' })], total: 2 } as never;
            if (st.length === 4) return { runs: [row('ok-1', 'completed'), row('bad-1', 'crashed', { current_phase: 'build' }), row('stop-1', 'cancelled')], total: 3 } as never;
            if (st[0] === 'completed') return { runs: [], total: 1 } as never;
            if (st[0] === 'failed') return { runs: [], total: 1 } as never;
            if (st[0] === 'cancelled') return { runs: [], total: 1 } as never;
            return { runs: [], total: 0 } as never;
        });
    });

    it('401 when caller has no user_id', async () => {
        const req = { user: undefined, body: { org_id: ORG_A } } as unknown as Request;
        const res = mock_res();
        await dashboard.summary(req as never, res as never);
        expect(res.status_code).toBe(401);
        expect(RunService.list_recent).not.toHaveBeenCalled();
    });

    it('without org_id → 422; no invent', async () => {
        const res = mock_res();
        await expect(dashboard.summary(make_req({}) as never, res as never)).rejects.toMatchObject({ status: 422, code: 'invalid_params' });
        expect(RunService.list_recent).not.toHaveBeenCalled();
    });

    it('running, and the last 24 hours by when runs ended: completed, failed (crashed too), cancelled apart', async () => {
        const before = Date.now();
        const res = mock_res();
        await dashboard.summary(make_req({ org_id: ORG_A }) as never, res as never);
        const body = res.body as { ok: boolean; running: number; runs_24h: Record<string, number>; runs_total: number };
        expect(body).toMatchObject({ ok: true, running: 2, runs_24h: { total: 3, completed: 1, failed: 1, cancelled: 1 }, runs_total: 5 });

        const c = calls();
        // Every read is the caller's runs in this org; the 24-hour ones are by end time.
        expect(c.every((x) => x.user_id === USER_A && x.org_id === ORG_A && x.realm_id === undefined)).toBe(true);
        expect(c.find((x) => x.state?.[0] === 'failed')?.state).toEqual(['failed', 'crashed']);
        expect(c.find((x) => x.state?.[0] === 'cancelled')?.state).toEqual(['cancelled']);
        for (const x of c.filter((y) => !y.state?.includes('running'))) {
            expect(x.ended_since_ms).toBeGreaterThanOrEqual(before - 24 * 60 * 60 * 1000 - 5);
            expect(x.ended_since_ms).toBeLessThanOrEqual(Date.now() - 24 * 60 * 60 * 1000 + 5);
        }
        expect(c.find((x) => x.state?.includes('running'))?.ended_since_ms).toBeUndefined();
    });

    it('one table: live first, then ended; status, phase where it is or stopped, start and end, realm slug', async () => {
        const res = mock_res();
        await dashboard.summary(make_req({ org_id: ORG_A }) as never, res as never);
        const runs = (res.body as { runs: Array<Record<string, unknown>> }).runs;
        expect(runs.map((r) => [r.run_id, r.status, r.phase, r.ended_at])).toEqual([
            ['live-1', 'running', 'review', null],
            ['wait-1', 'waiting', 'human-review', null],
            ['ok-1', 'completed', null, 2000],
            ['bad-1', 'failed', 'build', 2000],
            ['stop-1', 'cancelled', 'review', 2000],
        ]);
        expect(runs[0]).toMatchObject({ run_name: 'live-1', team_label: '@cliq/hello-hug', realm_id: 'r1', realm_slug: 'cliq.default', started_at: 1000 });
    });

    it('a realm narrows every count and run to it', async () => {
        const res = mock_res();
        await dashboard.summary(make_req({ org_id: ORG_A, realm_id: 'r1' }) as never, res as never);
        expect(calls().every((x) => x.realm_id === 'r1' && x.org_id === ORG_A)).toBe(true);
    });

    it('at most 100 rows; runs_total says how many there are', async () => {
        vi.mocked(RunService.list_recent).mockImplementation(async (limit, _d, f) => {
            const st = (f as Filters).state ?? [];
            const many = (prefix: string, state: string, n: number) => Array.from({ length: Math.min(n, limit as number) }, (_, i) => row(`${prefix}-${i}`, state));
            if (st.includes('running')) return { runs: many('live', 'running', 60), total: 60 } as never;
            if (st.length === 4) return { runs: many('done', 'completed', 80), total: 80 } as never;
            return { runs: [], total: 0 } as never;
        });
        const res = mock_res();
        await dashboard.summary(make_req({ org_id: ORG_A }) as never, res as never);
        const body = res.body as { runs: Array<{ run_id: string }>; runs_total: number };
        expect(body.runs).toHaveLength(100);
        expect(body.runs[59]!.run_id).toBe('live-59');
        expect(body.runs[60]!.run_id).toBe('done-0');
        expect(body.runs_total).toBe(140);
    });
});
