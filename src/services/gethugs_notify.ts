/**
 * CliqHub tells its people about Hugs (PLAN-gethugs-partner-notifications.md §2, Notifying): each getHugs event of a
 * Hug Core asked becomes a notice — asked, reminded, answered, closed, expired, cancelled — that the Hug sends to the
 * people it asked, each their own way (`NotificationFanOutService.tell_hug_people`). Separately, CliqHub raises a
 * `hug.*` event about it for rules (awareness): only what happened, never the Hug (PLAN-resources-not-events.md).
 * Removing those events changes nothing for the Hug's people.
 *
 * - **Once each**, whichever path brings the event (the feed, a Hug's catch-up, a page read again after a restart):
 *   `cliq.gethugs_notices` keeps a key per notice.
 * - `hug.asked` is raised when getHugs accepts the ask (CliqHub knows whom it asked); getHugs' `hug.opened` is not used.
 * - A reminder reaches only the people getHugs says haven't answered (`unanswered`).
 * - A Hug's in-app items are marked done for a person when they answer, and for everyone when it ends.
 *
 * Never throws: a notice that fails is logged; the Hug itself is unaffected.
 */
import { QueryTypes } from 'sequelize';

import { public_app_url } from '../config/env.js';
import { get_sequelize } from '../db/sequelize.js';
import { get_logger } from '../lib/log.js';
import { Hug, Run } from '../models/index.js';
import { EXTERNAL_SOURCE } from './gethugs_reconcile.js';
import { InAppNotificationService } from './in_app_notification.service.js';

const log = get_logger('svc.gethugs_notify');

type HugEventType = 'hug.asked' | 'hug.reminded' | 'hug.answered' | 'hug.closed' | 'hug.expired' | 'hug.cancelled';

/** getHugs' feed event names → CliqHub's (getHugs' own words). */
const FROM_FEED: Record<string, HugEventType> = {
    'hug.reminded': 'hug.reminded',
    'hug.responded': 'hug.answered',
    'hug.closed': 'hug.closed',
    'hug.expired': 'hug.expired',
    'hug.cancelled': 'hug.cancelled',
};
const ENDS: ReadonlySet<HugEventType> = new Set(['hug.closed', 'hug.expired', 'hug.cancelled']);

/** A person as getHugs' feed names them. */
export interface FeedPerson {
    user_id: string;
    name?: string | null;
    external?: { source: string; id: string } | null;
}

/** What a feed (or catch-up) event carries that matters here. */
export interface HugNoticeEvent {
    /** The feed's id for the event (absent from a Hug's own events). */
    id?: string;
    type: string;
    hug: { id: string };
    seq: number | null;
    response?: { responder: FeedPerson } | null;
    outcome?: string | null;
    reason?: string | null;
    unanswered?: FeedPerson[];
}

/** The page of a Hug in CliqHub (CliqHub's sign-in, the getHugs page embedded). */
export function cliq_hug_url(hug_id: string): string {
    return `${public_app_url()}/hugs/${encodeURIComponent(hug_id)}`;
}

/** True the first time `key` is seen. */
async function first_time(key: string): Promise<boolean> {
    const rows = await get_sequelize().query<{ key: string }>(
        'INSERT INTO cliq.gethugs_notices (key) VALUES (:key) ON CONFLICT (key) DO NOTHING RETURNING key',
        { replacements: { key }, type: QueryTypes.SELECT },
    );
    return rows.length > 0;
}

/** The cliq user a getHugs person mirrors (reference `cliqhub` `user:<id>`, else the sync's links); null if none. */
async function cliq_user(p: FeedPerson, org_id: string): Promise<string | null> {
    if (p.external?.source === EXTERNAL_SOURCE && p.external.id.startsWith('user:')) return p.external.id.slice(5);
    const [linked] = await get_sequelize().query<{ cliq_id: string }>(
        `SELECT cliq_id FROM cliq.gethugs_links WHERE org_id = :org_id AND kind = 'user' AND gethugs_id = :id LIMIT 1`,
        { replacements: { org_id, id: p.user_id }, type: QueryTypes.SELECT },
    );
    return linked?.cliq_id ?? null;
}

/** The line each event says (getHugs' words). */
function words(type: HugEventType, title: string, extra: { asked_by?: string; answered_by?: string; outcome?: string | null; reason?: string | null }): { title: string; message: string } {
    switch (type) {
        case 'hug.asked': return { title: `Hug asked: ${title}`, message: `${extra.asked_by ?? 'A run'} asks for your input.` };
        case 'hug.reminded': return { title: `Reminder: ${title}`, message: 'Your input is still needed.' };
        case 'hug.answered': return { title: `Hug answered: ${title}`, message: `${extra.answered_by ?? 'Someone'} answered.` };
        case 'hug.closed': return { title: `Hug closed: ${title}`, message: extra.outcome ? `Closed: ${extra.outcome}` : 'Closed.' };
        case 'hug.expired': return { title: `Hug expired: ${title}`, message: 'It expired before it was closed.' };
        case 'hug.cancelled': return { title: `Hug cancelled: ${title}`, message: extra.reason ? `Cancelled: ${extra.reason}` : 'Cancelled.' };
    }
}

type Extra = { asked_by?: string; answered_by?: string; outcome?: string | null; reason?: string | null; unanswered_user_ids?: string[] };

/** The words of an event about a Hug (for rules): what happened — never asking the reader, never the Hug. */
function event_words(type: HugEventType, title: string, extra: { asked_by?: string; answered_by?: string; outcome?: string | null; reason?: string | null }): { title: string; message: string } {
    if (type === 'hug.asked') return { title: `Hug asked: ${title}`, message: `${extra.asked_by ?? 'A run'} asked for input.` };
    if (type === 'hug.reminded') return { title: `Hug reminder sent: ${title}`, message: 'Still waiting for an answer.' };
    return words(type, title, extra);
}

/**
 * Tells CliqHub's people about a Hug of Core's (PLAN-resources-not-events.md step 3): first the Hug's own notice to the
 * people it asked — not an event, so nothing about events or rules can stop it — then, separately, the `hug.*` event for
 * rules, which carries only what happened (no Hug id, no link to it: only the people it asked can open it).
 */
async function raise(hug: Hug, type: HugEventType, extra: Extra = {}): Promise<void> {
    const run = await Run.findOne({ where: { run_id: hug.run_id }, attributes: ['team_label', 'run_name'], raw: true }) as { team_label: string | null; run_name: string | null } | null;
    // Who asks: the team and the run's name (its slug; the run's id only when it has none).
    const asked_by = extra.asked_by ?? `${run?.team_label ?? 'cliq'} · ${run?.run_name ?? `run ${hug.run_id.slice(0, 8)}`}`;
    const where = {
        realm_id: hug.realm_id,
        run_id: hug.run_id,
        phase: hug.phase,
        daemon_id: hug.daemon_id,
        team: run?.team_label ?? null,
    };
    const facts = {
        hug_title: hug.title,
        asked_by,
        ...(extra.answered_by ? { answered_by: extra.answered_by } : {}),
        ...(extra.outcome ? { outcome: extra.outcome } : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
    };

    // 1. The Hug's notice, to the people it asked (a reminder: those who haven't answered).
    const asked = (hug.audience as { people?: string[] } | null)?.people ?? [];
    const unanswered = new Set(extra.unanswered_user_ids ?? []);
    const people = type === 'hug.reminded' ? asked.filter((id) => unanswered.has(id)) : asked;
    const w = words(type, hug.title, { ...extra, asked_by });
    const { NotificationFanOutService } = await import('../notifications/fan_out.service.js');
    const { EVENT_TYPE_SEVERITY } = await import('../schemas/event_types.js');
    await NotificationFanOutService.tell_hug_people({
        id: null,
        type,
        occurred_at: new Date().toISOString(),
        org_id: hug.org_id,
        ...where,
        title: w.title,
        message: w.message,
        severity: EVENT_TYPE_SEVERITY[type],
        payload: {
            ...facts,
            hug_id: hug.id,
            url: cliq_hug_url(hug.id),
            url_label: type === 'hug.asked' || type === 'hug.reminded' ? 'Answer in CliqHub' : 'Open the Hug',
        },
        actor_id: null,
        created_at: Date.now(),
        notifications: 'deferred',
    }, people);

    // 2. The event about it, for rules and history. Nothing above depends on it.
    try {
        const e = event_words(type, hug.title, { ...extra, asked_by });
        const { EventSubmitService } = await import('./events_service.js');
        await EventSubmitService.submit({
            type,
            realm_id: hug.realm_id,
            run_id: hug.run_id,
            phase: hug.phase,
            daemon_id: hug.daemon_id,
            ...(run?.team_label ? { team: run.team_label } : {}),
            title: e.title,
            message: e.message,
            payload: facts as never,
        }, { system: true });
    } catch (err) {
        log.warn('hug_event_failed', { hug_id: hug.id, type, error: err instanceof Error ? err.message : String(err) });
    }
}

/** `hug.asked`, once, when getHugs accepted the ask. */
export async function gethugs_notify_asked(hug_id: string): Promise<void> {
    try {
        const hug = await Hug.findByPk(hug_id);
        if (!hug || !(await first_time(`${hug.gethugs_id}:hug.opened`))) return;
        await raise(hug, 'hug.asked');
    } catch (err) {
        log.error('gethugs_notify_failed', { hug_id, type: 'hug.asked', error: err instanceof Error ? err.message : String(err) });
    }
}

/** A getHugs event of a Hug of Core's, told to its people (see the module comment). Others are ignored. */
export async function gethugs_notify(event: HugNoticeEvent): Promise<void> {
    const type = FROM_FEED[event.type];
    if (!type) return;
    try {
        const hug = await Hug.findOne({ where: { gethugs_id: event.hug.id } });
        if (!hug) return;
        // One notice per event: its seq where it has one (the feed and a Hug's own events agree), else the feed's id;
        // one close per Hug.
        const which = type === 'hug.closed' ? 'once' : event.seq != null ? `seq:${event.seq}` : event.id;
        if (!which) return;
        if (!(await first_time(`${event.hug.id}:${event.type}:${which}`))) return;

        if (type === 'hug.answered') {
            const responder = event.response?.responder;
            const user_id = responder ? await cliq_user(responder, hug.org_id) : null;
            if (user_id) await InAppNotificationService.mark_hug_done(hug.id, user_id);
            await raise(hug, type, { answered_by: await display_name(user_id, responder?.name ?? null) });
            return;
        }
        if (type === 'hug.reminded') {
            const ids = (await Promise.all((event.unanswered ?? []).map((p) => cliq_user(p, hug.org_id)))).filter((x): x is string => Boolean(x));
            if (!ids.length) return;
            await raise(hug, type, { unanswered_user_ids: ids });
            return;
        }
        if (ENDS.has(type)) await InAppNotificationService.mark_hug_done(hug.id);
        await raise(hug, type, { outcome: event.outcome ?? null, reason: event.reason ?? null });
    } catch (err) {
        log.error('gethugs_notify_failed', { gethugs_id: event.hug.id, type: event.type, error: err instanceof Error ? err.message : String(err) });
    }
}

/** How CliqHub names a person (as Hug answers show them). */
async function display_name(user_id: string | null, fallback: string | null): Promise<string> {
    if (user_id) {
        const [u] = await get_sequelize().query<{ username: string | null; display_name: string | null }>(
            'SELECT username, display_name FROM cliq.users WHERE id = :id', { replacements: { id: user_id }, type: QueryTypes.SELECT },
        );
        if (u) return u.display_name?.trim() || u.username || fallback || 'Someone';
    }
    return fallback?.trim() || 'Someone';
}
