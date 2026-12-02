/**
 * The Hug Assistant through CliqHub (PLAN-cliq-hug-assistant.md, step 3). cliqd never talks to getHugs, so Core
 * carries the conversation both ways, over the channels Hugs already use — no new endpoints:
 *
 * - **Offering:** a run's Hug offers the assistant when the org's setting is on, with a key ({@link assistant_for_create}).
 * - **Messages in:** getHugs' feed brings `hug.assistant_message`; Core maps the person to a cliq user, checks they may
 *   view the run (`runs.view` on its realm), and queues the message for the run's daemon on the command outbox — as its
 *   own type, never a Hug event the run's agent reads. Someone who may not view the run gets Core's refusal instead.
 * - **Replies out:** the daemon sends `hug.assistant_reply` run events; {@link assistant_replies} takes them out of the
 *   batch before anything is stored and passes each piece to getHugs (`hugs/send_reply`). Core keeps no reply text —
 *   only which getHugs reply a daemon's reply became, so later pieces add to it.
 *
 * The provider and model travel with each message (never the key: the daemon has it from the org's settings).
 */
import { QueryTypes } from 'sequelize';

import { visible_realm_ids } from '../auth/route_policy/visible.js';
import { get_sequelize } from '../db/sequelize.js';
import { get_logger } from '../lib/log.js';
import { Hug } from '../models/index.js';
import { EXTERNAL_SOURCE } from './gethugs_reconcile.js';
import { gethugs_client_for } from './gethugs_hugs.js';
import { get_hug_assistant, hug_assistant_offered } from './hug_assistant_setting.js';

const log = get_logger('svc.gethugs_assistant');

/** What every run Hug offering the assistant says. */
export const ASSISTANT_LABEL = 'Ask cliq about this run';
/** The event a daemon's reply pieces come as. */
export const ASSISTANT_REPLY_EVENT = 'hug.assistant_reply';
/** How long a message waits for its daemon (the Hug may be long-lived; a reply after this is moot). */
const DELIVER_MS = 10 * 60_000;

/** `assistant` for a run's Hug on getHugs, or nothing when the org doesn't offer it. */
export async function assistant_for_create(org_id: string, run_id: string): Promise<{ label: string; scope: { run_id: string } } | null> {
    return (await hug_assistant_offered(org_id)) ? { label: ASSISTANT_LABEL, scope: { run_id } } : null;
}

/** A feed event carrying a person's message. */
export interface AssistantMessageEvent {
    type: string;
    hug: { id: string };
    assistant_message?: {
        thread_id: string;
        message_id: string;
        text: string;
        by: { user_id: string; name: string; external?: { source: string; id: string } | null };
    };
}

/** True the first time `key` is seen (shared with the Hug notices). */
async function first_time(key: string): Promise<boolean> {
    const rows = await get_sequelize().query<{ key: string }>(
        'INSERT INTO cliq.gethugs_notices (key) VALUES (:key) ON CONFLICT (key) DO NOTHING RETURNING key',
        { replacements: { key }, type: QueryTypes.SELECT },
    );
    return rows.length > 0;
}

/** The cliq user a getHugs person mirrors (their reference, else the sync's links); null if none. */
async function cliq_user(by: NonNullable<AssistantMessageEvent['assistant_message']>['by'], org_id: string): Promise<string | null> {
    if (by.external?.source === EXTERNAL_SOURCE && by.external.id.startsWith('user:')) return by.external.id.slice(5);
    const [linked] = await get_sequelize().query<{ cliq_id: string }>(
        `SELECT cliq_id FROM cliq.gethugs_links WHERE org_id = :org_id AND kind = 'user' AND gethugs_id = :id LIMIT 1`,
        { replacements: { org_id, id: by.user_id }, type: QueryTypes.SELECT },
    );
    return linked?.cliq_id ?? null;
}

/**
 * A person's message from the feed: to the run's daemon, or Core's refusal (see the module comment). Once per message;
 * never throws (logged).
 */
export async function gethugs_assistant_message(event: AssistantMessageEvent): Promise<void> {
    const m = event.assistant_message;
    if (event.type !== 'hug.assistant_message' || !m) return;
    try {
        const hug = await Hug.findOne({ where: { gethugs_id: event.hug.id } });
        if (!hug || !(await first_time(`${event.hug.id}:assistant:${m.message_id}`))) return;
        const user_id = await cliq_user(m.by, hug.org_id);
        const allowed = user_id ? (await visible_realm_ids(user_id, { org_id: hug.org_id, perm: 'runs.view' })).includes(hug.realm_id) : false;
        if (!allowed || !hug.daemon_id) {
            await refuse(hug, m.thread_id, allowed ? 'The daemon that ran this run isn’t available.' : 'You can’t ask about this run.');
            log.info('assistant_message_refused', { hug_id: hug.id, reason: allowed ? 'no_daemon' : 'cannot_view_run' });
            return;
        }
        const setting = await get_hug_assistant(hug.org_id);
        const { command_outbox_enqueue } = await import('./command_outbox.service.js');
        await command_outbox_enqueue(hug.daemon_id, '/v1/hugs/deliver', {
            hug_id: hug.id,
            run_id: hug.run_id,
            type: 'assistant_message',
            assistant: {
                thread_id: m.thread_id,
                message_id: m.message_id,
                text: m.text,
                by: { user_id, name: m.by.name },
                provider: setting.provider,
                model: setting.model,
            },
        }, { deliver_until: Date.now() + DELIVER_MS });
        log.info('assistant_message_queued', { hug_id: hug.id, daemon_id: hug.daemon_id });
    } catch (err) {
        log.error('assistant_message_failed', { gethugs_id: event.hug.id, error: err instanceof Error ? err.message : String(err) });
    }
}

/** Core's own short reply (someone who may not view the run, or no daemon). */
async function refuse(hug: Hug, thread_id: string, text: string): Promise<void> {
    const client = await gethugs_client_for(hug);
    if (!client) return;
    await client.call('hugs/send_reply', { workspace_id: hug.gethugs_workspace_id, org_id: client.org, hug_id: hug.gethugs_id, thread_id, text, end: 'done' });
}

/** One reply piece from a daemon (the event's payload). */
interface ReplyPiece {
    hug_id: string;
    thread_id: string;
    /** The daemon's id for the reply, the same for all its pieces. */
    key: string;
    text?: string;
    steps?: Array<{ tool: string; input_summary?: string; ok: boolean; result_bytes?: number }>;
    end?: 'done' | 'cut_off' | 'unavailable';
}

/**
 * Takes the reply pieces out of a daemon's event batch and passes them to getHugs, in order; returns the other events
 * (to be stored as usual). Only for Hugs of this run that this daemon asked; a piece that fails is logged and dropped.
 */
export async function assistant_replies<E extends { event_type: string; payload_json?: string | null }>(run_id: string, daemon_id: string | null, events: E[]): Promise<E[]> {
    if (!events.some((e) => e.event_type === ASSISTANT_REPLY_EVENT)) return events;
    const rest: E[] = [];
    for (const e of events) {
        if (e.event_type !== ASSISTANT_REPLY_EVENT) {
            rest.push(e);
            continue;
        }
        try {
            const p = JSON.parse(e.payload_json ?? '{}') as ReplyPiece;
            if (typeof p.hug_id !== 'string' || typeof p.thread_id !== 'string' || typeof p.key !== 'string') continue;
            const hug = await Hug.findOne({ where: { id: p.hug_id, run_id } });
            if (!hug || !daemon_id || hug.daemon_id !== daemon_id) {
                log.warn('assistant_reply_refused', { run_id, hug_id: p.hug_id });
                continue;
            }
            await send_piece(hug, p);
        } catch (err) {
            log.warn('assistant_reply_failed', { run_id, error: err instanceof Error ? err.message : String(err) });
        }
    }
    return rest;
}

async function send_piece(hug: Hug, p: ReplyPiece): Promise<void> {
    const client = await gethugs_client_for(hug);
    if (!client) return;
    const key = `${hug.id}:${p.key}`;
    const [known] = await get_sequelize().query<{ gethugs_reply_id: string }>(
        'SELECT gethugs_reply_id FROM cliq.gethugs_assistant_replies WHERE key = :key', { replacements: { key }, type: QueryTypes.SELECT },
    );
    const r = await client.call<{ reply_id: string }>('hugs/send_reply', {
        workspace_id: hug.gethugs_workspace_id,
        org_id: client.org,
        hug_id: hug.gethugs_id,
        thread_id: p.thread_id,
        ...(known ? { reply_id: known.gethugs_reply_id } : {}),
        ...(p.text ? { text: p.text } : {}),
        ...(p.steps?.length ? { steps: p.steps } : {}),
        ...(p.end ? { end: p.end } : {}),
    });
    if (!known) {
        await get_sequelize().query(
            'INSERT INTO cliq.gethugs_assistant_replies (key, gethugs_reply_id) VALUES (:key, :id) ON CONFLICT (key) DO NOTHING',
            { replacements: { key, id: r.reply_id } },
        );
    }
}

/** The table (run by `migrate_hub_schema` through `migrate_gethugs_sync`; safe to run again). */
export async function migrate_gethugs_assistant(sequelize: ReturnType<typeof get_sequelize>): Promise<void> {
    // Which getHugs reply each daemon reply became, so its later pieces add to it. No text.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.gethugs_assistant_replies (
            key TEXT PRIMARY KEY,
            gethugs_reply_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);
}
