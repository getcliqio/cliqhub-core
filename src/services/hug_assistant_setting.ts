/**
 * The org's Hug Assistant setting (PLAN-cliq-hug-assistant.md, decisions 1–3): on or off, the model provider and model,
 * and the assistant's own API key — separate from the agents' keys.
 *
 * Kept in the org agent-settings store under its own name (`hug-assistant`), so it's stored, hidden and delivered to the
 * daemons the way agent keys are (a change is pushed to every realm's daemons). The key is write-only: reads say only
 * whether one is set. On/off also goes to getHugs (the org sync passes it as `assistant_enabled`).
 */
import type { Transaction } from 'sequelize';

import { get_sequelize } from '../db/sequelize.js';
import { ApiError } from '../errors/api_error.js';
import { get_logger } from '../lib/log.js';
import { OrgAgentSetting } from '../models/index.js';
import { AuditRepository } from '../repositories/audit_repository.js';
import { gethugs_mark } from './gethugs_sync.js';

const log = get_logger('svc.hug_assistant');

/** The settings' name in the org agent-settings store (and on the daemons). */
export const HUG_ASSISTANT = 'hug-assistant';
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

async function values(org_id: string, transaction?: Transaction): Promise<Record<string, string>> {
    const rows = (await OrgAgentSetting.findAll({ where: { org_id, agent_name: HUG_ASSISTANT }, raw: true, ...(transaction ? { transaction } : {}) })) as unknown as Array<{ setting_key: string; value: string }>;
    return Object.fromEntries(rows.filter((r) => r.value?.trim()).map((r) => [r.setting_key, r.value]));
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
        for (const key of changed) {
            if (next[key] === undefined) await OrgAgentSetting.destroy({ where: { org_id, agent_name: HUG_ASSISTANT, setting_key: key }, transaction });
            else await OrgAgentSetting.upsert({ org_id, agent_name: HUG_ASSISTANT, setting_key: key, value: next[key], updated_by: actor_id, updated_at: new Date() } as never, { transaction });
        }
        // Which fields changed — never the key.
        const fields = changed.map((k) => (k === 'api_key' ? (next.api_key ? 'api_key_set' : 'api_key_removed') : k));
        await new AuditRepository().create(actor_id, 'org.hug_assistant_updated', 'org', org_id, { fields }, transaction);
    });
    log.info('hug_assistant_updated', { org_id, fields: changed.map((k) => (k === 'api_key' ? 'api_key' : k)) });

    // The daemons get it for their next message; a failed push never fails the save.
    try {
        const { RealmTeamListService } = await import('./realm_team_list.service.js');
        await RealmTeamListService.push_settings_change({ org_id, agent_name: HUG_ASSISTANT, keys: changed });
    } catch (err) {
        log.warn('hug_assistant_push_failed', { org_id, error: err instanceof Error ? err.message : String(err) });
    }
    if (changed.includes('enabled')) await gethugs_mark(org_id);
    return to_setting(next);
}
