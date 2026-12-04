/**
 * Dashboard Hub resource — DASH-ORG invent + DASH-S0 MVC structure.
 *
 * POST /internal/dashboard/realms | summary: body `org_id` required.
 * Never invent org from X-Org-Id / current_org_id.
 * Envelope stays flat until a future DASH-ENV slice.
 */

import type { Request } from 'express';
import { realm_levels } from '../auth/route_policy/visible.js';
import { Op } from 'sequelize';
import { BaseController } from './base_controller.js';
import { RunRepository } from '../repositories/run_repository.js';
import { InAppNotificationRepository } from '../repositories/in_app_notification_repository.js';
import { RealmMemberRepository } from '../repositories/realm_member_repository.js';
import { RealmRepository } from '../repositories/realm_repository.js';

const _run_repo_dc = new RunRepository();
const _ian_repo = new InAppNotificationRepository();
const _realm_member_repo_dc = new RealmMemberRepository();
const _realm_repo_dc = new RealmRepository();
import { DaemonService } from '../services/daemon.service.js';
import { RealmService } from '../services/realm.service.js';
import { RunService } from '../services/run.service.js';
import { ApiError } from '../lib/api_error.js';
import type { FlatApiOkResponse, FlatApiRequest } from '../types/api_response.js';
import {
    DashboardRealmsInput,
    DashboardSummaryInput,
} from '../schemas/dashboard_types.js';
import { get_logger } from '../lib/log.js';

function as_ms(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const n = Number(value);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

/** At most this many runs in the dashboard's table. */
const DASHBOARD_MAX_RUNS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_STATES = ['running', 'awaiting_input'];
const ENDED_STATES = ['completed', 'failed', 'crashed', 'cancelled'];

/** A run's status on the dashboard: running or waiting (live), else completed / failed (crashes too) / cancelled. */
export type DashboardRunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

/** The dashboard's status for a run state. */
export function dashboard_status(state: string): DashboardRunStatus {
    if (state === 'awaiting_input') return 'waiting';
    if (state === 'completed') return 'completed';
    if (state === 'failed' || state === 'crashed') return 'failed';
    if (state === 'cancelled') return 'cancelled';
    return 'running';
}

/** One row of the dashboard's table. The phase is where a live run is, or where a failed or cancelled one stopped. */
function to_dashboard_run(
    r: { run_id: string; run_name?: string | null; state: string; team_id?: string | null; team_label?: string | null; realm_id?: string | null; current_phase?: string | null; started_at?: unknown; completed_at?: unknown },
    realm_slug: Map<string, string>,
) {
    const status = dashboard_status(r.state);
    return {
        run_id: r.run_id,
        run_name: r.run_name ?? null,
        status,
        team_id: r.team_id ?? null,
        team_label: r.team_label ?? null,
        realm_id: r.realm_id ?? null,
        realm_slug: r.realm_id ? (realm_slug.get(String(r.realm_id)) ?? null) : null,
        phase: status === 'completed' ? null : (r.current_phase ?? null),
        started_at: as_ms(r.started_at),
        ended_at: status === 'running' || status === 'waiting' ? null : as_ms(r.completed_at),
    };
}

type DashboardFields = Record<string, unknown>;

const log = get_logger('ctrl.dashboard');

export class DashboardController extends BaseController {
    /**
     * Realm-centric dashboard: per-realm daemon/run/Hug/notification rollup,
     * sorted by most recent activity. Drives the new "fleet pulse" home view.
     * Body `org_id` required (DASH-ORG hard-cut).
     *
     * @param req - Body: {@link DashboardRealmsInput}
     * @param res - Flat `{ ok: true, realms, totals }`
     */
    async realms_summary(
        req: FlatApiRequest<DashboardRealmsInput, DashboardFields>,
        res: FlatApiOkResponse<DashboardFields>,
    ): Promise<void> {
        log.debug('realms_summary', { user_id: req.auth?.user?.id, org_id: (req.body as Record<string, unknown>)?.org_id });
        const user_id = req.auth?.user?.id;
        if (!user_id) {
            res.status(401).json({ ok: false, error: 'Unauthorized', code: 'unauthorized' } as never);
            return;
        }

        // Zod SoT — org_id required; never invent from X-Org-Id.
        const body = this.parse_body(DashboardRealmsInput, req);
        // Route policy: member of body.org_id.
        const org_id = body.org_id;
        const { realms: member_realms } = await RealmService.list_for_user(user_id, { org_id });
        if (member_realms.length === 0) {
            res.json({
                ok: true,
                realms: [],
                totals: { realms_active: 0, daemons_online: 0, runs_active: 0 },
            });
            return;
        }

        const realm_ids = member_realms.map((r) => r.id);
        const one_hour_ago = Date.now() - 60 * 60 * 1000;
        const user_daemon_ids = await RealmService.list_daemon_ids_for_user(user_id);

        const [daemon_members, all_daemons, active_runs, recent_notifs] = await Promise.all([
            _realm_member_repo_dc.find_all_q({
                where: { realm_id: { [Op.in]: realm_ids }, member_type: 'daemon' },
                attributes: ['realm_id', 'member_id'],
            }),
            DaemonService.list(user_id, { org_id }),
            user_daemon_ids.length > 0
                ? _run_repo_dc.find_all_q({
                    where: {
                        daemon_id: { [Op.in]: user_daemon_ids },
                        state: { [Op.in]: ['running', 'awaiting_input'] },
                    },
                    attributes: ['run_id', 'daemon_id', 'state', 'started_at'],
                })
                : Promise.resolve([]),
            _ian_repo.find_all_q({
                where: {
                    realm_id: { [Op.in]: realm_ids },
                    created_at: { [Op.gte]: one_hour_ago },
                },
                attributes: ['realm_id', 'created_at'],
            }),
        ]);

        const daemon_status_map = new Map<string, { status: string; last_heartbeat: number | null }>();
        for (const d of all_daemons.daemons) {
            daemon_status_map.set(d.id, { status: d.status, last_heartbeat: d.last_heartbeat });
        }

        const daemon_to_realm = new Map<string, string>();
        const realm_daemon_ids = new Map<string, string[]>();
        for (const m of daemon_members) {
            daemon_to_realm.set(m.member_id, m.realm_id);
            // Count only daemons that exist and aren't removed (no ghosts from churned pods).
            if (!daemon_status_map.has(m.member_id)) continue;
            const list = realm_daemon_ids.get(m.realm_id) ?? [];
            list.push(m.member_id);
            realm_daemon_ids.set(m.realm_id, list);
        }

        let total_online = 0;
        let total_active_runs = 0;

        // The caller's level per realm (view / operate / admin), so the app can grey out what they can't do.
        const is_site_admin = req.auth?.user?.role === 'admin';
        const levels = await realm_levels(user_id, { org_id });

        const realms = member_realms.map((realm) => {
            const d_ids = realm_daemon_ids.get(realm.id) ?? [];
            let online = 0;
            let stale = 0;
            let offline = 0;
            let latest_heartbeat = 0;

            for (const did of d_ids) {
                const info = daemon_status_map.get(did);
                if (!info) { offline++; continue; }
                if (info.status === 'online') online++;
                else if (info.status === 'stale') stale++;
                else offline++;
                if (info.last_heartbeat && info.last_heartbeat > latest_heartbeat) {
                    latest_heartbeat = info.last_heartbeat;
                }
            }
            total_online += online;

            const realm_active_runs = active_runs.filter((r) => {
                const r_realm = daemon_to_realm.get(r.daemon_id ?? '');
                return r_realm === realm.id;
            });
            const active_count = realm_active_runs.length;
            const awaiting_count = realm_active_runs.filter((r) => r.state === 'awaiting_input').length;
            total_active_runs += active_count;

            const latest_run_start = realm_active_runs.reduce(
                (max, r) => Math.max(max, as_ms(r.started_at) ?? 0), 0,
            );

            const notif_count = recent_notifs.filter((n) => n.realm_id === realm.id).length;
            const latest_notif = recent_notifs
                .filter((n) => n.realm_id === realm.id)
                .reduce((max, n) => Math.max(max, Number(n.created_at) || 0), 0);

            const last_activity_at = Math.max(latest_heartbeat, latest_run_start, latest_notif) || realm.created_at;

            return {
                id: realm.id,
                slug: realm.slug,
                org_slug: realm.org_slug ?? null,
                name: realm.name,
                level: is_site_admin ? 'admin' : levels.get(realm.id) ?? 'view',
                last_activity_at,
                daemons: { online, stale, offline, total: d_ids.length },
                runs: { active: active_count, awaiting_input: awaiting_count },
                recent_notifications: notif_count,
            };
        });

        realms.sort((a, b) => b.last_activity_at - a.last_activity_at);
        const realms_active = realms.filter((r) => r.daemons.online > 0).length;

        res.json({
            ok: true,
            realms,
            totals: {
                realms_active,
                daemons_online: total_online,
                runs_active: total_active_runs,
            },
        });
    }

    /**
     * The dashboard: what is running, and what ended in the last 24 hours, in one org — or one realm of it
     * (`realm_id`). Runs are those the caller may view (`runs.view` on their realm). A run is running
     * (or waiting for people) or finished; a finished run completed, failed (a crash counts) or was cancelled. Counted by when
     * runs ended, not when they started.
     *
     * @param req - Body: {@link DashboardSummaryInput}
     * @param res - Flat `{ ok: true, running, runs_24h, runs, runs_total }`
     */
    async summary(
        req: FlatApiRequest<DashboardSummaryInput, DashboardFields>,
        res: FlatApiOkResponse<DashboardFields>,
    ): Promise<void> {
        log.debug('summary', { user_id: req.auth?.user?.id, org_id: (req.body as Record<string, unknown>)?.org_id });
        const user_id = req.auth?.user?.id;
        if (!user_id) {
            res.status(401).json({ ok: false, error: 'Unauthorized', code: 'unauthorized' } as never);
            return;
        }

        // Zod SoT — org_id required; never invent from X-Org-Id. (PLAN-dashboard.md)
        const body = this.parse_body(DashboardSummaryInput, req);
        // Route policy: member of body.org_id. The realm narrows within the realms the caller may view in that org.
        const scope = { user_id, org_id: body.org_id, ...(body.realm_id ? { realm_id: body.realm_id } : {}) };
        const ended_since_ms = Date.now() - DAY_MS;

        const [live, ended, completed, failed, cancelled] = await Promise.all([
            RunService.list_recent(DASHBOARD_MAX_RUNS, undefined, { ...scope, state: LIVE_STATES, sort_by: 'started_at', sort_dir: 'desc' }),
            RunService.list_recent(DASHBOARD_MAX_RUNS, undefined, { ...scope, state: ENDED_STATES, ended_since_ms, sort_by: 'last_updated_at', sort_dir: 'desc' }),
            RunService.list_recent(1, undefined, { ...scope, state: ['completed'], ended_since_ms }),
            RunService.list_recent(1, undefined, { ...scope, state: ['failed', 'crashed'], ended_since_ms }),
            RunService.list_recent(1, undefined, { ...scope, state: ['cancelled'], ended_since_ms }),
        ]);

        const rows = [...live.runs, ...ended.runs].slice(0, DASHBOARD_MAX_RUNS);
        const realm_ids = [...new Set(rows.map((r) => r.realm_id).filter((id): id is string => Boolean(id)))];
        const realms = realm_ids.length
            ? await _realm_repo_dc.find_all_q({ where: { id: { [Op.in]: realm_ids } } as never, attributes: ['id', 'slug'], raw: true }) as unknown as Array<{ id: string; slug: string }>
            : [];
        const realm_slug = new Map(realms.map((r) => [String(r.id), r.slug]));

        res.json({
            ok: true,
            running: live.total,
            runs_24h: { total: completed.total + failed.total + cancelled.total, completed: completed.total, failed: failed.total, cancelled: cancelled.total },
            runs: rows.map((r) => to_dashboard_run(r, realm_slug)),
            runs_total: live.total + ended.total,
        });
    }
}
