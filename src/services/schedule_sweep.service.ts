/**
 * The schedule sweep (PLAN-scheduled-runs.md): every 30 seconds, the schedules that are due (or waiting for a daemon)
 * fire. One Core instance sweeps at a time — a Postgres advisory lock, as the invite sweep — so each schedule fires
 * once however many instances run.
 */
import { get_sequelize } from '../db/sequelize.js';
import { get_logger } from '../lib/log.js';
import { ScheduleService } from './schedule.service.js';

const log = get_logger('svc.schedule_sweep');

export const SCHEDULE_SWEEP_LOCK_KEY = 0x5c4ed1;
const SCHEDULE_SWEEP_INTERVAL_MS = parseInt(process.env.SCHEDULE_SWEEP_MS ?? '30000', 10);

type LockConnection = { query: (text: string, values: unknown[]) => Promise<{ rows: Array<{ locked?: boolean }> }> };

let _timer: ReturnType<typeof setInterval> | null = null;

/** One sweep at `now`, unless another instance holds the lock. Returns how many schedules it looked at, or null. */
export async function run_schedule_sweep(now: number = Date.now()): Promise<number | null> {
	const manager = get_sequelize().connectionManager;
	const connection = await manager.getConnection({ type: 'write' }) as unknown as LockConnection;
	try {
		const { rows } = await connection.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEDULE_SWEEP_LOCK_KEY]);
		if (!rows[0]?.locked) {
			log.debug('schedule_sweep_skipped', { reason: 'locked' });
			return null;
		}
		try {
			return await ScheduleService.sweep(now);
		} finally {
			await connection.query('SELECT pg_advisory_unlock($1)', [SCHEDULE_SWEEP_LOCK_KEY]);
		}
	} finally {
		await manager.releaseConnection(connection as never);
	}
}

function run_logged(): void {
	run_schedule_sweep().catch((err) => {
		log.error('schedule_sweep_failed', { error: err instanceof Error ? err.message : String(err) });
	});
}

/** Starts the periodic schedule sweep (runs once right away). */
export function start_schedule_sweep(): void {
	if (_timer) return;
	run_logged();
	_timer = setInterval(run_logged, SCHEDULE_SWEEP_INTERVAL_MS);
	_timer.unref();
}

/** Stops the sweep (graceful shutdown). */
export function stop_schedule_sweep(): void {
	if (_timer) {
		clearInterval(_timer);
		_timer = null;
	}
}
