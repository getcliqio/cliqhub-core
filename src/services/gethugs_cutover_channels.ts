/**
 * The cut-over's channel clean-up (PLAN-gethugs-partner-notifications.md §5): CliqHub no longer mirrors its
 * notification channels into getHugs — it resolves its channel names into people when it asks — so the getHugs
 * channels the reconcile made (external reference `cliqhub` `channel:<id>`) are deleted, once, in every org CliqHub
 * provisioned. getHugs' own channels, and anything without a `channel:` reference of CliqHub's, are left alone.
 *
 * Dry run unless `apply`; each org's result is returned (and printed by the script) as the record.
 */
import { QueryTypes } from 'sequelize';

import { get_sequelize } from '../db/sequelize.js';
import type { GethugsPartner } from './gethugs.service.js';
import { EXTERNAL_SOURCE } from './gethugs_reconcile.js';

interface HChannel { id: string; workspace_id: string | null; name: string; scope: 'org' | 'workspace' | 'personal'; external: { source: string; id: string } | null }
interface HWorkspace { id: string }
type Page<T> = { items: T[]; next_cursor?: string | null };

export interface CutoverChannelsResult {
    org_id: string;
    gethugs_org_id: string;
    /** The mirrored channels found (deleted when applied). */
    channels: Array<{ id: string; name: string; workspace_id: string | null; ref: string }>;
    /** Those getHugs wouldn't delete, with why. */
    failed: Array<{ id: string; error: string }>;
}

/** Deletes (or, without `apply`, lists) the channels CliqHub mirrored into getHugs, in every org it provisioned. */
export async function delete_mirrored_channels(partner: GethugsPartner, opts: { apply: boolean; org_id?: string }): Promise<CutoverChannelsResult[]> {
    const orgs = await get_sequelize().query<{ org_id: string; gethugs_id: string }>(
        `SELECT org_id, gethugs_id FROM cliq.gethugs_links WHERE kind = 'org' ${opts.org_id ? 'AND org_id = :org_id' : ''} ORDER BY org_id`,
        { replacements: { org_id: opts.org_id ?? null }, type: QueryTypes.SELECT },
    );
    const all = async <T>(path: string, body: object): Promise<T[]> => {
        const out: T[] = [];
        let cursor: string | null | undefined;
        do {
            const page = await partner.site.call<Page<T>>(path, { ...body, limit: 100, ...(cursor ? { cursor } : {}) });
            out.push(...page.items);
            cursor = page.next_cursor;
        } while (cursor);
        return out;
    };
    const results: CutoverChannelsResult[] = [];
    for (const { org_id, gethugs_id: g_org } of orgs) {
        const found: HChannel[] = [...await all<HChannel>('channels/get', { org_id: g_org })];
        for (const ws of await all<HWorkspace>('workspaces/get', { org_id: g_org })) {
            found.push(...(await all<HChannel>('channels/get', { org_id: g_org, workspace_id: ws.id })).filter((c) => c.workspace_id === ws.id));
        }
        const seen = new Set<string>();
        const mirrored = found.filter((c) => {
            if (seen.has(c.id)) return false;
            seen.add(c.id);
            return c.scope !== 'personal' && c.external?.source === EXTERNAL_SOURCE && c.external.id.startsWith('channel:');
        });
        const result: CutoverChannelsResult = {
            org_id,
            gethugs_org_id: g_org,
            channels: mirrored.map((c) => ({ id: c.id, name: c.name, workspace_id: c.workspace_id, ref: c.external!.id })),
            failed: [],
        };
        if (opts.apply) {
            for (const c of mirrored) {
                try {
                    await partner.site.call('channels/delete', { org_id: g_org, ...(c.workspace_id ? { workspace_id: c.workspace_id } : {}), channel_id: c.id });
                } catch (err) {
                    result.failed.push({ id: c.id, error: err instanceof Error ? err.message : String(err) });
                }
            }
        }
        results.push(result);
    }
    return results;
}
