/**
 * Run history — the lifecycle of one run as people see it: started, resumed
 * (and by whom), failed, completed … The run's own record
 * (`cliq.run_history`), written by the run's operations as they happen
 * (PLAN-resources-not-events.md steps 4–5), and returned by `runs/get_by_id`
 * with `with_history: true`. The `run.*` events are emitted after, for rules;
 * nothing here reads them.
 *
 * Resume keeps the run_id, so a run that failed and was resumed has one row
 * but several attempts; this is where the attempts come from. Core records
 * who asked for a resume (`run.resume_requested`, with the person) and when an
 * ended run comes back (`run.resumed`).
 */
import { Op, QueryTypes, type Sequelize } from 'sequelize';
import { get_sequelize } from '../db/sequelize.js';
import { Run, User } from '../models/index.js';
import { EventSubmitService } from './events_service.js';
import { get_logger } from '../lib/log.js';

const log = get_logger('svc.run_history');

/** Event types that make up a run's history, oldest first. */
export const RUN_HISTORY_TYPES = ['run.started', 'run.resume_requested', 'run.resumed', 'run.completed', 'run.failed', 'run.crashed', 'run.cancelled'] as const;

/** One history entry on the wire. */
export interface RunHistoryEntry {
    type: (typeof RUN_HISTORY_TYPES)[number];
    /** Unix ms. */
    at: number;
    /** The phase the run resumed from (resume entries). */
    from_phase: string | null;
    /** The phase current at the time (e.g. where it failed). */
    phase: string | null;
    error: string | null;
    /** Who did it, when a person did (resume requests). */
    actor: { id: string; username: string | null; display_name: string | null } | null;
}

/**
 * One time a gate (or a person through a Hug gate) sent a phase back for rework. cliqd reports it with the phase's
 * status (`runs/update_status`, `sent_back`); it is kept in the run's history (`phase.sent_back` rows).
 */
export interface RunRouteBack {
    /** Unix ms. */
    at: number;
    /** The phase sent back (qualified, e.g. `parent.child` inside a sub-team). */
    phase: string | null;
    /** The gate that sent it back. */
    routed_by: string;
    /** The gate's reason, verbatim (a reviewer's comment for a Hug gate). */
    reason: string | null;
    /** Which rework this is (1 = first send-back). */
    iteration: number | null;
    max_iterations: number | null;
}

/** A send-back row in the run's history (not a lifecycle entry). */
const SENT_BACK = 'phase.sent_back';

/** Cap per run: history is for people, not an audit export. */
const MAX_ENTRIES = 200;

export class RunHistoryService {
    /**
     * Record that a person asked to resume a run from a phase (best effort; never fails the resume).
     * Skipped for a run with no realm or daemon — the event catalog requires both for run.*.
     */
    static async record_resume_request(run_id: string, from_phase: string, actor_id: string | null | undefined): Promise<void> {
        // The run's own record first; the event after it, for rules.
        await RunHistoryService.record(run_id, { type: 'run.resume_requested', from_phase, actor_id: actor_id ?? null });
        try {
            const row = await Run.findByPk(run_id, { attributes: ['run_id', 'realm_id', 'daemon_id', 'run_name', 'team_id'], raw: true }) as unknown as
                { run_id: string; realm_id: string | null; daemon_id: string | null; run_name: string | null; team_id: string | null } | null;
            if (!row?.realm_id || !row.daemon_id) return;
            await EventSubmitService.submit({
                type: 'run.resume_requested',
                realm_id: row.realm_id,
                run_id: row.run_id,
                daemon_id: row.daemon_id,
                phase: from_phase,
                payload: { run_name: row.run_name, team_id: row.team_id, from_phase },
                actor_id: actor_id ?? null,
            });
        } catch (err) {
            log.warn('resume_request_event_failed', { run_id, error: (err as Error).message });
        }
    }

    /**
     * Records one entry of a run's history — part of the operation that changed the run, not an event. Best effort: a
     * run never fails over its history (logged).
     */
    static async record(run_id: string, entry: {
        type: RunHistoryEntry['type'] | typeof SENT_BACK; phase?: string | null; from_phase?: string | null; error?: string | null; actor_id?: string | null; at?: number;
        routed_by?: string | null; route_reason?: string | null; iteration?: number | null; max_iterations?: number | null;
    }): Promise<void> {
        try {
            await get_sequelize().query(
                `INSERT INTO cliq.run_history (run_id, type, at, phase, from_phase, error, actor_id, routed_by, route_reason, iteration, max_iterations)
                 SELECT :run_id, :type, :at, :phase, :from_phase, :error, :actor_id, :routed_by, :route_reason, :iteration, :max_iterations
                  WHERE EXISTS (SELECT 1 FROM cliq.team_runs WHERE run_id = :run_id)`,
                { replacements: {
                    run_id, type: entry.type, at: entry.at ?? Date.now(), phase: entry.phase ?? null, from_phase: entry.from_phase ?? null, error: entry.error ?? null,
                    actor_id: entry.actor_id ?? null, routed_by: entry.routed_by ?? null, route_reason: entry.route_reason ?? null,
                    iteration: entry.iteration ?? null, max_iterations: entry.max_iterations ?? null,
                } },
            );
        } catch (err) {
            log.warn('run_history_record_failed', { run_id, type: entry.type, error: (err as Error).message });
        }
    }

    /** The run's history, oldest first, with the people behind resume requests. */
    static async history(run_id: string): Promise<RunHistoryEntry[]> {
        const rows = (await get_sequelize().query<{ type: RunHistoryEntry['type']; at: number | string; phase: string | null; from_phase: string | null; error: string | null; actor_id: string | null }>(
            `SELECT type, at, phase, from_phase, error, actor_id FROM cliq.run_history WHERE run_id = :run_id AND type IN (:types) ORDER BY at ASC, id ASC LIMIT :limit`,
            { replacements: { run_id, types: [...RUN_HISTORY_TYPES], limit: MAX_ENTRIES }, type: QueryTypes.SELECT },
        )).map((r) => ({
            type: r.type,
            created_at: r.at,
            payload_json: JSON.stringify({ phase: r.phase, from_phase: r.from_phase, error: r.error }),
            actor_id: r.actor_id,
        }));

        const actor_ids = [...new Set(rows.map((r) => r.actor_id).filter((x): x is string => Boolean(x)))];
        const users = actor_ids.length
            ? await User.findAll({ where: { id: { [Op.in]: actor_ids } }, attributes: ['id', 'username', 'display_name'], raw: true }) as unknown as
                Array<{ id: string; username: string | null; display_name: string | null }>
            : [];
        const by_id = new Map(users.map((u) => [String(u.id), u]));

        return rows.map((r) => {
            let payload: Record<string, unknown> = {};
            try { payload = r.payload_json ? JSON.parse(r.payload_json) as Record<string, unknown> : {}; } catch { /* a bad payload still has a type and time */ }
            const user = r.actor_id ? by_id.get(String(r.actor_id)) : undefined;
            const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
            return {
                type: r.type,
                at: Number(r.created_at),
                from_phase: str(payload.from_phase),
                phase: str(payload.phase),
                error: str(payload.error),
                actor: r.actor_id ? { id: String(r.actor_id), username: user?.username ?? null, display_name: user?.display_name ?? null } : null,
            };
        });
    }

    /**
     * The run's send-backs, oldest first. Read apart from {@link history} so a run with many phases can't push its
     * lifecycle entries past the cap.
     */
    static async route_backs(run_id: string): Promise<RunRouteBack[]> {
        const rows = await get_sequelize().query<{ at: number | string; phase: string | null; routed_by: string; route_reason: string | null; iteration: number | null; max_iterations: number | null }>(
            `SELECT at, phase, routed_by, route_reason, iteration, max_iterations FROM cliq.run_history
              WHERE run_id = :run_id AND type = :type AND routed_by IS NOT NULL ORDER BY at ASC, id ASC LIMIT :limit`,
            { replacements: { run_id, type: SENT_BACK, limit: MAX_ENTRIES }, type: QueryTypes.SELECT },
        );
        return rows.map((r) => ({
            at: Number(r.at),
            phase: r.phase || null,
            routed_by: r.routed_by,
            reason: r.route_reason || null,
            iteration: r.iteration ?? null,
            max_iterations: r.max_iterations ?? null,
        }));
    }
}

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
