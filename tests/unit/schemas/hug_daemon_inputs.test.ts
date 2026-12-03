/**
 * The daemon's Hug calls arrive through cliqd's outbox, which adds a `tx_id` to every body (deduplication): the inputs
 * must take it. `hugs/update` and `hugs/reply` once refused it (422) — found in the e2e check of
 * PLAN-resources-not-events.md step 5.
 */
import { describe, it, expect } from 'vitest';
import { HugsCloseInput, HugsReplyInput, HugsUpdateInput } from '../../../src/schemas/hug_types.js';
import { RunsUpdateStatusInput } from '../../../src/schemas/run_types.js';
import { DaemonHeartbeatInput } from '../../../src/schemas/daemon_types.js';

const tx_id = '3a1046fb-3910-47e6-9258-a855c3d493e1';

describe('daemon Hug inputs take the outbox tx_id', () => {
    it('hugs/update, hugs/reply and hugs/close', () => {
        expect(HugsUpdateInput.safeParse({ hug_id: 'h1', daemon_id: 'd1', progress: 'waiting', tx_id }).success).toBe(true);
        expect(HugsUpdateInput.safeParse({ hug_id: 'h1', daemon_id: 'd1', progress: null, tx_id }).success).toBe(true);
        expect(HugsReplyInput.safeParse({ hug_id: 'h1', daemon_id: 'd1', thread_id: 't1', key: 'k1', text: 'Hi', end: 'done', tx_id }).success).toBe(true);
        expect(HugsCloseInput.safeParse({ hug_id: 'h1', daemon_id: 'd1', outcome: 'ok', tx_id }).success).toBe(true);
    });

    it('runs/update_status with a send-back, and the heartbeat with runs', () => {
        expect(RunsUpdateStatusInput.safeParse({
            run_id: 'r1', tx_id,
            phases: [{ phase: 'greet', status: 'running', started_at: 1, sent_back: { by: 'review', reason: null, iteration: 1, max_iterations: 3 } }],
        }).success).toBe(true);
        expect(DaemonHeartbeatInput.safeParse({ daemon_id: 'd1', runs: ['r1', 'r2'] }).success).toBe(true);
    });

    it('still checks what matters: progress must be given (null clears it); a reply needs its key', () => {
        expect(HugsUpdateInput.safeParse({ hug_id: 'h1', daemon_id: 'd1' }).success).toBe(false);
        expect(HugsReplyInput.safeParse({ hug_id: 'h1', daemon_id: 'd1', thread_id: 't1', text: 'Hi' }).success).toBe(false);
    });
});
