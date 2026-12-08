/**
 * Scheduled runs (PLAN-scheduled-runs.md). A schedule is a realm's resource: which team, with which inputs, when (cron in
 * a timezone), on whose behalf. Core fires it by putting a run in the realm's run queue as its owner — the same path as
 * Run in the hub (`DispatchService.enqueue`) — so a scheduled run is an ordinary run from there on.
 *
 * Every fire is recorded on the schedule first (its last result, and `cliq.schedule_fires`); the `schedule.*` events
 * come after, for rules only.
 */
import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';

import { visible_realm_ids } from '../auth/route_policy/visible.js';
import { get_sequelize } from '../db/sequelize.js';
import { ApiError } from '../lib/api_error.js';
import { get_logger } from '../lib/log.js';
import type { ScheduleResult } from './schedule.schema.js';
import { local_stamp, next_time, next_times, schedule_time_problem } from './schedule_time.js';

const log = get_logger('svc.schedules');

/** At most this many schedules in one realm. */
export const MAX_SCHEDULES_PER_REALM = 50;
/** A fire with no daemon online waits this long for one, then is missed (`SCHEDULE_WAIT_FOR_DAEMON_MS` for local checks). */
export const WAIT_FOR_DAEMON_MS = parseInt(process.env.SCHEDULE_WAIT_FOR_DAEMON_MS ?? '', 10) || 10 * 60 * 1000;
/** Fires listed with a schedule. */
const FIRES_SHOWN = 20;

export type Overlap = 'skip' | 'allow';

/** A schedule on the wire. */
export interface ScheduleData {
	schedule_id: string;
	realm_id: string;
	name: string;
	team_id: string;
	inputs: Record<string, unknown>;
	cron: string;
	timezone: string;
	owner_id: string;
	enabled: boolean;
	paused_reason: string | null;
	overlap: Overlap;
	next_run_at: number | null;
	/** While a fire waits for a daemon to come online: since when. */
	waiting_since: number | null;
	last_fired_at: number | null;
	last_result: ScheduleResult | null;
	last_reason: string | null;
	last_run_id: string | null;
	created_by: string;
	created_at: number;
	updated_at: number;
}

/** One fire, oldest last. */
export interface ScheduleFireData {
	at: number;
	result: ScheduleResult;
	reason: string | null;
	run_id: string | null;
}

type Row = Record<string, unknown>;

const num = (v: unknown): number | null => (v == null ? null : Number(v));

function to_data(r: Row): ScheduleData {
	return {
		schedule_id: String(r.id),
		realm_id: String(r.realm_id),
		name: String(r.name),
		team_id: String(r.team_id),
		inputs: (r.inputs && typeof r.inputs === 'object' ? r.inputs : {}) as Record<string, unknown>,
		cron: String(r.cron),
		timezone: String(r.timezone),
		owner_id: String(r.owner_id),
		enabled: Boolean(r.enabled),
		paused_reason: (r.paused_reason as string | null) ?? null,
		overlap: r.overlap === 'allow' ? 'allow' : 'skip',
		next_run_at: num(r.next_run_at),
		waiting_since: num(r.waiting_since),
		last_fired_at: num(r.last_fired_at),
		last_result: (r.last_result as ScheduleResult | null) ?? null,
		last_reason: (r.last_reason as string | null) ?? null,
		last_run_id: (r.last_run_id as string | null) ?? null,
		created_by: String(r.created_by),
		created_at: Number(r.created_at),
		updated_at: Number(r.updated_at),
	};
}

async function query<T = Row>(sql: string, replacements: Record<string, unknown>): Promise<T[]> {
	return await get_sequelize().query(sql, { replacements, type: QueryTypes.SELECT }) as unknown as T[];
}

async function exec(sql: string, replacements: Record<string, unknown>): Promise<void> {
	await get_sequelize().query(sql, { replacements });
}

/** Whether `user_id` may start this team's runs in the realm (realm operate + `teams.run`, as `runs/enqueue`). */
async function may_run(user_id: string, realm_id: string): Promise<boolean> {
	return (await visible_realm_ids(user_id, { need: 'operate', perm: 'teams.run' })).includes(realm_id);
}

/** Whether `user_id` administers the realm. */
async function is_realm_admin(user_id: string, realm_id: string): Promise<boolean> {
	return (await visible_realm_ids(user_id, { need: 'admin' })).includes(realm_id);
}

export interface ScheduleCreateInput {
	realm_id: string;
	name: string;
	team_id: string;
	inputs?: Record<string, unknown>;
	cron: string;
	timezone: string;
	overlap?: Overlap;
}

export type ScheduleUpdateInput = Partial<Omit<ScheduleCreateInput, 'realm_id'>> & {
	schedule_id: string;
	enabled?: boolean;
	/** A realm admin becomes the schedule's owner. */
	take_over?: boolean;
};

/** What a fire did, for `run_now` and tests. */
export interface FireOutcome {
	result: ScheduleResult | 'waiting';
	reason: string | null;
	run_id: string | null;
}

export class ScheduleService {
	/** The realm's schedules (or one team's), by name. */
	static async list(realm_id: string, team_id?: string): Promise<ScheduleData[]> {
		const rows = await query(
			`SELECT * FROM cliq.schedules WHERE realm_id = :realm_id ${team_id ? 'AND team_id = :team_id' : ''} ORDER BY lower(name), id`,
			{ realm_id, team_id: team_id ?? null },
		);
		return rows.map(to_data);
	}

	/** One schedule, or null. */
	static async find(schedule_id: string): Promise<ScheduleData | null> {
		const [row] = await query('SELECT * FROM cliq.schedules WHERE id = :id', { id: schedule_id });
		return row ? to_data(row) : null;
	}

	/** One schedule with its last fires (newest first). @throws ApiError 404 */
	static async get(schedule_id: string): Promise<ScheduleData & { fires: ScheduleFireData[]; upcoming: number[] }> {
		const s = await ScheduleService.find(schedule_id);
		if (!s) throw ApiError.not_found('Schedule not found');
		const fires = (await query<{ at: string | number; result: ScheduleResult; reason: string | null; run_id: string | null }>(
			'SELECT at, result, reason, run_id FROM cliq.schedule_fires WHERE schedule_id = :id ORDER BY at DESC, id DESC LIMIT :n',
			{ id: schedule_id, n: FIRES_SHOWN },
		)).map((f) => ({ at: Number(f.at), result: f.result, reason: f.reason, run_id: f.run_id }));
		const upcoming = s.enabled ? next_times(s.cron, s.timezone, Date.now(), 5) : [];
		return { ...s, fires, upcoming };
	}

	/** Names of these schedules, for run lists (`{ id → name }`). */
	static async names(ids: string[]): Promise<Map<string, string>> {
		const wanted = [...new Set(ids.filter(Boolean))];
		if (!wanted.length) return new Map();
		const rows = await query<{ id: string; name: string }>('SELECT id, name FROM cliq.schedules WHERE id IN (:ids)', { ids: wanted });
		return new Map(rows.map((r) => [String(r.id), r.name]));
	}

	/**
	 * A new schedule, owned by its creator.
	 *
	 * @throws ApiError 422 — bad cron or timezone, faster than every 5 minutes, over the realm's limit, the team not
	 *   installed in the realm or missing a required input; 403 — the creator may not start this team's runs
	 */
	static async create(input: ScheduleCreateInput, actor_id: string): Promise<ScheduleData> {
		if (!await may_run(actor_id, input.realm_id)) throw ApiError.forbidden('You can’t start this team’s runs in this realm');
		const name = input.name.trim();
		ScheduleService.check_time(input.cron, input.timezone);
		const [{ n }] = await query<{ n: string }>('SELECT count(*) AS n FROM cliq.schedules WHERE realm_id = :realm_id', { realm_id: input.realm_id });
		if (Number(n) >= MAX_SCHEDULES_PER_REALM) throw ApiError.unprocessable(`A realm has at most ${MAX_SCHEDULES_PER_REALM} schedules`, 'too_many_schedules');
		const inputs = input.inputs ?? {};
		const { DispatchService } = await import('./dispatch.service.js');
		await DispatchService.check_schedulable(input.team_id, input.realm_id, inputs);

		const id = randomUUID();
		const now = Date.now();
		await exec(
			`INSERT INTO cliq.schedules (id, realm_id, name, team_id, inputs, cron, timezone, owner_id, enabled, overlap, next_run_at, created_by, created_at, updated_at)
			 VALUES (:id, :realm_id, :name, :team_id, CAST(:inputs AS jsonb), :cron, :timezone, :owner, true, :overlap, :next, :owner, :now, :now)`,
			{
				id, realm_id: input.realm_id, name, team_id: input.team_id, inputs: JSON.stringify(inputs), cron: input.cron.trim(), timezone: input.timezone,
				owner: actor_id, overlap: input.overlap ?? 'skip', next: next_time(input.cron, input.timezone, now), now,
			},
		);
		log.info('schedule_created', { schedule_id: id, realm_id: input.realm_id, team_id: input.team_id });
		return (await ScheduleService.find(id))!;
	}

	/**
	 * Changes a schedule. Its owner (still allowed to start the team's runs) or a realm admin; `take_over` makes a realm
	 * admin its owner. A new time, or switching it on, works out the next time afresh (and clears a pause).
	 *
	 * @throws ApiError 404, 403, 422 (as create)
	 */
	static async update(input: ScheduleUpdateInput, actor_id: string): Promise<ScheduleData> {
		const s = await ScheduleService.find(input.schedule_id);
		if (!s) throw ApiError.not_found('Schedule not found');
		const admin = await is_realm_admin(actor_id, s.realm_id);
		if (!admin && !(s.owner_id === actor_id && await may_run(actor_id, s.realm_id))) {
			throw ApiError.forbidden('Only the schedule’s owner or a realm admin can change it');
		}
		if (input.take_over && !admin) throw ApiError.forbidden('Only a realm admin can take a schedule over');
		const owner_id = input.take_over ? actor_id : s.owner_id;

		const cron = input.cron?.trim() ?? s.cron;
		const timezone = input.timezone ?? s.timezone;
		if (input.cron !== undefined || input.timezone !== undefined) ScheduleService.check_time(cron, timezone);
		const team_id = input.team_id ?? s.team_id;
		const inputs = input.inputs ?? s.inputs;
		if (input.team_id !== undefined || input.inputs !== undefined) {
			const { DispatchService } = await import('./dispatch.service.js');
			await DispatchService.check_schedulable(team_id, s.realm_id, inputs);
		}
		const enabled = input.enabled ?? s.enabled;
		const now = Date.now();
		const retime = input.cron !== undefined || input.timezone !== undefined || (input.enabled === true && !s.enabled);
		await exec(
			`UPDATE cliq.schedules SET name = :name, team_id = :team_id, inputs = CAST(:inputs AS jsonb), cron = :cron, timezone = :timezone,
			        overlap = :overlap, enabled = :enabled, paused_reason = :paused_reason, owner_id = :owner_id,
			        next_run_at = :next, waiting_since = :waiting, updated_at = :now
			  WHERE id = :id`,
			{
				id: s.schedule_id, name: input.name?.trim() ?? s.name, team_id, inputs: JSON.stringify(inputs), cron, timezone,
				overlap: input.overlap ?? s.overlap, enabled, paused_reason: enabled ? null : (input.enabled === false ? null : s.paused_reason),
				owner_id, next: retime ? next_time(cron, timezone, now) : s.next_run_at, waiting: enabled ? s.waiting_since : null, now,
			},
		);
		log.info('schedule_updated', { schedule_id: s.schedule_id, enabled, took_over: Boolean(input.take_over) });
		return (await ScheduleService.find(s.schedule_id))!;
	}

	/** Deletes a schedule (its owner or a realm admin); its runs keep their `schedule_id`. @throws ApiError 404, 403 */
	static async remove(schedule_id: string, actor_id: string): Promise<void> {
		const s = await ScheduleService.find(schedule_id);
		if (!s) throw ApiError.not_found('Schedule not found');
		if (s.owner_id !== actor_id && !await is_realm_admin(actor_id, s.realm_id)) {
			throw ApiError.forbidden('Only the schedule’s owner or a realm admin can delete it');
		}
		await exec('DELETE FROM cliq.schedules WHERE id = :id', { id: schedule_id });
		log.info('schedule_deleted', { schedule_id });
	}

	/**
	 * Fires a schedule once now (its owner or a realm admin), with the same checks as a timed fire; its next time stays.
	 * With no daemon online it's missed at once (nothing waits).
	 *
	 * @throws ApiError 404, 403
	 */
	static async run_now(schedule_id: string, actor_id: string): Promise<FireOutcome> {
		const s = await ScheduleService.find(schedule_id);
		if (!s) throw ApiError.not_found('Schedule not found');
		if (s.owner_id !== actor_id && !await is_realm_admin(actor_id, s.realm_id)) {
			throw ApiError.forbidden('Only the schedule’s owner or a realm admin can run it now');
		}
		return ScheduleService.fire(s, Date.now(), { wait: false });
	}

	/** @throws ApiError 422 `invalid_schedule` with why */
	static check_time(cron: string, timezone: string): void {
		const problem = schedule_time_problem(cron, timezone);
		if (problem) throw ApiError.unprocessable(problem, 'invalid_schedule');
	}

	/**
	 * One sweep pass at `now` (the caller holds the sweep lock, so one Core instance fires each schedule): every enabled
	 * schedule that is due, or waiting for a daemon, fires. A due schedule's next time is worked out from `now`, so a
	 * Core that was down fires once, never a burst of missed times.
	 */
	static async sweep(now: number): Promise<number> {
		const due = (await query('SELECT * FROM cliq.schedules WHERE enabled AND (next_run_at <= :now OR waiting_since IS NOT NULL) ORDER BY next_run_at NULLS LAST, id LIMIT 200', { now })).map(to_data);
		for (const s of due) {
			try {
				if (s.next_run_at != null && s.next_run_at <= now) {
					// A new time while the last one still waits: that one is missed.
					if (s.waiting_since != null) await ScheduleService.record(s, now, { result: 'missed', reason: 'no daemon came online before the next time', run_id: null });
					await exec('UPDATE cliq.schedules SET next_run_at = :next, waiting_since = :now, updated_at = :now WHERE id = :id', { id: s.schedule_id, next: next_time(s.cron, s.timezone, now), now });
					s.waiting_since = now;
				}
				await ScheduleService.fire(s, now, { wait: true });
			} catch (err) {
				log.error('schedule_fire_failed', { schedule_id: s.schedule_id, error: err instanceof Error ? err.message : String(err) });
			}
		}
		return due.length;
	}

	/**
	 * Fires a schedule at `now`: the owner must still be allowed (else the schedule pauses, with why); with `skip`, not
	 * while its last run is live; with no daemon online, it waits (`wait`) up to {@link WAIT_FOR_DAEMON_MS}, else it's
	 * missed; otherwise the run goes in the realm's queue as the owner.
	 */
	static async fire(s: ScheduleData, now: number, opts: { wait: boolean }): Promise<FireOutcome> {
		const done = async (o: FireOutcome) => { await ScheduleService.record(s, now, o as FireOutcome & { result: ScheduleResult }); return o; };

		if (!await may_run(s.owner_id, s.realm_id)) {
			const reason = 'its owner can no longer start this team’s runs in this realm';
			await exec('UPDATE cliq.schedules SET enabled = false, paused_reason = :reason, waiting_since = NULL, updated_at = :now WHERE id = :id', { id: s.schedule_id, reason, now });
			return done({ result: 'paused', reason, run_id: null });
		}
		if (s.overlap === 'skip' && s.last_run_id) {
			const [live] = await query("SELECT 1 FROM cliq.team_runs WHERE run_id = :run_id AND state IN ('running', 'awaiting_input')", { run_id: s.last_run_id });
			if (live) return done({ result: 'skipped', reason: 'its last run is still going', run_id: null });
		}
		const { RealmService } = await import('./realm.service.js');
		const online = await RealmService.list_online_daemon_ids_in_realm(s.realm_id, s.owner_id);
		if (online.length === 0) {
			const since = s.waiting_since ?? now;
			if (opts.wait && now - since < WAIT_FOR_DAEMON_MS) return { result: 'waiting', reason: 'no daemon online in this realm', run_id: null };
			return done({ result: 'missed', reason: 'no daemon online in this realm', run_id: null });
		}

		const { DispatchService } = await import('./dispatch.service.js');
		try {
			const { item } = await DispatchService.enqueue({
				realm_id: s.realm_id,
				kind: 'run',
				payload: {
					team_id: s.team_id,
					inputs: s.inputs,
					run_context: { inputs: s.inputs },
					run_name: `${slug(s.name)}-${local_stamp(now, s.timezone)}`,
					schedule_id: s.schedule_id,
				},
				user_id: s.owner_id,
				org_ids: await org_ids_of(s.owner_id),
			});
			return done({ result: 'started', reason: null, run_id: item.run_id ?? null });
		} catch (err) {
			return done({ result: 'missed', reason: err instanceof Error ? err.message : String(err), run_id: null });
		}
	}

	/** Records a fire on the schedule (first), then its event for rules (best effort). */
	static async record(s: ScheduleData, now: number, o: { result: ScheduleResult; reason: string | null; run_id: string | null }): Promise<void> {
		await exec(
			`UPDATE cliq.schedules SET last_fired_at = :now, last_result = :result, last_reason = :reason, waiting_since = NULL,
			        last_run_id = COALESCE(:run_id, last_run_id), updated_at = :now WHERE id = :id`,
			{ id: s.schedule_id, now, result: o.result, reason: o.reason, run_id: o.run_id },
		);
		await exec('INSERT INTO cliq.schedule_fires (schedule_id, at, result, reason, run_id) VALUES (:id, :at, :result, :reason, :run_id)', {
			id: s.schedule_id, at: now, result: o.result, reason: o.reason, run_id: o.run_id,
		});
		log.info('schedule_fired', { schedule_id: s.schedule_id, result: o.result, reason: o.reason, run_id: o.run_id });
		try {
			const { EventSubmitService } = await import('./events_service.js');
			const type = o.result === 'started' ? 'schedule.fired' : `schedule.${o.result}`;
			await EventSubmitService.submit({
				type,
				realm_id: s.realm_id,
				...(o.run_id ? { run_id: o.run_id } : {}),
				actor_id: s.owner_id,
				title: `Schedule ${s.name}: ${o.result}`,
				message: o.reason ?? (o.result === 'started' ? 'A run was started.' : ''),
				payload: { schedule_id: s.schedule_id, schedule_name: s.name, team_id: s.team_id, result: o.result, ...(o.reason ? { reason: o.reason } : {}) },
			}, { system: true });
		} catch (err) {
			log.warn('schedule_event_failed', { schedule_id: s.schedule_id, error: err instanceof Error ? err.message : String(err) });
		}
	}
}

/** `nightly-parse` from "Nightly parse". */
function slug(name: string): string {
	return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'schedule';
}

/** The orgs a person is an active member of. */
async function org_ids_of(user_id: string): Promise<string[]> {
	const rows = await query<{ org_id: string }>("SELECT org_id FROM cliq.org_members WHERE user_id = :user_id AND status = 'active'", { user_id });
	return rows.map((r) => String(r.org_id));
}
