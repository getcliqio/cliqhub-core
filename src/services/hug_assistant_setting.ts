/**
 * The org's Hug Assistant setting (PLAN-cliq-hug-assistant.md, decisions 1–3): on or off, the model provider and model,
 * and the assistant's own API key — separate from the agents' keys.
 *
 * Its own org setting — the assistant isn't an agent: one row per org in `cliq.org_hug_assistant`, apart from the org
 * row so the key never rides along with an org. The key is write-only: reads say only whether one is set. The key goes
 * to the org's daemons as the top-level daemon setting `hug_assistant.api_key` (when it changes, and when a daemon
 * registers); provider and model go with each message. On/off also goes to getHugs (the org sync passes it as
 * `assistant_enabled`).
 */
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';

import { get_sequelize } from '../db/sequelize.js';
import { ApiError } from '../errors/api_error.js';
import { get_logger } from '../lib/log.js';
import { AuditRepository } from '../repositories/audit_repository.js';
import { gethugs_mark } from './gethugs_sync.js';

const log = get_logger('svc.hug_assistant');

/** The daemon setting carrying the key (top level, not an agent's). */
export const HUG_ASSISTANT_KEY_SETTING = 'hug_assistant.api_key';
export const HUG_ASSISTANT_PROVIDERS = ['anthropic', 'openai', 'gemini'] as const;
export type HugAssistantProvider = (typeof HUG_ASSISTANT_PROVIDERS)[number];
/** Claude's model when none is named (OpenAI and Gemini need one). */
export const DEFAULT_MODEL = 'claude-opus-5-5';

export interface HugAssistantSetting {
    enabled: boolean;
    provider: HugAssistantProvider;
    model: string;
    /** Whether an API key is set (never the key). */
    key_set: boolean;
}

export interface HugAssistantChange {
    enabled?: boolean;
    provider?: HugAssistantProvider;
    model?: string;
    /** A new key; null removes it. */
    api_key?: string | null;
}

/** The org's stored fields (absent when unset); `enabled` as 'true' / 'false'. */
async function values(org_id: string, transaction?: Transaction): Promise<Record<string, string>> {
    const [row] = await get_sequelize().query<{ enabled: boolean | null; provider: string | null; model: string | null; api_key: string | null }>(
        'SELECT enabled, provider, model, api_key FROM cliq.org_hug_assistant WHERE org_id = :org_id',
        { replacements: { org_id }, type: QueryTypes.SELECT, ...(transaction ? { transaction } : {}) },
    );
    const out: Record<string, string> = {};
    if (!row) return out;
    if (row.enabled !== null) out.enabled = row.enabled ? 'true' : 'false';
    for (const k of ['provider', 'model', 'api_key'] as const) if (row[k]?.trim()) out[k] = row[k]!;
    return out;
}

function to_setting(v: Record<string, string>): HugAssistantSetting {
    const provider = (HUG_ASSISTANT_PROVIDERS as readonly string[]).includes(v.provider ?? '') ? (v.provider as HugAssistantProvider) : 'anthropic';
    return { enabled: v.enabled === 'true', provider, model: v.model || (provider === 'anthropic' ? DEFAULT_MODEL : ''), key_set: Boolean(v.api_key) };
}

/** The org's setting (no key). */
export async function get_hug_assistant(org_id: string): Promise<HugAssistantSetting> {
    return to_setting(await values(org_id));
}

/** Whether a run's Hug in this org offers the assistant: on, with a key (and a model). */
export async function hug_assistant_offered(org_id: string): Promise<boolean> {
    const s = await get_hug_assistant(org_id);
    return s.enabled && s.key_set && Boolean(s.model);
}

/**
 * Changes the org's setting (route policy: org.settings). Audited (which fields — never the key); pushed to the org's
 * daemons; on/off marks the org for the getHugs sync.
 *
 * @throws 400 an unknown provider, an empty model, or OpenAI/Gemini without a model
 */
export async function update_hug_assistant(org_id: string, change: HugAssistantChange, actor_id: string): Promise<HugAssistantSetting> {
    const before = await values(org_id);
    const next = { ...before };
    if (change.enabled !== undefined) next.enabled = change.enabled ? 'true' : 'false';
    if (change.provider !== undefined) {
        if (!(HUG_ASSISTANT_PROVIDERS as readonly string[]).includes(change.provider)) throw new ApiError('invalid_request', `Unknown provider ${change.provider}`, 400);
        // Another provider's model and key don't carry over.
        if (change.provider !== (before.provider ?? 'anthropic')) {
            if (change.model === undefined) delete next.model;
            if (change.api_key === undefined) delete next.api_key;
        }
        next.provider = change.provider;
    }
    if (change.model !== undefined) {
        const model = change.model.trim();
        if (!model) throw new ApiError('invalid_request', 'Name the model', 400);
        next.model = model;
    }
    if (change.api_key === null) delete next.api_key;
    else if (change.api_key !== undefined) {
        const key = change.api_key.trim();
        if (!key) throw new ApiError('invalid_request', 'The API key is empty', 400);
        next.api_key = key;
    }
    const provider = (next.provider ?? 'anthropic') as HugAssistantProvider;
    if (provider !== 'anthropic' && !next.model) throw new ApiError('invalid_request', `Name the ${provider === 'openai' ? 'OpenAI' : 'Gemini'} model`, 400);

    const changed = [...new Set([...Object.keys(before), ...Object.keys(next)])].filter((k) => before[k] !== next[k]);
    if (!changed.length) return to_setting(next);

    await get_sequelize().transaction(async (transaction) => {
        await get_sequelize().query(
            `INSERT INTO cliq.org_hug_assistant (org_id, enabled, provider, model, api_key, updated_by, updated_at)
             VALUES (:org_id, :enabled, :provider, :model, :api_key, :actor_id, now())
             ON CONFLICT (org_id) DO UPDATE SET enabled = EXCLUDED.enabled, provider = EXCLUDED.provider, model = EXCLUDED.model,
                 api_key = EXCLUDED.api_key, updated_by = EXCLUDED.updated_by, updated_at = now()`,
            { replacements: { org_id, enabled: next.enabled === 'true', provider: next.provider ?? null, model: next.model ?? null, api_key: next.api_key ?? null, actor_id }, transaction },
        );
        // Which fields changed — never the key.
        const fields = changed.map((k) => (k === 'api_key' ? (next.api_key ? 'api_key_set' : 'api_key_removed') : k));
        await new AuditRepository().create(actor_id, 'org.hug_assistant_updated', 'org', org_id, { fields }, transaction);
    });
    log.info('hug_assistant_updated', { org_id, fields: changed.map((k) => (k === 'api_key' ? 'api_key' : k)) });

    // The org's daemons get the key for their next message (provider and model go with each one); a failed push never
    // fails the save — a daemon also gets it when it registers.
    if (changed.includes('api_key')) {
        try {
            const { DispatchService } = await import('./dispatch.service.js');
            await DispatchService.push_daemon_setting_to_org(org_id, HUG_ASSISTANT_KEY_SETTING, next.api_key ?? null);
        } catch (err) {
            log.warn('hug_assistant_push_failed', { org_id, error: err instanceof Error ? err.message : String(err) });
        }
    }
    if (changed.includes('enabled')) await gethugs_mark(org_id);
    return to_setting(next);
}

/** Sends one daemon its org's key (when it registers), so a daemon that was offline catches up. */
export async function push_hug_assistant_key_to_daemon(realm_id: string, daemon_id: string): Promise<void> {
    const [row] = await get_sequelize().query<{ api_key: string | null }>(
        'SELECT a.api_key FROM cliq.org_hug_assistant a JOIN cliq.realms r ON r.org_id = a.org_id WHERE r.id = :realm_id',
        { replacements: { realm_id }, type: QueryTypes.SELECT },
    );
    if (!row?.api_key) return;
    const { command_outbox_enqueue } = await import('./command_outbox.service.js');
    await command_outbox_enqueue(daemon_id, '/v1/settings/set', { workspace_dir: null, key: HUG_ASSISTANT_KEY_SETTING, value: row.api_key });
}

/**
 * The table (run by `migrate_hub_schema`; safe to run again). The setting was first kept as org agent settings of
 * `hug-assistant`: those rows move here and are removed.
 */
export async function migrate_hug_assistant_setting(sequelize: Sequelize): Promise<void> {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.org_hug_assistant (
            org_id UUID PRIMARY KEY REFERENCES cliq.orgs(id) ON DELETE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            provider TEXT,
            model TEXT,
            api_key TEXT,
            updated_by TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);
    await sequelize.query(`
        INSERT INTO cliq.org_hug_assistant (org_id, enabled, provider, model, api_key, updated_at)
        SELECT s.org_id::uuid,
               COALESCE(MAX(s.value) FILTER (WHERE s.setting_key = 'enabled'), 'false') = 'true',
               MAX(s.value) FILTER (WHERE s.setting_key = 'provider'),
               MAX(s.value) FILTER (WHERE s.setting_key = 'model'),
               MAX(s.value) FILTER (WHERE s.setting_key = 'api_key'),
               now()
        FROM cliq.org_agent_settings s
        JOIN cliq.orgs o ON o.id = s.org_id::uuid
        WHERE s.agent_name = 'hug-assistant'
        GROUP BY s.org_id
        ON CONFLICT (org_id) DO NOTHING
    `);
    await sequelize.query(`DELETE FROM cliq.org_agent_settings WHERE agent_name = 'hug-assistant'`);
}
