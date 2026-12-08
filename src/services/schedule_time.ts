/**
 * When a schedule fires (PLAN-scheduled-runs.md): standard 5-field cron in an IANA timezone, daylight saving included
 * (`cron-parser` works out the times; nothing here runs anything).
 */
import { CronExpressionParser } from 'cron-parser';

/** A schedule fires at most this often (`SCHEDULE_MIN_INTERVAL_MS` shortens it for local checks). */
export const MIN_INTERVAL_MS = parseInt(process.env.SCHEDULE_MIN_INTERVAL_MS ?? '', 10) || 5 * 60 * 1000;
/** How many upcoming gaps are checked against {@link MIN_INTERVAL_MS}. */
const GAPS_CHECKED = 48;

/** Why a cron or timezone can't be used, or null when it can. */
export function schedule_time_problem(cron: string, timezone: string): string | null {
	if (!is_timezone(timezone)) return `Unknown timezone '${timezone}' (use an IANA name, e.g. America/Los_Angeles)`;
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return 'A schedule is 5 cron fields: minute hour day-of-month month day-of-week';
	let times: number[];
	try {
		times = next_times(cron, timezone, Date.now(), GAPS_CHECKED + 1);
	} catch (err) {
		return `Invalid cron: ${err instanceof Error ? err.message : String(err)}`;
	}
	if (times.length === 0) return 'This schedule never fires';
	for (let i = 1; i < times.length; i++) {
		if (times[i]! - times[i - 1]! < MIN_INTERVAL_MS) return `A schedule may fire at most every ${every(MIN_INTERVAL_MS)}`;
	}
	return null;
}

/** The next `count` fire times (unix ms) strictly after `after`. */
export function next_times(cron: string, timezone: string, after: number, count: number): number[] {
	const it = CronExpressionParser.parse(cron.trim(), { tz: timezone, currentDate: new Date(after) });
	const out: number[] = [];
	for (let i = 0; i < count && it.hasNext(); i++) out.push(it.next().toDate().getTime());
	return out;
}

/** The next fire time strictly after `after`, or null when there is none. */
export function next_time(cron: string, timezone: string, after: number): number | null {
	return next_times(cron, timezone, after, 1)[0] ?? null;
}

/** Whether `tz` is an IANA timezone this runtime knows. */
export function is_timezone(tz: string): boolean {
	if (!tz || typeof tz !== 'string') return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

/** `YYYY-MM-DD-HHMM` of `at` in the schedule's timezone, for run names. */
export function local_stamp(at: number, timezone: string): string {
	const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
		timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
	}).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
	const hour = parts.hour === '24' ? '00' : parts.hour;
	return `${parts.year}-${parts.month}-${parts.day}-${hour}${parts.minute}`;
}

/** "5 minutes", "1 minute", "30 seconds". */
function every(ms: number): string {
	if (ms % 60_000 === 0) { const m = ms / 60_000; return `${m} minute${m === 1 ? '' : 's'}`; }
	return `${Math.round(ms / 1000)} seconds`;
}
