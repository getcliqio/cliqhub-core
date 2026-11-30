/**
 * Where a notification's button goes. An event that carries its own link (`url` — a Hug's page, an invite) keeps it;
 * a run's event without one links to that run's page; anything else to CliqHub's home. Slack and email use this, so
 * "Open in CliqHub" on a failed run opens the run.
 */
import { QueryTypes } from 'sequelize';

import { public_app_url } from '../config/env.js';
import type { NotificationPayload } from './types.js';

/**
 * The payload with, for a run's event, `url` / `url_label` (its page) when it has none, and `team_slug` (`@scope/name`)
 * when it doesn't name its team (otherwise as it is).
 */
export async function with_event_link(p: NotificationPayload): Promise<NotificationPayload> {
	const app = public_app_url();
	const run_id = typeof p.run_id === 'string' && p.run_id ? p.run_id : null;
	const { get_sequelize } = await import('../db/sequelize.js');
	if (run_id && !(typeof p.team_slug === 'string' && p.team_slug.trim())) {
		const [team] = await get_sequelize().query<{ team: string }>(
			`SELECT team_label AS team FROM cliq.team_runs WHERE run_id = :run_id`,
			{ replacements: { run_id }, type: QueryTypes.SELECT },
		).catch(() => []);
		if (team?.team) p = { ...p, team_slug: team.team };
	}
	if (typeof p.url === 'string' && p.url.startsWith(`${app}/`)) return p;
	if (!run_id || typeof p.realm_id !== 'string' || !p.realm_id) return p;
	const [row] = await get_sequelize().query<{ org: string; realm: string }>(
		`SELECT o.slug AS org, r.slug AS realm FROM cliq.realms r JOIN cliq.orgs o ON o.id = r.org_id WHERE r.id = :realm_id`,
		{ replacements: { realm_id: p.realm_id }, type: QueryTypes.SELECT },
	).catch(() => []);
	if (!row) return p;
	const url = `${app}/o/${encodeURIComponent(row.org)}/realms/${encodeURIComponent(row.realm)}/runs/${encodeURIComponent(run_id)}`;
	return { ...p, url, url_label: 'Open the run' };
}
