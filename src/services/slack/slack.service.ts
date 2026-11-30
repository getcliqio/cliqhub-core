/**
 * An org's Slack, through CliqHub's Slack app (PLAN-cliqhub-slack-app.md step 2): the channels it can post in (for the
 * picker), and posting. Every call uses the org's bot token (sealed in `cliq.slack_installs`); a token Slack refuses marks
 * the connection failed (Org settings › Slack: Reconnect), audited once.
 *
 * - **Channels** are cached per org for {@link CHANNELS_TTL_MS}; Refresh from Slack reads them again (at most every
 *   {@link REFRESH_MIN_MS}), and keeps the names of the org's Slack channel destinations current.
 * - **Posts** to one Slack channel are spaced {@link slack_spacing_ms} apart (Slack allows about one a second each).
 * - **A Hug's messages are kept current** (step 4): each message posted for a Hug is kept; when the Hug is answered,
 *   closed, expires or is cancelled, its messages in that Slack target — reminders' included — are edited in place
 *   instead of posting again. A target with none left (deleted in Slack, or none kept) gets a new message, kept too.
 */
import { QueryTypes } from 'sequelize';

import { slack_app_config } from '../../config/env.js';
import { get_sequelize } from '../../db/sequelize.js';
import { get_logger } from '../../lib/log.js';
import { decrypt_token } from '../../lib/secure_token.js';
import { AuditRepository } from '../../repositories/audit_repository.js';
import { SlackApi, SlackError, type SlackChannel, type SlackPerson } from './slack_api.js';

const log = get_logger('svc.slack');

export const CHANNELS_TTL_MS = 5 * 60_000;
export const REFRESH_MIN_MS = 10_000;

let spacing_ms = 1_000;
/** How far apart posts to one Slack channel are (tests make it 0). */
export function set_slack_spacing_ms(ms: number): void {
    spacing_ms = ms;
}

/** The org has no working Slack connection (none, or Slack stopped accepting it). */
export class SlackNotConnected extends Error {
    constructor() {
        super('Slack is not connected');
    }
}

/** A Slack message: plain text (notifications, fallbacks) and blocks. */
export interface SlackMessage {
    text: string;
    blocks: unknown[];
}

/** A Hug's events that edit its Slack messages instead of posting (PLAN-cliqhub-slack-app.md step 4); reminders post. */
const HUG_EDITS: ReadonlySet<string> = new Set(['hug.answered', 'hug.closed', 'hug.expired', 'hug.cancelled']);

const channels_cache = new Map<string, { at: number; items: SlackChannel[] }>();
const people_cache = new Map<string, { at: number; items: SlackPerson[] }>();
const last_post = new Map<string, number>();
const audit = new AuditRepository();

/** Forgets cached channels (an org disconnected, or tests). */
export function forget_slack_channels(org_id?: string): void {
    if (org_id) { channels_cache.delete(org_id); people_cache.delete(org_id); }
    else { channels_cache.clear(); people_cache.clear(); }
}

export class SlackService {
    /** Runs `fn` with the org's token; a refused token marks the connection failed and throws {@link SlackNotConnected}. */
    static async with_token<T>(org_id: string, fn: (api: SlackApi, token: string) => Promise<T>): Promise<T> {
        const cfg = slack_app_config();
        if (!cfg) throw new SlackNotConnected();
        const [row] = await get_sequelize().query<{ token_enc: string; failed_at: Date | null }>(
            'SELECT token_enc, failed_at FROM cliq.slack_installs WHERE org_id = :org_id', { replacements: { org_id }, type: QueryTypes.SELECT },
        );
        if (!row || row.failed_at) throw new SlackNotConnected();
        try {
            return await fn(new SlackApi(cfg.url), decrypt_token(row.token_enc));
        } catch (err) {
            if (err instanceof SlackError && err.token_refused) {
                await SlackService.mark_refused(org_id, err.error);
                throw new SlackNotConnected();
            }
            throw err;
        }
    }

    /** Slack stopped accepting the org's token: the connection shows as failed (Reconnect); audited once. */
    static async mark_refused(org_id: string, slack_error: string): Promise<void> {
        const [row] = await get_sequelize().query<{ installed_by: string | null }>(
            'UPDATE cliq.slack_installs SET failed_at = now() WHERE org_id = :org_id AND failed_at IS NULL RETURNING installed_by',
            { replacements: { org_id }, type: QueryTypes.SELECT },
        );
        if (!row) return;
        forget_slack_channels(org_id);
        log.warn('slack_token_refused', { org_id, slack_error });
        // Recorded against who connected it (the audit trail needs a person), by the system.
        if (row.installed_by) await audit.create(row.installed_by, 'slack.token_refused', 'org', org_id, { by: 'system', slack_error });
    }

    /** The channels the app can post in, by name; cached, or read again (`fresh`, at most every 10 s). */
    static async channels(org_id: string, fresh = false): Promise<SlackChannel[]> {
        const hit = channels_cache.get(org_id);
        const age = hit ? Date.now() - hit.at : Infinity;
        if (hit && (age < (fresh ? REFRESH_MIN_MS : CHANNELS_TTL_MS))) return hit.items;
        const items = await SlackService.with_token(org_id, async (api, token) => {
            const all: SlackChannel[] = [];
            let cursor: string | undefined;
            do {
                const page = await api.conversations_list(token, cursor);
                all.push(...page.items);
                cursor = page.next ?? undefined;
            } while (cursor);
            return all.sort((a, b) => a.name.localeCompare(b.name));
        });
        channels_cache.set(org_id, { at: Date.now(), items });
        await SlackService.rename_destinations(org_id, items);
        return items;
    }

    /** Keeps the org's Slack channel destinations named as Slack names them now (a channel renamed in Slack). */
    private static async rename_destinations(org_id: string, items: SlackChannel[]): Promise<void> {
        const names = new Map(items.map((c) => [c.id, c.name]));
        const rows = await get_sequelize().query<{ id: string; config: { channel_id?: string; name?: string } }>(
            `SELECT d.id, d.config FROM cliq.channel_destinations d
             JOIN cliq.notification_channels c ON c.id = d.channel_id
             WHERE d.type = 'slack_channel'
               AND (c.org_id = :org_id OR c.realm_id IN (SELECT id FROM cliq.realms WHERE org_id = :org_id))`,
            { replacements: { org_id }, type: QueryTypes.SELECT },
        );
        for (const r of rows) {
            const now = r.config?.channel_id ? names.get(r.config.channel_id) : undefined;
            if (now && now !== r.config.name) {
                await get_sequelize().query('UPDATE cliq.channel_destinations SET config = :config WHERE id = :id', { replacements: { id: r.id, config: JSON.stringify({ ...r.config, name: now }) } });
            }
        }
    }

    /** The workspace's people (no guests, bots or deactivated people), by name; cached like channels (`fresh`: read again). */
    static async people(org_id: string, fresh = false): Promise<SlackPerson[]> {
        const hit = people_cache.get(org_id);
        const age = hit ? Date.now() - hit.at : Infinity;
        if (hit && (age < (fresh ? REFRESH_MIN_MS : CHANNELS_TTL_MS))) return hit.items;
        const items = await SlackService.with_token(org_id, async (api, token) => {
            const all: SlackPerson[] = [];
            let cursor: string | undefined;
            do {
                const page = await api.users_list(token, cursor);
                all.push(...page.items);
                cursor = page.next ?? undefined;
            } while (cursor);
            return all.sort((a, b) => a.name.localeCompare(b.name));
        });
        people_cache.set(org_id, { at: Date.now(), items });
        return items;
    }

    /** The person with this email in the org's Slack (no guests), or null. */
    static async person_by_email(org_id: string, email: string): Promise<SlackPerson | null> {
        return SlackService.with_token(org_id, (api, token) => api.users_lookup_by_email(token, email));
    }

    /** One person of the org's Slack, or null (unknown, deactivated, a guest or a bot). */
    static async person(org_id: string, user_id: string): Promise<SlackPerson | null> {
        return SlackService.with_token(org_id, (api, token) => api.users_info(token, user_id));
    }

    /** The connected workspace's id, or null. */
    static async team_id(org_id: string): Promise<string | null> {
        const [row] = await get_sequelize().query<{ team_id: string }>('SELECT team_id FROM cliq.slack_installs WHERE org_id = :org_id AND failed_at IS NULL', { replacements: { org_id }, type: QueryTypes.SELECT });
        return row?.team_id ?? null;
    }

    /** Sends a person a message in their DM with the app (under Apps in Slack). Spaced per DM. */
    static async post_dm(org_id: string, user_id: string, message: SlackMessage): Promise<{ channel: string; ts: string }> {
        return SlackService.with_token(org_id, async (api, token) => {
            const channel = await api.conversations_open(token, user_id);
            await wait_turn(`${org_id}|${channel}`);
            return api.chat_post_message(token, channel, message);
        });
    }

    /**
     * Sends one event to a Slack target — a Slack channel, or a person's DM — keeping a Hug's messages current (see the
     * module comment): `hug_id` with an editing event edits that Hug's kept messages there; otherwise it posts, and a
     * Hug's post is kept. Returns whether it edited.
     */
    static async send(org_id: string, target: { channel_id: string } | { user_id: string }, message: SlackMessage, hug?: { hug_id: string; event: string }): Promise<{ edited: boolean }> {
        const key = 'channel_id' in target ? target.channel_id : `dm:${target.user_id}`;
        if (hug && HUG_EDITS.has(hug.event)) {
            const kept = await get_sequelize().query<{ id: string; channel: string; ts: string }>(
                'SELECT id, channel, ts FROM cliq.slack_posts WHERE org_id = :org_id AND hug_id = :hug_id AND target = :key ORDER BY id',
                { replacements: { org_id, hug_id: hug.hug_id, key }, type: QueryTypes.SELECT },
            );
            let edited = 0;
            if (kept.length) {
                await SlackService.with_token(org_id, async (api, token) => {
                    for (const k of kept) {
                        await wait_turn(`${org_id}|${k.channel}`);
                        if (await api.chat_update(token, k.channel, k.ts, message)) edited += 1;
                        else await get_sequelize().query('DELETE FROM cliq.slack_posts WHERE id = :id', { replacements: { id: k.id } });
                    }
                });
            }
            if (edited) return { edited: true };
        }
        const posted = 'channel_id' in target ? await SlackService.post(org_id, target.channel_id, message) : await SlackService.post_dm(org_id, target.user_id, message);
        if (hug) {
            await get_sequelize().query(
                'INSERT INTO cliq.slack_posts (org_id, hug_id, target, channel, ts) VALUES (:org_id, :hug_id, :key, :channel, :ts)',
                { replacements: { org_id, hug_id: hug.hug_id, key, channel: posted.channel, ts: posted.ts } },
            );
            await get_sequelize().query("DELETE FROM cliq.slack_posts WHERE created_at < now() - interval '30 days'");
        }
        return { edited: false };
    }

    /** Posts a message in a Slack channel; returns its id (`ts`). Spaced per channel. */
    static async post(org_id: string, channel_id: string, message: SlackMessage): Promise<{ channel: string; ts: string }> {
        return SlackService.with_token(org_id, async (api, token) => {
            await wait_turn(`${org_id}|${channel_id}`);
            return api.chat_post_message(token, channel_id, message);
        });
    }
}

/** Waits until this Slack channel's last post is {@link spacing_ms} old. */
async function wait_turn(key: string): Promise<void> {
    const due = (last_post.get(key) ?? 0) + spacing_ms;
    const now = Date.now();
    last_post.set(key, Math.max(now, due));
    if (due > now) await new Promise((r) => setTimeout(r, due - now));
}
