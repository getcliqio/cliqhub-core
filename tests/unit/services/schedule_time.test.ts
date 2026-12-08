/** When a schedule fires (PLAN-scheduled-runs.md): cron in a timezone, daylight saving, the 5-minute floor. */
import { describe, it, expect } from 'vitest';
import { local_stamp, next_time, next_times, schedule_time_problem } from '../../../src/services/schedule_time.js';

const at = (iso: string) => new Date(iso).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('schedule times', () => {
	it('weekdays at 9:00 in Los Angeles, across the end of daylight saving (17:00Z, then 17:00Z in winter → 16:00Z in summer)', () => {
		// Fri Oct 30 2026 → Mon Nov 2 (daylight saving ended Sun Nov 1): 9:00 PDT is 16:00Z, 9:00 PST is 17:00Z.
		expect(next_times('0 9 * * 1-5', 'America/Los_Angeles', at('2026-10-30T12:00:00Z'), 2).map(iso))
			.toEqual(['2026-10-30T16:00:00.000Z', '2026-11-02T17:00:00.000Z']);
	});

	it('the next time is strictly after the given moment', () => {
		expect(iso(next_time('*/15 * * * *', 'UTC', at('2026-12-07T10:15:00Z'))!)).toBe('2026-12-07T10:30:00.000Z');
	});

	it('accepts a good schedule; says why it refuses a bad one', () => {
		expect(schedule_time_problem('0 9 * * 1-5', 'America/Los_Angeles')).toBeNull();
		expect(schedule_time_problem('*/5 * * * *', 'UTC')).toBeNull();
		expect(schedule_time_problem('* * * * *', 'UTC')).toBe('A schedule may fire at most every 5 minutes');
		expect(schedule_time_problem('*/4 * * * *', 'UTC')).toBe('A schedule may fire at most every 5 minutes');
		expect(schedule_time_problem('0 9 * * 1-5', 'Mars/Olympus')).toMatch(/^Unknown timezone 'Mars\/Olympus'/);
		expect(schedule_time_problem('0 9 * *', 'UTC')).toBe('A schedule is 5 cron fields: minute hour day-of-month month day-of-week');
		expect(schedule_time_problem('0 25 * * *', 'UTC')).toMatch(/^Invalid cron: /);
	});

	it('a run name’s stamp is the local time', () => {
		expect(local_stamp(at('2026-12-08T17:00:00Z'), 'America/Los_Angeles')).toBe('2026-12-08-0900');
		expect(local_stamp(at('2026-12-08T00:05:00Z'), 'UTC')).toBe('2026-12-08-0005');
	});
});
