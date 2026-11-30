/**
 * CliqHub's Slack app, installing (PLAN-cliqhub-slack-app.md step 1): an org connects one Slack workspace — Org settings ›
 * Slack › Add to Slack (org admins). CliqHub keeps the app's bot token for it, sealed under `TOKEN_ENCRYPTION_KEY`, and
 * never returns or logs it.
 *
 * The handshake: `slack/start_install` gives the signed-in page Slack's authorize URL, with a state bound to this person
 * and org; Slack sends the browser back to the BFF's `GET /slack/callback`, which redirects to the signed-in page
 * `/slack/connect`; the page calls `slack/complete_install` with Slack's answer. The state is used once, within
 * {@link SLACK_STATE_TTL_MS}.
 *
 * If the customer's Slack needs an admin to approve new apps, Slack keeps the person on its own page until then: they
 * press Add to Slack again once it's approved (the page says so).
 */
import { createHash, randomBytes } from 'node:crypto';
import { QueryTypes, type Sequelize } from 'sequelize';

import { public_app_url, slack_app_config } from '../../config/env.js';
import { get_sequelize } from '../../db/sequelize.js';
import { ApiError } from '../../lib/api_error.js';
import { get_logger } from '../../lib/log.js';
import { decrypt_token, encrypt_token } from '../../lib/secure_token.js';
import type { AuditRepository } from '../../repositories/audit_repository.js';
import { SlackApi, SlackError } from './slack_api.js';

const log = get_logger('svc.slack_install');

/** A handshake (Slack's install screen and back) must finish within this. */
export const SLACK_STATE_TTL_MS = 15 * 60_000;

/** An org's Slack connection, as people see it (never the token). */
export interface SlackInstallData {
    /** Whether this CliqHub has a Slack app; false: no Slack. */
    available: boolean;
    /** `failed`: Slack stopped accepting the token (the app was removed on Slack's side) — reconnect. */
    status: 'not_connected' | 'connected' | 'failed';
    team: { id: string; name: string; domain: string | null } | null;
    installed_by: { id: string; name: string } | null;
    installed_at: number | null;
    failed_at: number | null;
}

/** The tables (run by `migrate_hub_schema`; safe to run again). */
export async function migrate_slack(sequelize: Sequelize): Promise<void> {
    if (sequelize.getDialect() !== 'postgres') return;
    // One Slack workspace per org: the app's bot token (sealed), who connected it and when; failed_at when Slack stopped
    // accepting the token.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.slack_installs (
            org_id UUID PRIMARY KEY REFERENCES cliq.orgs(id) ON DELETE CASCADE,
            team_id TEXT NOT NULL,
            team_name TEXT NOT NULL,
            team_domain TEXT,
            bot_user_id TEXT NOT NULL,
            scopes TEXT NOT NULL,
            token_enc TEXT NOT NULL,
            installed_by UUID,
            installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            failed_at TIMESTAMPTZ
        )
    `);
    // Slack incoming webhooks are gone (PLAN-cliqhub-slack-app.md, decided 2026-11-29): Slack goes through the app. Each
    // `slack` webhook destination is recorded in its org's audit trail — its channel and id, never the URL (a
    // credential) — then deleted. Recorded against the org's owner (the audit trail needs a person), by the system. Once:
    // afterwards none are left, and new ones are refused.
    await sequelize.query(`
        INSERT INTO cliq.audit_log (id, admin_id, action, target_type, target_id, details, created_at)
        SELECT gen_random_uuid(), o.owner_id, 'channel.destination_removed', 'org', o.id::text,
               json_build_object('by', 'system', 'channel_id', c.id, 'channel', c.name, 'destination_id', d.id, 'type', 'slack',
                                 'reason', 'Slack incoming webhooks are gone: connect Slack in Org settings › Slack and add the Slack channel to this channel')::text,
               now()
        FROM cliq.channel_destinations d
        JOIN cliq.notification_channels c ON c.id = d.channel_id
        LEFT JOIN cliq.realms r ON r.id = c.realm_id
        JOIN cliq.orgs o ON o.id = COALESCE(c.org_id, r.org_id)
        WHERE d.type = 'slack' AND o.owner_id IS NOT NULL
    `);
    await sequelize.query(`DELETE FROM cliq.channel_destinations WHERE type = 'slack'`);
    // A Hug's Slack messages (step 4): each one posted for its events, per Slack target (a Slack channel id, or
    // `dm:<user id>`), so they're edited in place as the Hug ends. Kept 30 days.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.slack_posts (
            id BIGSERIAL PRIMARY KEY,
            org_id UUID NOT NULL REFERENCES cliq.orgs(id) ON DELETE CASCADE,
            hug_id TEXT NOT NULL,
            target TEXT NOT NULL,
            channel TEXT NOT NULL,
            ts TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);
    await sequelize.query('CREATE INDEX IF NOT EXISTS slack_posts_hug_idx ON cliq.slack_posts (org_id, hug_id, target)');
    // Install handshakes: the state's hash, bound to the person and org that started it; used once.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.slack_install_states (
            state_hash TEXT PRIMARY KEY,
            org_id UUID NOT NULL REFERENCES cliq.orgs(id) ON DELETE CASCADE,
            user_id UUID NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ
        )
    `);
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const api = (url: string) => new SlackApi(url);
const redirect_uri = () => `${public_app_url()}/slack/callback`;

/** The app's credentials, or 409 `slack_not_configured`. */
function app(): { client_id: string; client_secret: string; url: string } {
    const cfg = slack_app_config();
    if (!cfg) throw ApiError.conflict('This CliqHub has no Slack app set up', 'slack_not_configured');
    return cfg;
}

/** Loaded on first use, not at import: the schema migrations import this module (`migrate_slack`), and that touches no model. */
let audit_repo: AuditRepository | null = null;
const audit = async () => (audit_repo ??= new (await import('../../repositories/audit_repository.js')).AuditRepository());

export class SlackInstallService {
    /** The org's Slack connection. */
    static async get(org_id: string): Promise<SlackInstallData> {
        const available = slack_app_config() !== null;
        const [row] = await get_sequelize().query<{ team_id: string; team_name: string; team_domain: string | null; installed_by: string | null; installed_at: Date; failed_at: Date | null; installer: string | null }>(
            `SELECT s.team_id, s.team_name, s.team_domain, s.installed_by, s.installed_at, s.failed_at,
                    COALESCE(NULLIF(trim(u.display_name), ''), u.username) AS installer
             FROM cliq.slack_installs s LEFT JOIN cliq.users u ON u.id = s.installed_by
             WHERE s.org_id = :org_id`,
            { replacements: { org_id }, type: QueryTypes.SELECT },
        );
        if (!row) return { available, status: 'not_connected', team: null, installed_by: null, installed_at: null, failed_at: null };
        return {
            available,
            status: row.failed_at ? 'failed' : 'connected',
            team: { id: row.team_id, name: row.team_name, domain: row.team_domain },
            installed_by: row.installed_by ? { id: row.installed_by, name: row.installer ?? row.installed_by } : null,
            installed_at: new Date(row.installed_at).getTime(),
            failed_at: row.failed_at ? new Date(row.failed_at).getTime() : null,
        };
    }

    /** Starts connecting: Slack's authorize URL, with a state bound to this person and org. */
    static async start(org_id: string, user_id: string): Promise<{ authorize_url: string }> {
        const slack = app();
        // The org rides in the state, so the page Slack returns to knows which org to finish (the state is still
        // checked against this person and org; the random part is what makes it unguessable).
        const state = `${org_id}.${randomBytes(24).toString('base64url')}`;
        await get_sequelize().query(
            `INSERT INTO cliq.slack_install_states (state_hash, org_id, user_id, expires_at) VALUES (:state_hash, :org_id, :user_id, :expires_at)`,
            { replacements: { state_hash: hash(state), org_id, user_id, expires_at: new Date(Date.now() + SLACK_STATE_TTL_MS) } },
        );
        // Old handshakes go (finished, or abandoned on Slack's page).
        await get_sequelize().query('DELETE FROM cliq.slack_install_states WHERE expires_at < now() - interval \'1 day\'');
        return { authorize_url: api(slack.url).authorize_url({ client_id: slack.client_id, redirect_uri: redirect_uri(), state }) };
    }

    /**
     * Finishes connecting with Slack's answer: the state must be this person's, for this org, unused and in time. No
     * `code` (they declined in Slack): nothing is connected. Connecting again (or to another workspace) replaces the
     * token.
     *
     * @throws 404 `state_gone` — expired, used, or started by someone else
     */
    static async complete(org_id: string, user_id: string, state: string, code?: string): Promise<{ status: 'connected' | 'failed'; error: string | null; install: SlackInstallData }> {
        const slack = app();
        const [used] = await get_sequelize().query<{ org_id: string }>(
            `UPDATE cliq.slack_install_states SET used_at = now()
             WHERE state_hash = :state_hash AND org_id = :org_id AND user_id = :user_id AND used_at IS NULL AND expires_at > now()
             RETURNING org_id`,
            { replacements: { state_hash: hash(state), org_id, user_id }, type: QueryTypes.SELECT },
        );
        if (!used) throw ApiError.not_found('This Slack connection expired or was started elsewhere — connect again', 'state_gone');
        const failed = async (error: string) => ({ status: 'failed' as const, error, install: await SlackInstallService.get(org_id) });
        if (!code) return failed('declined');

        let access: Awaited<ReturnType<SlackApi['oauth_access']>>;
        let domain: string | null = null;
        try {
            access = await api(slack.url).oauth_access({ client_id: slack.client_id, client_secret: slack.client_secret, code, redirect_uri: redirect_uri() });
            const who = await api(slack.url).auth_test(access.access_token);
            domain = who.url ? new URL(who.url).hostname : null;
        } catch (err) {
            const why = err instanceof SlackError ? err.error : 'unreachable';
            log.warn('slack_install_failed', { org_id, slack_error: why });
            return failed(why);
        }
        await get_sequelize().transaction(async (t) => {
            await get_sequelize().query(
                `INSERT INTO cliq.slack_installs (org_id, team_id, team_name, team_domain, bot_user_id, scopes, token_enc, installed_by, installed_at, failed_at)
                 VALUES (:org_id, :team_id, :team_name, :team_domain, :bot_user_id, :scopes, :token_enc, :user_id, now(), NULL)
                 ON CONFLICT (org_id) DO UPDATE SET team_id = EXCLUDED.team_id, team_name = EXCLUDED.team_name, team_domain = EXCLUDED.team_domain,
                     bot_user_id = EXCLUDED.bot_user_id, scopes = EXCLUDED.scopes, token_enc = EXCLUDED.token_enc,
                     installed_by = EXCLUDED.installed_by, installed_at = now(), failed_at = NULL`,
                {
                    replacements: {
                        org_id, team_id: access.team.id, team_name: access.team.name, team_domain: domain, bot_user_id: access.bot_user_id,
                        scopes: access.scope, token_enc: encrypt_token(access.access_token), user_id,
                    },
                    transaction: t,
                },
            );
            await (await audit()).create(user_id, 'slack.connected', 'org', org_id, { team_id: access.team.id, team_name: access.team.name }, t);
        });
        log.info('slack_connected', { org_id, team_id: access.team.id });
        return { status: 'connected', error: null, install: await SlackInstallService.get(org_id) };
    }

    /**
     * Disconnects: the token is deleted at once, then revoked at Slack (best effort) — unless another org is still
     * connected to the same Slack workspace. Slack gives the app one bot token per workspace, so orgs sharing a
     * workspace hold the same token and revoking it would disconnect them too.
     */
    static async remove(org_id: string, user_id: string): Promise<SlackInstallData> {
        let token_enc: string | null = null;
        let shared = false;
        await get_sequelize().transaction(async (t) => {
            const [row] = await get_sequelize().query<{ team_id: string; team_name: string; token_enc: string }>(
                'DELETE FROM cliq.slack_installs WHERE org_id = :org_id RETURNING team_id, team_name, token_enc',
                { replacements: { org_id }, type: QueryTypes.SELECT, transaction: t },
            );
            if (!row) return;
            token_enc = row.token_enc;
            const others = await get_sequelize().query(
                'SELECT 1 FROM cliq.slack_installs WHERE team_id = :team_id LIMIT 1',
                { replacements: { team_id: row.team_id }, type: QueryTypes.SELECT, transaction: t },
            );
            shared = others.length > 0;
            await (await audit()).create(user_id, 'slack.disconnected', 'org', org_id, { team_id: row.team_id, team_name: row.team_name }, t);
        });
        const slack = slack_app_config();
        if (token_enc && slack && !shared) {
            try {
                await api(slack.url).auth_revoke(decrypt_token(token_enc));
            } catch (err) {
                log.warn('slack_revoke_failed', { org_id, slack_error: err instanceof SlackError ? err.error : 'unreachable' });
            }
        }
        if (token_enc) log.info('slack_disconnected', { org_id, revoked: !shared });
        const { forget_slack_channels } = await import('./slack.service.js');
        forget_slack_channels(org_id);
        return SlackInstallService.get(org_id);
    }

}
