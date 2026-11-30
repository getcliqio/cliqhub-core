/**
 * Hug channel names checked at install (PLAN-gethugs-partner-notifications.md decision 6): when a team is installed in
 * a realm, the channel names its phases' Hugs ask (`hug: { channels }`, and a gate's `review.reviewers[].channels`) —
 * its sub-teams' too — are resolved there as an ask would resolve them (`resolve_hug_audience`). Names that match
 * nothing ("devops doesn't exist in this realm"), and people a name leads to who aren't members of the realm, are
 * warnings: the install goes ahead, and a run that reaches the phase would still refuse or leave them out.
 *
 * Names a run fills in (`${{ … }}`) can't be checked before the run and are skipped.
 */
import { get_logger } from '../lib/log.js';
import { resolve_hug_audience } from './gethugs_audience.js';
import { version_content } from './version_content.js';

const log = get_logger('svc.hug_channel_check');

export interface HugChannelWarning {
    /** The team (`@scope/slug`) whose phase names it — the installed team or one of its sub-teams. */
    team: string;
    phase: string;
    name: string;
    /**
     * `unknown`: no channel or member of that name in the realm; `not_in_realm`: it leads to people outside it;
     * `not_huggable`: it has external destinations (PLAN §R); `no_one`: it reaches no one who can answer.
     */
    problem: 'unknown' | 'not_in_realm' | 'not_huggable' | 'no_one';
    /** `not_in_realm`: who. */
    people?: string[];
}

export type Phase = { name?: unknown; hug?: { channels?: unknown } | null; review?: { reviewers?: Array<{ channels?: unknown }> } | null };

/** The channel names one phase's Hugs ask, as written (run-time names skipped). */
export function phase_names(phase: Phase): string[] {
    const raw = [
        ...(Array.isArray(phase.hug?.channels) ? phase.hug!.channels : []),
        ...(Array.isArray(phase.review?.reviewers) ? phase.review!.reviewers.flatMap((r) => (Array.isArray(r?.channels) ? r.channels : [])) : []),
    ];
    return [...new Set(raw.filter((n): n is string => typeof n === 'string' && n.trim() !== '' && !n.includes('${') && !n.includes('{{')).map((n) => n.trim()))];
}

/**
 * The warnings for a team installed in a realm at a version, with its sub-teams' versions (as the realm resolved them).
 * Never throws: a check that fails is logged and gives none.
 */
export async function hug_channel_warnings(
    org_id: string,
    realm_id: string,
    versions: Array<{ team: string; version_id: string }>,
): Promise<HugChannelWarning[]> {
    const out: HugChannelWarning[] = [];
    try {
        const seen = new Set<string>();
        for (const v of versions) {
            if (seen.has(v.version_id)) continue;
            seen.add(v.version_id);
            const phases = ((await version_content(v.version_id))?.team_yml as { phases?: unknown } | null)?.phases;
            for (const raw of Array.isArray(phases) ? phases : []) {
                const phase = raw as Phase;
                const names = phase_names(phase);
                if (!names.length) continue;
                const audience = await resolve_hug_audience(org_id, realm_id, names);
                const phase_name = typeof phase.name === 'string' ? phase.name : '';
                for (const name of audience.unknown) out.push({ team: v.team, phase: phase_name, name, problem: 'unknown' });
                const by_via = new Map<string, string[]>();
                for (const n of audience.not_asked) by_via.set(n.via, [...(by_via.get(n.via) ?? []), n.name]);
                for (const [name, people] of by_via) out.push({ team: v.team, phase: phase_name, name, problem: 'not_in_realm', people });
                for (const name of audience.not_huggable) out.push({ team: v.team, phase: phase_name, name, problem: 'not_huggable' });
                for (const a of audience.asked) {
                    if (!a.everyone && !a.user_ids.length && !by_via.has(a.name) && !audience.not_huggable.includes(a.name)) out.push({ team: v.team, phase: phase_name, name: a.name, problem: 'no_one' });
                }
            }
        }
    } catch (err) {
        log.warn('hug_channel_check_failed', { realm_id, error: err instanceof Error ? err.message : String(err) });
    }
    return out;
}

/** The warnings for a team just installed in a realm: its version and its sub-teams' (as the realm resolved them). */
export async function hug_channel_warnings_for_install(
    realm_id: string,
    entry: { scope: string; slug: string; version_id: string },
    tree: ReadonlyArray<{ ref: string; version_id: string | null }>,
): Promise<HugChannelWarning[]> {
    // Never fails the install it follows: a lookup that fails gives no warnings.
    const { Realm } = await import('../models/index.js');
    const realm = await Realm.findByPk(realm_id, { attributes: ['org_id'], raw: true }).catch((err: unknown) => {
        log.warn('hug_channel_check_failed', { realm_id, error: err instanceof Error ? err.message : String(err) });
        return null;
    }) as { org_id: string | null } | null;
    if (!realm?.org_id) return [];
    return hug_channel_warnings(realm.org_id, realm_id, [
        { team: `@${entry.scope}/${entry.slug}`, version_id: entry.version_id },
        ...tree.filter((r) => r.version_id).map((r) => ({ team: r.ref, version_id: String(r.version_id) })),
    ]);
}
