/**
 * Where a notification is about and where its button goes. An event that carries its own link (`url` — a Hug's page, an
 * invite) keeps it; a run's event without one links to that run's page; anything else to CliqHub's home. Slack and
 * email use this, so "Open in CliqHub" on a failed run opens the run, and a Slack message can say which org and realm
 * it's about.
 */
import { QueryTypes } from 'sequelize';

import { public_app_url } from '../config/env.js';
import type { NotificationPayload } from './types.js';

/**
 * The payload with, where they're missing: `org_slug` / `realm_slug` (the event's org and realm, by its realm or its
 * org); for a run's event, `team_slug` (`@scope/name`) and `url` / `url_label` (the run's page). Otherwise as it is.
 */
export async function with_event_link(p: NotificationPayload): Promise<NotificationPayload> {
	const app = public_app_url();
	const run_id = typeof p.run_id === 'string' && p.run_id ? p.run_id : null;
	const realm_id = typeof p.realm_id === 'string' && p.realm_id ? p.realm_id : null;
	const org_id = typeof p.org_id === 'string' && p.org_id ? p.org_id : null;
	const { get_sequelize } = await import('../db/sequelize.js');
	const one = async <T extends object>(sql: string, replacements: Record<string, unknown>): Promise<T | null> =>
		((await get_sequelize().query<T>(sql, { replacements, type: QueryTypes.SELECT }).catch(() => [])) as T[])[0] ?? null;

	if (run_id && !(typeof p.team_slug === 'string' && p.team_slug.trim())) {
		const team = await one<{ team: string | null }>('SELECT team_label AS team FROM cliq.team_runs WHERE run_id = :run_id', { run_id });
		if (team?.team) p = { ...p, team_slug: team.team };
	}

	// Which org and realm it's about (a realm's event: its realm and org; an org-wide one: its org).
	let where: { org: string; realm: string | null } | null = null;
	if (realm_id) where = await one<{ org: string; realm: string }>('SELECT o.slug AS org, r.slug AS realm FROM cliq.realms r JOIN cliq.orgs o ON o.id = r.org_id WHERE r.id = :realm_id', { realm_id });
	else if (org_id) where = await one<{ org: string; realm: null }>('SELECT slug AS org, NULL AS realm FROM cliq.orgs WHERE id = :org_id', { org_id });
	if (where) p = { ...p, org_slug: where.org, ...(where.realm ? { realm_slug: where.realm } : {}) };

	if (typeof p.url === 'string' && p.url.startsWith(`${app}/`)) return p;
	if (!run_id || !where?.realm) return p;
	const url = `${app}/o/${encodeURIComponent(where.org)}/realms/${encodeURIComponent(where.realm)}/runs/${encodeURIComponent(run_id)}`;
	return { ...p, url, url_label: 'Open the run' };
}
