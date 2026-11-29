import { Op } from 'sequelize';

import { InAppNotificationRepository } from '../repositories/in_app_notification_repository.js';
import { RealmMemberRepository } from '../repositories/realm_member_repository.js';
import type { NotificationPayload } from '../notifications/types.js';
import { ApiError } from '../lib/api_error.js';
import { randomUUID } from 'node:crypto';
import { get_logger } from '../lib/log.js';

const log = get_logger('svc.in_app_notification');

const in_app_repo = new InAppNotificationRepository();
const realm_member_repo = new RealmMemberRepository();

const KNOWN_TOP_LEVEL = new Set([
	'event',
	'title',
	'message',
	'realm_id',
	'team_slug',
	'run_id',
	'phase_name',
	'severity',
	'reason',
	'outcome',
	'run_name',
	'daemon_name',
	'daemon_id',
]);

export type InAppNotificationRecord = {
	id: string;
	event: string;
	title: string | null;
	message: string | null;
	realm_id: string | null;
	/** Resolved realm slug for display — null when realm was deleted. */
	realm_slug: string | null;
	/** Target user for per-user notifications. NULL = realm-wide. */
	user_id: string | null;
	team: string | null;
	run_id: string | null;
	phase: string | null;
	severity: string | null;
	payload: Record<string, unknown>;
	created_at: number;
	/** When it stopped needing anything (a Hug's item: its person answered, or the Hug ended); null while it does. */
	done_at: number | null;
};

/**
 * Persist / list in-app notifications (cliqhub channel deliverer).
 * Not an events inbox over cliq.events.
 */
export class InAppNotificationService {

	private static extra_payload(payload: NotificationPayload): Record<string, unknown> {
		// Column-backed fields stay off payload_json; everything else is preserved for the UI.
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(payload)) {
			if (KNOWN_TOP_LEVEL.has(key)) continue;
			out[key] = value;
		}
		// These are also useful in the expandable payload even when top-level columns exist.
		if (payload.reason != null) out.reason = payload.reason;
		if (payload.outcome != null) out.outcome = payload.outcome;
		if (payload.run_name != null) out.run_name = payload.run_name;
		if (payload.daemon_name != null) out.daemon_name = payload.daemon_name;
		if (payload.daemon_id != null) out.daemon_id = payload.daemon_id;
		return out;
	}

	private static to_record(row: {
		id: string;
		event: string;
		title: string | null;
		message: string | null;
		realm_id: string | null;
		user_id: string | null;
		team: string | null;
		run_id: string | null;
		phase: string | null;
		severity: string | null;
		payload_json: string;
		created_at: number;
		done_at?: number | string | null;
	}): InAppNotificationRecord {
		// Corrupt JSON must not break the list — fall back to empty object.
		let payload: Record<string, unknown> = {};
		try {
			payload = JSON.parse(row.payload_json) as Record<string, unknown>;
		} catch {
			payload = {};
		}
		return {
			id: row.id,
			event: row.event,
			title: row.title,
			message: row.message,
			realm_id: row.realm_id,
			// Slug filled later by enrich_realm_slugs (batch).
			realm_slug: null,
			user_id: row.user_id ?? null,
			team: row.team,
			run_id: row.run_id,
			phase: row.phase,
			severity: row.severity,
			payload,
			created_at: Number(row.created_at),
			done_at: row.done_at == null ? null : Number(row.done_at),
		};
	}

	/**
	 * Marks a Hug's in-app items done (PLAN-gethugs-partner-notifications.md decision 6): one person's when they answer
	 * it, everyone's when it ends. Returns how many.
	 */
	static async mark_hug_done(hug_id: string, user_id?: string): Promise<number> {
		const { get_sequelize } = await import('../db/sequelize.js');
		const [, meta] = await get_sequelize().query(
			`UPDATE cliq.in_app_notifications SET done_at = :now
			 WHERE done_at IS NULL AND event LIKE 'hug.%' AND (payload_json::jsonb ->> 'hug_id') = :hug_id
			 ${user_id ? 'AND user_id = :user_id' : ''}`,
			{ replacements: { now: Date.now(), hug_id, user_id: user_id ?? null } },
		) as [unknown, { rowCount?: number } | number];
		return typeof meta === 'number' ? meta : meta?.rowCount ?? 0;
	}

	/** Bulk-resolve realm_id → slug for a page of notifications. Single query, no N+1. */
	private static async enrich_realm_slugs(records: InAppNotificationRecord[]): Promise<void> {
		// Collect distinct realm ids so we issue one query for the whole page.
		const ids = [...new Set(
			records.map((r) => r.realm_id).filter(Boolean) as string[],
		)];
		if (ids.length === 0) return;

		try {
			const { Realm } = await import('../models/index.js');
			const realms = await Realm.findAll({
				where: { id: { [Op.in]: ids } },
				attributes: ['id', 'slug'],
			});
			const slug_map = new Map<string, string>();
			for (const r of realms) {
				slug_map.set(r.id, r.slug);
			}
			// Deleted realms leave slug null — UI can still show the raw id if needed.
			for (const rec of records) {
				if (rec.realm_id) {
					rec.realm_slug = slug_map.get(rec.realm_id) ?? null;
				}
			}
		} catch (err) { log.debug('notification_slug_lookup_failed', { error: err instanceof Error ? err.message : String(err) }); /* best-effort — slugs stay null */ }
	}

	/**
	 * Stores one in-app notification. Its `org_id` (the org inbox it shows
	 * in) comes from the realm when there is one, else from `org_id` (an org
	 * event with no realm).
	 *
	 * @param user_id - The one user it is for; null for a realm-wide row.
	 * @param org_id - The event's org, used when the payload has no realm.
	 * @param audience - Who it is for; by default a person (`user_id`), else the realm, else the org. An `org`
	 *   row keeps the payload's realm: the realm its event is about, which decides who may read it.
	 */
	static async create_from_payload(
		payload: NotificationPayload,
		user_id?: string | null,
		org_id_hint?: string | null,
		audience?: 'person' | 'realm' | 'org',
	): Promise<InAppNotificationRecord> {
		log.debug('create_from_payload', { event: payload.event, realm_id: payload.realm_id, user_id });
		// event is the routing key for rules and the inbox type filter.
		const event = String(payload.event ?? '').trim();
		if (!event) throw new Error('notification payload.event is required');

		const id = randomUUID();
		const created_at = Date.now();

		// Denormalize org_id from realm so org-scoped inbox queries stay cheap.
		let org_id: string | null = org_id_hint ?? null;
		const realm_id_val = payload.realm_id?.trim() || null;
		if (realm_id_val) {
			try {
				const { Realm } = await import('../models/index.js');
				const realm = await Realm.findByPk(realm_id_val, { attributes: ['org_id'] });
				if (realm?.org_id) org_id = realm.org_id;
			} catch (err) { log.warn('notification_org_lookup_failed', { error: err instanceof Error ? err.message : String(err) }); /* best-effort */ }
		}

		const row = await in_app_repo.create_one({
			id,
			event,
			title: payload.title?.trim() || null,
			message: payload.message?.trim() || null,
			realm_id: realm_id_val,
			org_id,
			user_id: user_id ?? null,
			team: payload.team_slug?.trim() || null,
			run_id: payload.run_id?.trim() || null,
			phase: payload.phase_name?.trim() || null,
			severity: payload.severity?.trim() || null,
			audience: audience ?? (user_id ? 'person' : realm_id_val ? 'realm' : 'org'),
			payload_json: JSON.stringify(InAppNotificationService.extra_payload(payload)),
			created_at,
		});
		log.info('notification_created', { id, event, realm_id: realm_id_val, org_id, user_targeted: Boolean(user_id) });
		return InAppNotificationService.to_record(row);
	}

	/**
	 * Visibility — the row's audience, then access (notifications/event_access.ts):
	 *   - `person` rows addressed to the caller;
	 *   - `realm` rows of realms the caller is a member of;
	 *   - `org` rows of the caller's orgs (or no org: account-wide announcements);
	 * and, for any row about a realm, only when the caller may see that event there (a standing in the
	 * realm with the event's permission). Worked out at read time, so it follows joins, leaves and role
	 * changes.
	 */
	static async list_for_user(opts: {
		user_id: string;
		realm_id?: string;
		/** Org boundary — only show notifications for this org. */
		org_id?: string;
		/** Multi-select realm filter (facet). Both id and slug are accepted;
		 * slugs are resolved to ids caller-side. Intersected with membership. */
		realms?: string[];
		types?: string[];
		severities?: string[];
		teams?: string[];
		run_id?: string;
		phases?: string[];
		q?: string;
		since_ms?: number;
		until_ms?: number;
		/** When true, only return events for runs the user initiated. */
		initiated_by_me?: boolean;
		limit?: number;
		offset?: number;
	}): Promise<{ notifications: InAppNotificationRecord[]; total: number }> {
		log.debug('list_for_user', { user_id: opts.user_id, realm_id: opts.realm_id, org_id: opts.org_id });
		const user_id = opts.user_id.trim();
		if (!user_id) throw ApiError.unauthorized('Authentication required');

		const limit_raw = opts.limit ?? 50;
		const limit = Math.min(Math.max(1, limit_raw), 100);
		const offset = Math.max(0, opts.offset ?? 0);

		const memberships = await realm_member_repo.find_all(
			{ member_type: 'user', member_id: user_id },
			{ attributes: ['realm_id'] },
		);
		const member_realm_ids = memberships.map((m) => m.realm_id);
		// Org-wide rows (no realm, no person, an org) are for the members of that org only;
		// rows with no org at all (account-wide announcements) stay visible to everyone.
		const { OrgMember } = await import('../models/index.js');
		const member_org_ids = (await OrgMember.findAll({
			where: { user_id, status: 'active', deleted_at: null },
			attributes: ['org_id'],
			raw: true,
		})).map((m) => String(m.org_id));

		// Accept either legacy single `realm_id` or the newer multi-select
		// `realms` array (facet). Intersect with membership so unauthorized
		// realms silently drop out rather than surfacing an error.
		const filter_realm = opts.realm_id?.trim();
		const filter_realms_raw = (opts.realms ?? []).map((r) => r.trim()).filter(Boolean);
		const requested = filter_realm
			? [filter_realm, ...filter_realms_raw]
			: filter_realms_raw;
		const allowed = requested.filter((id) => member_realm_ids.includes(id));
		if (requested.length > 0 && allowed.length === 0) {
			return { notifications: [], total: 0 };
		}

		// Audience: rows for the caller, their realms, their orgs. Older rows have no `audience`: user → person,
		// realm → realm, neither → org.
		const shared = { user_id: { [Op.is]: null } };
		const realm_rows = { ...shared, realm_id: { [Op.in]: member_realm_ids }, [Op.or]: [{ audience: 'realm' }, { audience: { [Op.is]: null } }] };
		const org_rows = {
			...shared,
			[Op.and]: [
				{ [Op.or]: [{ audience: 'org' }, { audience: { [Op.is]: null }, realm_id: { [Op.is]: null } }] },
				{ [Op.or]: [{ org_id: { [Op.is]: null } }, { org_id: { [Op.in]: member_org_ids } }] },
			],
		};
		const audience_clause = { [Op.or]: [{ user_id }, ...(member_realm_ids.length > 0 ? [realm_rows] : []), org_rows] };

		// Access: a row about a realm is read only by people who may see that event there.
		const { receivable_realms } = await import('../notifications/event_access.js');
		const can = await receivable_realms(user_id);
		const access_clause = {
			[Op.or]: [
				{ realm_id: { [Op.is]: null } },
				{ event: { [Op.like]: 'daemon.%' }, realm_id: { [Op.in]: can.daemons } },
				{ event: { [Op.like]: 'realm.%' }, realm_id: { [Op.in]: can.visible } },
				{ [Op.and]: [{ event: { [Op.notLike]: 'daemon.%' } }, { event: { [Op.notLike]: 'realm.%' } }, { realm_id: { [Op.in]: can.runs } }] },
			],
		};

		const and_parts: Record<string, unknown>[] = [audience_clause, access_clause];
		// A realm facet: rows about those realms, plus the caller's own.
		if (allowed.length > 0) and_parts.push({ [Op.or]: [{ realm_id: { [Op.in]: allowed } }, { user_id }] });

		// Events this person switched off for themselves: their shared (realm / org) notices are hidden for them.
		const { PersonSettingsService } = await import('./person_settings.service.js');
		const muted = await PersonSettingsService.muted_events(user_id);
		if (muted.length > 0) {
			const exact = muted.filter((e) => !e.includes('*'));
			const families = muted.filter((e) => e.endsWith('.*')).map((e) => `${e.slice(0, -1)}%`);
			const hidden: Record<string | symbol, unknown>[] = muted.includes('*')
				? [{}]
				: [...(exact.length ? [{ event: { [Op.in]: exact } }] : []), ...families.map((f) => ({ event: { [Op.like]: f } }))];
			if (hidden.length > 0) {
				and_parts.push({ [Op.not]: { [Op.and]: [{ user_id: { [Op.is]: null } }, { [Op.or]: hidden }] } });
			}
		}

		// Org boundary: restrict to the active org when provided.
		if (opts.org_id) and_parts.push({ org_id: opts.org_id });

		const types = (opts.types ?? []).map((t) => t.trim()).filter(Boolean);
		if (types.length > 0) and_parts.push({ event: { [Op.in]: types } });

		const severities = (opts.severities ?? []).map((s) => s.trim()).filter(Boolean);
		if (severities.length > 0) and_parts.push({ severity: { [Op.in]: severities } });

		const teams = (opts.teams ?? []).map((t) => t.trim()).filter(Boolean);
		if (teams.length > 0) and_parts.push({ team: { [Op.in]: teams } });

		const phases = (opts.phases ?? []).map((p) => p.trim()).filter(Boolean);
		if (phases.length > 0) and_parts.push({ phase: { [Op.in]: phases } });

		if (opts.run_id?.trim()) and_parts.push({ run_id: opts.run_id.trim() });

		if (opts.initiated_by_me) {
			/**
			 * Filter to events for runs the user started. Uses a subquery
			 * against cliq.events where actor_id matches and type = 'run.started'.
			 */
			const { literal: lit } = await import('sequelize');
			and_parts.push({
				run_id: {
					[Op.in]: lit(
						`(SELECT DISTINCT "run_id" FROM cliq."events" WHERE "actor_id" = '${user_id.replace(/'/g, "''")}' AND "type" = 'run.started' AND "run_id" IS NOT NULL)`,
					),
				},
			});
		}

		if (opts.since_ms != null || opts.until_ms != null) {
			const created: Record<string | symbol, number> = {};
			if (opts.since_ms != null) created[Op.gte] = opts.since_ms;
			if (opts.until_ms != null) created[Op.lte] = opts.until_ms;
			and_parts.push({ created_at: created });
		}

		const q = opts.q?.trim();
		if (q) {
			and_parts.push({
				[Op.or]: [
					{ title: { [Op.iLike]: `%${q}%` } },
					{ message: { [Op.iLike]: `%${q}%` } },
					{ event: { [Op.iLike]: `%${q}%` } },
					{ team: { [Op.iLike]: `%${q}%` } },
					{ run_id: { [Op.iLike]: `%${q}%` } },
				],
			});
		}

		const where = and_parts.length === 1
			? and_parts[0]
			: { [Op.and]: and_parts };

		const total = await in_app_repo.find_count(where as any);
		const rows = await in_app_repo.find_all(where as any, {
			order: [['created_at', 'DESC']],
			limit,
			offset,
		});
		const notifications = rows.map(InAppNotificationService.to_record);
		await InAppNotificationService.enrich_realm_slugs(notifications);
		return { notifications, total };
	}
}
