/**
 * The org an event belongs to (PLAN-personal-destinations-per-org.md): an org-wide event's own org, else its realm's.
 * A person's own destinations that name an org — Slack DMs, extra emails, webhooks — take only that org's events.
 */
import { QueryTypes } from 'sequelize';

import type { NotificationPayload } from './types.js';

const known = new WeakMap<NotificationPayload, Promise<string | null>>();

/** The event's org id, or null when it has none (looked up once per payload). */
export function event_org_id(payload: NotificationPayload): Promise<string | null> {
	let found = known.get(payload);
	if (!found) {
		found = look_up(payload);
		known.set(payload, found);
	}
	return found;
}

async function look_up(payload: NotificationPayload): Promise<string | null> {
	if (typeof payload.org_id === 'string' && payload.org_id) return payload.org_id;
	if (typeof payload.realm_id !== 'string' || !payload.realm_id) return null;
	const { get_sequelize } = await import('../db/sequelize.js');
	const [row] = await get_sequelize().query<{ org_id: string | null }>(
		'SELECT org_id FROM cliq.realms WHERE id = :realm_id',
		{ replacements: { realm_id: payload.realm_id }, type: QueryTypes.SELECT },
	);
	return row?.org_id ? String(row.org_id) : null;
}
