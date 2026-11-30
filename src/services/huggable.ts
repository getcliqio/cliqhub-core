/**
 * Huggable channels (PLAN-gethugs-partner-notifications.md §R, approved 2026-11-30): as in getHugs, a Hug asks people,
 * so only internal channels can be asked. Derived from a channel's destinations — nothing to tick:
 *
 * - **External destinations** — email addresses, Slack channels, webhooks — make a channel not huggable;
 * - its other destinations are internal: people and other channels (a channel it names must be huggable too), and the
 *   CliqHub inbox. A person is internal: their own email, Slack DMs and webhooks are how *they* are reached.
 * - Built-in "All realm/org members" channels and personal channels are huggable.
 *
 * **Used for Hugs**: the installed teams (and sub-teams) of the org's realms whose phases' `hug.channels` name a
 * channel — a name a run fills in (`{{inputs.x}}`) can't count.
 */
import { QueryTypes } from 'sequelize';

import { get_sequelize } from '../db/sequelize.js';
import { phase_names, type Phase } from './hug_channel_check.js';
import { version_content } from './version_content.js';

/** Destination types outside CliqHub's people and channels. */
export const EXTERNAL_DESTINATION_TYPES: ReadonlySet<string> = new Set(['email', 'slack_channel', 'webhook', 'http', 'jira']);

export interface Huggable {
    ok: boolean;
    /** Why not, in words. */
    reason?: string;
}

export interface HugUse {
    realm: string;
    team: string;
    phase: string;
}

type Dest = { type: string; name?: unknown };
interface ChannelLike { id: string; name: string; realm_id: string | null; org_id?: string | null; user_id?: string | null; system_key?: string | null; destinations: Dest[] }

/** Whether a destination list has an external destination. */
export function has_external(destinations: ReadonlyArray<{ type: string }>): boolean {
    return destinations.some((d) => EXTERNAL_DESTINATION_TYPES.has(d.type));
}

/** Channels by name for a channel_ref, as delivery resolves them: the realm's, else the org's; and a person of that name. */
async function shared_named(name: string, realm_id: string | null, org_id: string): Promise<ChannelLike[]> {
    const rows = await get_sequelize().query<{ id: string; name: string; realm_id: string | null; org_id: string | null; system_key: string | null; destinations: Dest[] | null }>(
        `SELECT c.id, c.name, c.realm_id, c.org_id, c.system_key,
                COALESCE((SELECT json_agg(json_build_object('type', d.type, 'name', d.config->>'name')) FROM cliq.channel_destinations d WHERE d.channel_id = c.id), '[]') AS destinations
         FROM cliq.notification_channels c
         WHERE c.name = :name AND c.user_id IS NULL
           AND (${realm_id ? 'c.realm_id = :realm_id OR' : ''} (c.org_id = :org_id AND c.realm_id IS NULL))
         ORDER BY (c.realm_id IS NULL)`,
        { replacements: { name, realm_id, org_id }, type: QueryTypes.SELECT },
    );
    return rows.slice(0, 1).map((r) => ({ ...r, destinations: r.destinations ?? [] }));
}

/** Whether a channel is huggable (see the module comment). `org_id`: the channel's org. */
export async function huggable_of(channel: ChannelLike, org_id: string, visited = new Set<string>()): Promise<Huggable> {
    if (channel.user_id || channel.system_key) return { ok: true };
    if (has_external(channel.destinations)) return { ok: false, reason: 'Has external destinations (email, Slack channels or webhooks)' };
    visited.add(channel.id);
    for (const d of channel.destinations) {
        if (d.type !== 'channel_ref' || typeof d.name !== 'string') continue;
        for (const child of await shared_named(d.name, channel.realm_id, org_id)) {
            if (visited.has(child.id)) continue;
            const h = await huggable_of(child, org_id, visited);
            if (!h.ok) return { ok: false, reason: `Includes ${child.name}, which has external destinations` };
        }
    }
    return { ok: true };
}

/** The org's Hug channel names, by name: which installed teams' phases ask them, in which realms. */
export async function hug_uses(org_id: string): Promise<Map<string, HugUse[]>> {
    // The org's realms, then their teams and sub-teams through their one owner, RealmTeamListService.
    const realms = await get_sequelize().query<{ id: string; slug: string }>(
        'SELECT id, slug FROM cliq.realms WHERE org_id = :org_id AND deleted = false',
        { replacements: { org_id }, type: QueryTypes.SELECT },
    );
    const { RealmTeamListService } = await import('./realm_team_list.service.js');
    const teams = await RealmTeamListService.entries_for(realms.map((r) => r.id));
    const rows: Array<{ realm: string; team: string; version_id: string }> = [];
    for (const realm of realms) {
        for (const t of teams.get(realm.id) ?? []) {
            rows.push({ realm: realm.slug, team: `@${t.scope}/${t.slug}`, version_id: t.version_id });
            for (const sub of await RealmTeamListService.tree(realm.id, t.team_id)) {
                if (sub.version_id) rows.push({ realm: realm.slug, team: sub.ref, version_id: sub.version_id });
            }
        }
    }
    const uses = new Map<string, HugUse[]>();
    for (const row of rows) {
        const phases = ((await version_content(String(row.version_id)))?.team_yml as { phases?: unknown } | null)?.phases;
        for (const raw of Array.isArray(phases) ? phases : []) {
            const phase = raw as Phase;
            for (const name of phase_names(phase)) {
                const use = { realm: row.realm, team: row.team, phase: typeof phase.name === 'string' ? phase.name : '' };
                uses.set(name, [...(uses.get(name) ?? []), use]);
            }
        }
    }
    return uses;
}

/** A channel's Hug uses: by its name, in its realm (a realm channel) or any of the org's realms (an org channel). */
export function uses_of(channel: { name: string; realm_id: string | null; user_id?: string | null }, uses: Map<string, HugUse[]>, realm_slug: string | null): HugUse[] {
    if (channel.user_id) return [];
    const all = uses.get(channel.name) ?? [];
    return channel.realm_id ? all.filter((u) => u.realm === realm_slug) : all;
}

/** Channels with `huggable` and `used_for_hugs` (the channel read; PLAN §R). */
export async function with_hug_fields<C extends ChannelLike>(channels: C[]): Promise<Array<C & { huggable: Huggable; used_for_hugs: HugUse[] }>> {
    const org_of = new Map<string, string>();
    const realm_slug = new Map<string, string>();
    const realm_ids = [...new Set(channels.map((c) => c.realm_id).filter((x): x is string => Boolean(x)))];
    if (realm_ids.length) {
        const rows = await get_sequelize().query<{ id: string; slug: string; org_id: string }>('SELECT id, slug, org_id FROM cliq.realms WHERE id IN (:ids)', { replacements: { ids: realm_ids }, type: QueryTypes.SELECT });
        for (const r of rows) { org_of.set(r.id, String(r.org_id)); realm_slug.set(r.id, r.slug); }
    }
    const uses_by_org = new Map<string, Map<string, HugUse[]>>();
    const out: Array<C & { huggable: Huggable; used_for_hugs: HugUse[] }> = [];
    for (const c of channels) {
        const org_id = c.realm_id ? org_of.get(c.realm_id) : c.org_id ?? undefined;
        if (!org_id || c.user_id) { out.push({ ...c, huggable: { ok: true }, used_for_hugs: [] }); continue; }
        if (!uses_by_org.has(org_id)) uses_by_org.set(org_id, await hug_uses(org_id));
        out.push({ ...c, huggable: await huggable_of(c, org_id), used_for_hugs: uses_of(c, uses_by_org.get(org_id)!, c.realm_id ? realm_slug.get(c.realm_id) ?? null : null) });
    }
    return out;
}

/**
 * What an edit says about Hugs (PLAN §R): adding external destinations to a shared channel that had none makes it not
 * huggable — always said, naming the installed teams that ask it when any do. Empty otherwise.
 */
export async function hug_warnings_for_edit(before: ChannelLike, after: ChannelLike): Promise<string[]> {
    if (before.user_id || before.system_key || has_external(before.destinations) || !has_external(after.destinations)) return [];
    const [{ org_id = null, slug = null } = {}] = before.realm_id
        ? await get_sequelize().query<{ org_id: string; slug: string }>('SELECT org_id, slug FROM cliq.realms WHERE id = :id', { replacements: { id: before.realm_id }, type: QueryTypes.SELECT })
        : [{ org_id: before.org_id ?? null, slug: null }];
    const uses = org_id ? uses_of(after, await hug_uses(String(org_id)), slug) : [];
    const teams = [...new Set(uses.map((u) => u.team))];
    return [`External destinations make ${after.name} not huggable: Hugs can't ask it.${teams.length ? ` ${teams.join(', ')} ${teams.length === 1 ? 'asks' : 'ask'} it.` : ''}`];
}
