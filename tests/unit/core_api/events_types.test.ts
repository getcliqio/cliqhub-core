import { describe, it, expect } from 'vitest';

import {
	EVENT_TYPES,
	is_event_type,
	EVENT_TYPE_SEVERITY,
	is_system_event_type,
} from '../../../src/schemas/event_types.js';

describe('event types catalog', () => {
	it('includes core run, phase, team, daemon, realm types, and the Hug events CliqHub tells its people', () => {
		expect(EVENT_TYPES).toContain('run.started');
		expect(EVENT_TYPES).toContain('phase.timed_out');
		// Retired (PLAN-notifications-v2 B4.5): a phase that needs a person posts its own Hug to its channels.
		expect(EVENT_TYPES).not.toContain('hug.review_requested');
		expect(EVENT_TYPES).not.toContain('phase.input_required');
		expect(EVENT_TYPES).toContain('phase.resumed');
		// Hugs are asked in getHugs; CliqHub tells its people, in getHugs' words (PLAN-gethugs-partner-notifications.md).
		expect(EVENT_TYPES.filter((t) => t.startsWith('hug.'))).toEqual(['hug.asked', 'hug.reminded', 'hug.answered', 'hug.closed', 'hug.expired', 'hug.cancelled']);
		// Raised only by CliqHub (from getHugs' feed): `events/submit` refuses them.
		expect(is_system_event_type('hug.asked')).toBe(true);
		for (const t of ['notification.no_access', 'phase.inputs_supplied']) expect(EVENT_TYPES).not.toContain(t);
		expect(EVENT_TYPES).toContain('team.published');
		expect(EVENT_TYPES).toContain('daemon.removed');
		expect(EVENT_TYPES).toContain('realm.key_rotated');
		expect(EVENT_TYPES).toContain('notification.test');
	});

	it('includes daemon.outbox.{dead,recovered} for outbox-stuck alerting', () => {
		// The daemon's local outbox emits these when its dead-count
		// transitions across zero — they're the alerting channel that
		// tells operators to open the Hub outbox card.
		expect(EVENT_TYPES).toContain('daemon.outbox.dead');
		expect(EVENT_TYPES).toContain('daemon.outbox.recovered');
		expect(EVENT_TYPE_SEVERITY['daemon.outbox.dead']).toBe('error');
		expect(EVENT_TYPE_SEVERITY['daemon.outbox.recovered']).toBe('info');
	});

	it('includes phase.idle (notify-only idle watchdog, severity warn)', () => {
		expect(EVENT_TYPES).toContain('phase.idle');
		expect(is_event_type('phase.idle')).toBe(true);
		expect(EVENT_TYPE_SEVERITY['phase.idle']).toBe('warn');
	});

	it('rejects unknown and legacy stuck / yanked names', () => {
		expect(is_event_type('run.started')).toBe(true);
		expect(is_event_type('phase.stuck')).toBe(false);
		expect(is_event_type('team.yanked')).toBe(false);
		expect(is_event_type('daemon.key_rotated')).toBe(false);
		expect(is_event_type('on_complete')).toBe(false);
		expect(is_event_type('')).toBe(false);
	});

	it('rejects underscored daemon legacy lifecycle strings', () => {
		// Yamazaki: Hub accepts catalog names only — no coerce/alias.
		expect(is_event_type('phase_start')).toBe(false);
		expect(is_event_type('phase_awaiting_input')).toBe(false);
		expect(is_event_type('run_started')).toBe(false);
		expect(is_event_type('on_phase_stuck')).toBe(false);
	});

	it('has a severity default for every catalog type', () => {
		for (const type of EVENT_TYPES) {
			expect(EVENT_TYPE_SEVERITY[type]).toBeTruthy();
		}
	});
});
