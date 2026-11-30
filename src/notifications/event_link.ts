/**
 * Where a notification's button goes. An event that carries its own link (`url` — a Hug's page, an invite) keeps it;
 * a run's event without one links to that run's page; anything else to CliqHub's home. Slack and email use this, so
 * "Open in CliqHub" on a failed run opens the run.
 */
import { QueryTypes } from 'sequelize';

import { public_app_url } from '../config/env.js';
import type { NotificationPayload } from './types.js';

/** The payload with `url` / `url_label` filled in for a run's event that has none (otherwise as it is). */
export async function with_event_link(p: NotificationPayload): Promise<NotificationPayload> {
	const app = public_app_url();
	if (typeof p.url === 'string' && p.url.startsWith(`${app}/`)) return p;
	if (typeof p.run_id !== 'string' || !p.run_id || typeof p.realm_id !== 'string' || !p.realm_id) return p;
	const { get_sequelize } = await import('../db/sequelize.js');
	const [row] = await get_sequelize().query<{ org: string; realm: string }>(
		`SELECT o.slug AS org, r.slug AS realm FROM cliq.realms r JOIN cliq.orgs o ON o.id = r.org_id WHERE r.id = :realm_id`,
		{ replacements: { realm_id: p.realm_id }, type: QueryTypes.SELECT },
	).catch(() => []);
	if (!row) return p;
	const url = `${app}/o/${encodeURIComponent(row.org)}/realms/${encodeURIComponent(row.realm)}/runs/${encodeURIComponent(p.run_id)}`;
	return { ...p, url, url_label: 'Open the run' };
}
