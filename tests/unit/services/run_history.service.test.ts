/** run_history.service — who resumed a run, and a run's lifecycle for the run page. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
    HubEvent: { findAll: vi.fn() },
    Run: { findByPk: vi.fn() },
    User: { findAll: vi.fn() },
    submit: vi.fn(),
    query: vi.fn(),
}));
vi.mock('../../../src/db/sequelize.js', () => ({ get_sequelize: () => ({ query: m.query }) }));
vi.mock('../../../src/models/index.js', () => ({ HubEvent: m.HubEvent, Run: m.Run, User: m.User }));
vi.mock('../../../src/services/events_service.js', () => ({ EventSubmitService: { submit: m.submit } }));

import { RunHistoryService } from '../../../src/services/run_history.service.js';

beforeEach(() => vi.clearAllMocks());

describe('RunHistoryService', () => {
    it('records a resume request with the person who asked', async () => {
        m.Run.findByPk.mockResolvedValue({ run_id: 'r1', realm_id: 'A1', daemon_id: 'd1', run_name: 'kind-fern', team_id: 't1' });
        await RunHistoryService.record_resume_request('r1', 'design', 'u-sapan');
        // The run's own record first: who asked, from where.
        expect(m.query.mock.calls[0]![0]).toMatch(/INSERT INTO cliq.run_history/);
        expect(m.query.mock.calls[0]![1].replacements).toMatchObject({ run_id: 'r1', type: 'run.resume_requested', from_phase: 'design', actor_id: 'u-sapan' });
        expect(m.query.mock.invocationCallOrder[0]!).toBeLessThan(m.submit.mock.invocationCallOrder[0]!);
        expect(m.submit).toHaveBeenCalledWith(expect.objectContaining({
            type: 'run.resume_requested', run_id: 'r1', realm_id: 'A1', daemon_id: 'd1', phase: 'design', actor_id: 'u-sapan',
            payload: expect.objectContaining({ from_phase: 'design' }),
        }));
    });

    it('never fails the resume: no daemon → skipped; submit error → swallowed', async () => {
        m.Run.findByPk.mockResolvedValue({ run_id: 'r1', realm_id: 'A1', daemon_id: null });
        await RunHistoryService.record_resume_request('r1', 'design', 'u');
        expect(m.submit).not.toHaveBeenCalled();
        m.Run.findByPk.mockResolvedValue({ run_id: 'r1', realm_id: 'A1', daemon_id: 'd1' });
        m.submit.mockRejectedValue(new Error('db down'));
        await expect(RunHistoryService.record_resume_request('r1', 'design', 'u')).resolves.toBeUndefined();
    });

    it('history: the run’s own records (never the event log), oldest first, with actor names', async () => {
        m.query.mockResolvedValue([
            { type: 'run.started', at: '1000', phase: 'fetch', from_phase: null, error: null, actor_id: null },
            { type: 'run.failed', at: 2000, phase: 'design', from_phase: null, error: 'Sub-team failed', actor_id: null },
            { type: 'run.resume_requested', at: 3000, phase: null, from_phase: 'design', error: null, actor_id: 'u-sapan' },
            { type: 'run.completed', at: 4000, phase: null, from_phase: null, error: null, actor_id: null },
        ]);
        m.User.findAll.mockResolvedValue([{ id: 'u-sapan', username: 'sapan', display_name: 'Sapan Shah' }]);
        const h = await RunHistoryService.history('r1');
        expect(h.map((e) => [e.type, e.at])).toEqual([['run.started', 1000], ['run.failed', 2000], ['run.resume_requested', 3000], ['run.completed', 4000]]);
        expect(h[1]).toMatchObject({ phase: 'design', error: 'Sub-team failed', actor: null });
        expect(h[2]).toMatchObject({ from_phase: 'design', actor: { id: 'u-sapan', username: 'sapan', display_name: 'Sapan Shah' } });
        expect(h[3]).toMatchObject({ phase: null, error: null });
        expect(m.query.mock.calls[0]![0]).toMatch(/FROM cliq.run_history/);
        expect(m.HubEvent.findAll).not.toHaveBeenCalled();
    });

    it('route_backs: routed phase.started only, oldest first, reason verbatim', async () => {
        m.HubEvent.findAll.mockResolvedValue([
            { created_at: '5000', phase: 'analyze-and-build', payload_json: JSON.stringify({ routed_by: 'validate-output', route_reason: 'net_pay missing on 2 of 5 samples.', iteration: 1, max_iterations: 3 }) },
            { created_at: 6000, phase: 'build.extract', payload_json: JSON.stringify({ routed_by: 'review', route_reason: null, iteration: 2, max_iterations: 3 }) },
            { created_at: 7000, phase: 'work', payload_json: JSON.stringify({ reason: 'Re-review iteration 2' }) },
            { created_at: 8000, phase: 'work', payload_json: 'not json' },
        ]);
        const r = await RunHistoryService.route_backs('r1');
        expect(m.HubEvent.findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ run_id: 'r1', type: 'phase.started' }),
            order: [['created_at', 'ASC']],
        }));
        expect(r).toEqual([
            { at: 5000, phase: 'analyze-and-build', routed_by: 'validate-output', reason: 'net_pay missing on 2 of 5 samples.', iteration: 1, max_iterations: 3 },
            { at: 6000, phase: 'build.extract', routed_by: 'review', reason: null, iteration: 2, max_iterations: 3 },
        ]);
    });
});
