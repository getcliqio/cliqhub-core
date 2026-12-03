/**
 * The run history table (`cliq.run_history`, PLAN-resources-not-events.md steps 4–5) and its migration — apart from
 * {@link RunHistoryService} so the boot migrations load only this, not the service and what it imports (events,
 * notifications).
 */
import { QueryTypes, type Sequelize } from 'sequelize';

/** Event types that make up a run's history, oldest first. */
export const RUN_HISTORY_TYPES = ['run.started', 'run.resume_requested', 'run.resumed', 'run.completed', 'run.failed', 'run.crashed', 'run.cancelled'] as const;

/** A send-back row in the run's history (not a lifecycle entry). */
export const SENT_BACK = 'phase.sent_back';

/**
 * The run history table (run by `migrate_hub_schema`; safe to run again). Created once from the run events kept so far,
 * so no run loses its history; after that only the run's operations write it.
 */
export async function migrate_run_history(sequelize: Sequelize): Promise<void> {
    const [existing] = await sequelize.query<{ present: boolean }>(
        `SELECT to_regclass('cliq.run_history') IS NOT NULL AS present`, { type: QueryTypes.SELECT },
    );
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.run_history (
            id BIGSERIAL PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES cliq.team_runs(run_id) ON DELETE CASCADE,
            type TEXT NOT NULL,
            at BIGINT NOT NULL,
            phase TEXT,
            from_phase TEXT,
            error TEXT,
            actor_id TEXT
        )
    `);
    await sequelize.query('CREATE INDEX IF NOT EXISTS run_history_run_at ON cliq.run_history (run_id, at)');
    // Send-backs (step 5): who sent a phase back, why, and which rework it was.
    const [cols] = await sequelize.query<{ present: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'cliq' AND table_name = 'run_history' AND column_name = 'routed_by') AS present`,
        { type: QueryTypes.SELECT },
    );
    await sequelize.query(`
        ALTER TABLE cliq.run_history
            ADD COLUMN IF NOT EXISTS routed_by TEXT,
            ADD COLUMN IF NOT EXISTS route_reason TEXT,
            ADD COLUMN IF NOT EXISTS iteration INTEGER,
            ADD COLUMN IF NOT EXISTS max_iterations INTEGER
    `);
    if (!cols?.present) await backfill_send_backs(sequelize);
    if (existing?.present) return;
    // First time: what the event log holds of each run's lifecycle, in batches (a payload that isn't JSON just has no fields).
    let after = { at: -1, id: '' };
    for (;;) {
        const rows = await sequelize.query<{ id: string; run_id: string; type: string; created_at: number | string; phase: string | null; payload_json: string | null; actor_id: string | null }>(
            `SELECT e.id, e.run_id, e.type, e.created_at, e.phase, e.payload_json, e.actor_id
               FROM cliq.events e JOIN cliq.team_runs r ON r.run_id = e.run_id
              WHERE e.type IN (:types) AND (e.created_at, e.id::text) > (:at, :id)
              ORDER BY e.created_at, e.id::text LIMIT 2000`,
            { replacements: { types: [...RUN_HISTORY_TYPES], at: after.at, id: after.id }, type: QueryTypes.SELECT },
        );
        if (!rows.length) break;
        const values = rows.map((r) => {
            let p: Record<string, unknown> = {};
            try { p = r.payload_json ? JSON.parse(r.payload_json) as Record<string, unknown> : {}; } catch { /* no fields */ }
            const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
            return { run_id: r.run_id, type: r.type, at: Number(r.created_at), phase: str(p.phase) ?? r.phase ?? null, from_phase: str(p.from_phase), error: str(p.error), actor_id: r.actor_id };
        });
        await sequelize.query(
            `INSERT INTO cliq.run_history (run_id, type, at, phase, from_phase, error, actor_id) VALUES ${values.map((_, i) => `(:r${i}, :t${i}, :a${i}, :p${i}, :f${i}, :e${i}, :u${i})`).join(', ')}`,
            { replacements: Object.assign({}, ...values.map((v, i) => ({ [`r${i}`]: v.run_id, [`t${i}`]: v.type, [`a${i}`]: v.at, [`p${i}`]: v.phase, [`f${i}`]: v.from_phase, [`e${i}`]: v.error, [`u${i}`]: v.actor_id }))) },
        );
        const last = rows[rows.length - 1]!;
        after = { at: Number(last.created_at), id: String(last.id) };
    }
}

/** Once: the send-backs the event log holds (routed `phase.started`), so no run loses them. */
async function backfill_send_backs(sequelize: Sequelize): Promise<void> {
    let after = { at: -1, id: '' };
    for (;;) {
        const rows = await sequelize.query<{ id: string; run_id: string; created_at: number | string; phase: string | null; payload_json: string | null }>(
            `SELECT e.id, e.run_id, e.created_at, e.phase, e.payload_json
               FROM cliq.events e JOIN cliq.team_runs r ON r.run_id = e.run_id
              WHERE e.type = 'phase.started' AND e.payload_json LIKE '%"routed_by"%' AND (e.created_at, e.id::text) > (:at, :id)
              ORDER BY e.created_at, e.id::text LIMIT 2000`,
            { replacements: { at: after.at, id: after.id }, type: QueryTypes.SELECT },
        );
        if (!rows.length) break;
        const values = rows.flatMap((r) => {
            let p: Record<string, unknown> = {};
            try { p = r.payload_json ? JSON.parse(r.payload_json) as Record<string, unknown> : {}; } catch { return []; }
            if (typeof p.routed_by !== 'string' || !p.routed_by) return [];
            const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
            return [{ run_id: r.run_id, at: Number(r.created_at), phase: r.phase ?? null, by: p.routed_by,
                reason: typeof p.route_reason === 'string' && p.route_reason ? p.route_reason : null, it: num(p.iteration), max: num(p.max_iterations) }];
        });
        if (values.length) {
            await sequelize.query(
                `INSERT INTO cliq.run_history (run_id, type, at, phase, routed_by, route_reason, iteration, max_iterations) VALUES ${values.map((_, i) => `(:r${i}, '${SENT_BACK}', :a${i}, :p${i}, :b${i}, :w${i}, :i${i}, :m${i})`).join(', ')}`,
                { replacements: Object.assign({}, ...values.map((v, i) => ({ [`r${i}`]: v.run_id, [`a${i}`]: v.at, [`p${i}`]: v.phase, [`b${i}`]: v.by, [`w${i}`]: v.reason, [`i${i}`]: v.it, [`m${i}`]: v.max }))) },
            );
        }
        const last = rows[rows.length - 1]!;
        after = { at: Number(last.created_at), id: String(last.id) };
    }
}
