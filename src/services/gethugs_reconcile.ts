/**
 * The getHugs reconcile (PLAN-gethugs-step2-provisioning.md, sub-step 3): read one org's cliqhub state, read its getHugs
 * state, make getHugs match. It is the only code that writes to getHugs, and every run is idempotent: a second run
 * with nothing changed makes no writes.
 *
 * Records are found by their external references (`external_source` `cliqhub`, `external_id` `<kind>:<id>`); getHugs
 * records without a cliqhub reference are left alone. A record getHugs refuses (a 4xx other than auth) is skipped
 * and reported, never blocking the rest (step 0's rule). Anything else — getHugs unreachable, the token refused —
 * throws, and the worker tries again later. An active org with no realm yet waits (reported as `no_realm_yet`).
 *
 * What's mirrored: the org (partner-notified: CliqHub tells its people about Hugs), its people and roles, its realms
 * as workspaces with their members, and team hugs as templates. The one namespace the two share is people: CliqHub's
 * channels stay CliqHub's — it resolves them into people when it asks (PLAN-gethugs-partner-notifications.md).
 */

import { HugsError } from '@gethugs/client';
import { QueryTypes } from 'sequelize';

import { runs_viewers } from '../auth/route_policy/visible.js';
import type { Level } from '../auth/route_policy/policy.js';
import { get_sequelize } from '../db/sequelize.js';
import { get_logger } from '../lib/log.js';
import type { GethugsPartner } from './gethugs.service.js';
import { reconcile_templates } from './gethugs_templates.js';
import { get_hug_assistant } from './hug_assistant_setting.js';

const log = get_logger('gethugs_reconcile');

export const EXTERNAL_SOURCE = 'cliqhub';
type Kind = 'org' | 'user' | 'realm';
const ref = (kind: Kind, id: string) => `${kind}:${id}`;

/** A record getHugs refused, or that has no getHugs form: skipped, never blocking the rest. */
export interface Refusal {
    kind: Kind | 'template';
    cliq_id: string;
    reason: string;
    message?: string;
}

export interface ReconcileResult {
    /** The org in getHugs (null: not provisioned — waiting for its owner, or deleted and never mirrored). */
    gethugs_org_id: string | null;
    /** Every write made, as `<path> <cliq ref>` — empty when getHugs already matched. */
    writes: string[];
    report: Refusal[];
}

// ── getHugs shapes (only what the reconcile reads) ─────────────────────────────────────────────────────────────

type External = { source: string; id: string } | null;
interface HOrg { id: string; name: string; status: 'active' | 'suspended' | 'deleted'; version: number; external: External; notifications?: 'gethugs' | 'partner'; assistant_enabled?: boolean }
interface HUser { id: string; email: string; name: string | null; type: string; status: 'invited' | 'active' | 'deactivated'; role: { id: string; slug: string }; external: External }
interface HWorkspace { id: string; name: string; archived_at: number | null; external: External }
interface HMember { user_id: string; role: WorkspaceRole }
type WorkspaceRole = 'admin' | 'operator' | 'member';
type Page<T> = { items: T[]; next_cursor?: string | null };

// ── cliqhub state ──────────────────────────────────────────────────────────────────────────────────────────────

interface COrg { id: string; display_name: string; status: string; deleted_at: Date | null; owner_id: string | null }
interface CPerson { id: string; email: string; display_name: string | null; username: string | null; role_slug: string | null; is_system: boolean | null; legacy_role: string }
interface CRealm { id: string; slug: string; name: string }

const LEVEL_ROLE: Record<Level, WorkspaceRole> = { admin: 'admin', operate: 'operator', view: 'member' };

async function rows<T extends object>(sql: string, replacements: Record<string, unknown>): Promise<T[]> {
    return get_sequelize().query<T>(sql, { replacements, type: QueryTypes.SELECT });
}

/** getHugs' org role for a cliq org member: owner → owner, admin → admin, anything else → member. */
function person_role(p: CPerson): 'owner' | 'admin' | 'member' {
    if (p.role_slug) return p.is_system || p.role_slug === 'owner' ? 'owner' : p.role_slug === 'admin' ? 'admin' : 'member';
    return p.legacy_role === 'admin' || p.legacy_role === 'owner' ? 'admin' : 'member';
}

const WORKSPACE_NAME_MAX = 200;

/**
 * A realm's workspace name. getHugs keeps workspace names unique in an org (ignoring case) and cliq keeps only realm
 * slugs unique, so a name another workspace has gets the slug: `Acme (acme-ops)`.
 */
function workspace_name(realm: CRealm, own: HWorkspace | undefined, h_workspaces: HWorkspace[], names_used: Set<string>): string {
    const taken = (name: string) => names_used.has(name.toLowerCase())
        || h_workspaces.some((w) => w !== own && w.archived_at === null && w.name.toLowerCase() === name.toLowerCase());
    const base = realm.name.trim().slice(0, WORKSPACE_NAME_MAX) || realm.slug;
    if (!taken(base)) return base;
    const suffix = ` (${realm.slug})`;
    return `${base.slice(0, WORKSPACE_NAME_MAX - suffix.length)}${suffix}`;
}

const is_refusal = (err: unknown): err is HugsError =>
    err instanceof HugsError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403 && err.status !== 429;

/** Reconciles one org. Throws when it can't finish (the worker retries); refusals are in the report. */
export async function gethugs_reconcile(org_id: string, partner: GethugsPartner): Promise<ReconcileResult> {
    const writes: string[] = [];
    const report: Refusal[] = [];
    const call = <T>(path: string, body: object, cliq_ref: string) => {
        writes.push(`${path} ${cliq_ref}`);
        return partner.site.call<T>(path, body);
    };
    const read = <T>(path: string, body: object) => partner.site.call<T>(path, body);
    async function all<T>(path: string, body: object): Promise<T[]> {
        const out: T[] = [];
        let cursor: string | null | undefined;
        do {
            const page = await read<Page<T>>(path, { ...body, limit: 100, ...(cursor ? { cursor } : {}) });
            out.push(...page.items);
            cursor = page.next_cursor;
        } while (cursor);
        return out;
    }
    /** Runs a write for one record; a refusal is reported and the reconcile goes on. */
    async function attempt<T>(kind: Refusal['kind'], cliq_id: string, fn: () => Promise<T>): Promise<T | null> {
        try {
            return await fn();
        } catch (err) {
            if (!is_refusal(err)) throw err;
            report.push({ kind, cliq_id, reason: err.code, message: err.message });
            log.warn('gethugs_refused', { org_id, kind, cliq_id, code: err.code });
            return null;
        }
    }

    // ── The org ──────────────────────────────────────────────────────────────────────────────────────────────
    const [org] = await rows<COrg>('SELECT id, display_name, status, deleted_at, owner_id FROM cliq.orgs WHERE id = :org_id', { org_id });
    if (!org) return { gethugs_org_id: null, writes, report };
    const found = (await read<Page<HOrg>>('site/get_orgs', { external_source: EXTERNAL_SOURCE, external_id: ref('org', org_id), limit: 1 })).items[0] ?? null;

    if (org.deleted_at || org.status === 'deleted') {
        if (found?.status === 'active') await call('site/suspend_org', { org_id: found.id, reason: 'Deleted in cliqhub' }, ref('org', org_id));
        return { gethugs_org_id: found?.id ?? null, writes, report };
    }
    if (org.status !== 'active') return { gethugs_org_id: found?.id ?? null, writes, report };

    const realms = await rows<CRealm>('SELECT id, slug, name FROM cliq.realms WHERE org_id = :org_id AND deleted = false ORDER BY created_at', { org_id });
    const people = await rows<CPerson>(
        `SELECT u.id, u.email, u.display_name, u.username, r.slug AS role_slug, r.is_system, m.role AS legacy_role
         FROM cliq.org_members m
         JOIN cliq.users u ON u.id = m.user_id
         LEFT JOIN cliq.org_roles r ON r.id = m.role_id
         WHERE m.org_id = :org_id AND m.status = 'active' AND m.deleted_at IS NULL
           AND u.deleted_at IS NULL AND u.suspended_at IS NULL AND u.status <> 'suspended'`,
        { org_id },
    );

    let h_org = found;
    if (!h_org) {
        // The org's first workspace: its `default` realm, else (a legacy slug, or a default realm not made yet) its
        // oldest. With no realm at all it waits: creating a realm marks the org again.
        const default_realm = realms.find((r) => r.slug === 'default') ?? realms[0];
        if (!default_realm) {
            report.push({ kind: 'org', cliq_id: org_id, reason: 'no_realm_yet', message: 'Provisioned once the org has a realm' });
            log.info('gethugs_waiting_for_realm', { org_id });
            return { gethugs_org_id: null, writes, report };
        }
        const [owner] = await rows<{ id: string; email: string; display_name: string | null }>(
            'SELECT id, email, display_name FROM cliq.users WHERE id = :id', { id: org.owner_id ?? '' },
        );
        if (!owner) throw new Error(`org ${org_id} has no owner to provision`);
        const made = await call<{ org: HOrg }>('site/create_org', {
            name: org.display_name,
            owner_email: owner.email,
            ...(owner.display_name ? { owner_name: owner.display_name } : {}),
            workspace_name: default_realm.name,
            send_invite: false,
            // CliqHub tells its people about Hugs, from getHugs' feed (PLAN-gethugs-partner-notifications.md).
            notifications: 'partner',
            external_source: EXTERNAL_SOURCE, external_id: ref('org', org_id),
            owner_external_source: EXTERNAL_SOURCE, owner_external_id: ref('user', owner.id),
            workspace_external_source: EXTERNAL_SOURCE, workspace_external_id: ref('realm', default_realm.id),
        }, ref('org', org_id));
        h_org = made.org;
    } else {
        if (h_org.status === 'suspended') {
            h_org = await call<HOrg>('site/restore_org', { org_id: h_org.id, reason: 'Active in cliqhub' }, ref('org', org_id));
        }
        const patch: Record<string, unknown> = {};
        if (h_org.name !== org.display_name) patch.name = org.display_name;
        if (h_org.notifications !== 'partner') patch.notifications = 'partner';
        if (Object.keys(patch).length) {
            const current = h_org;
            h_org = (await attempt('org', org_id, () => call<HOrg>('site/update_org', { org_id: current.id, version: current.version, ...patch }, ref('org', org_id)))) ?? h_org;
        }
    }
    // The Hug Assistant (PLAN-cliq-hug-assistant.md): on in getHugs when the org has it on here — a new org's included.
    const assistant = (await get_hug_assistant(org_id)).enabled;
    if ((h_org.assistant_enabled ?? false) !== assistant) {
        const current = h_org;
        h_org = (await attempt('org', org_id, () => call<HOrg>('site/update_org', { org_id: current.id, version: current.version, assistant_enabled: assistant }, ref('org', org_id)))) ?? h_org;
    }
    const g_org = h_org.id;

    // ── People ───────────────────────────────────────────────────────────────────────────────────────────────
    const role_ids = new Map((await read<{ items: Array<{ id: string; slug: string }> }>('roles/get', { org_id: g_org })).items.map((r) => [r.slug, r.id]));
    const h_users = await all<HUser>('users/get', { org_id: g_org, type: 'person' });
    const by_ref = new Map<string, HUser>();
    for (const u of h_users) if (u.external?.source === EXTERNAL_SOURCE) by_ref.set(u.external.id, u);

    /** cliq user id → getHugs person id, for the people mirrored. */
    const person_of = new Map<string, string>();
    // New Owners first: getHugs keeps an org from losing its last Owner, so an ownership move promotes before it demotes.
    const ordered = [...people].sort((a, b) => Number(person_role(b) === 'owner') - Number(person_role(a) === 'owner'));
    for (const p of ordered) {
        const want_role = role_ids.get(person_role(p));
        const name = p.display_name?.trim() || null;
        const existing = by_ref.get(ref('user', p.id));
        if (!existing) {
            const made = await attempt('user', p.id, () => call<HUser>('users/create', {
                org_id: g_org, email: p.email, ...(name ? { name } : {}), ...(want_role ? { role_id: want_role } : {}), send_invite: false,
                external_source: EXTERNAL_SOURCE, external_id: ref('user', p.id),
            }, ref('user', p.id)));
            if (made) person_of.set(p.id, made.id);
            continue;
        }
        person_of.set(p.id, existing.id);
        if (existing.status === 'deactivated') {
            await attempt('user', p.id, () => call('users/reactivate', { org_id: g_org, user_id: existing.id }, ref('user', p.id)));
        }
        const patch: Record<string, unknown> = {};
        if (existing.email.toLowerCase() !== p.email.toLowerCase()) patch.email = p.email;
        if ((existing.name ?? null) !== name && name) patch.name = name;
        if (want_role && existing.role?.id !== want_role) patch.role_id = want_role;
        if (Object.keys(patch).length) {
            await attempt('user', p.id, () => call('users/update', { org_id: g_org, user_id: existing.id, ...patch }, ref('user', p.id)));
        }
    }
    const wanted_people = new Set(people.map((p) => ref('user', p.id)));
    for (const [r, u] of by_ref) {
        if (wanted_people.has(r) || u.status === 'deactivated' || !r.startsWith('user:')) continue;
        await attempt('user', r.slice(5), () => call('users/deactivate', { org_id: g_org, user_id: u.id }, r));
    }

    // ── Workspaces and their members ─────────────────────────────────────────────────────────────────────────
    const h_workspaces = await all<HWorkspace>('workspaces/get', { org_id: g_org });
    const ws_by_ref = new Map<string, HWorkspace>();
    for (const w of h_workspaces) if (w.external?.source === EXTERNAL_SOURCE) ws_by_ref.set(w.external.id, w);
    /** cliq realm id → getHugs workspace id. */
    const workspace_of = new Map<string, string>();
    /** Workspace names in use (lowercase, as getHugs compares them): getHugs' own, and those given out here. */
    const names_used = new Set<string>();
    for (const realm of realms) {
        const existing = ws_by_ref.get(ref('realm', realm.id));
        const name = workspace_name(realm, existing, h_workspaces, names_used);
        names_used.add(name.toLowerCase());
        if (!existing) {
            const made = await attempt('realm', realm.id, () => call<HWorkspace>('workspaces/create', {
                org_id: g_org, name, external_source: EXTERNAL_SOURCE, external_id: ref('realm', realm.id),
            }, ref('realm', realm.id)));
            if (made) workspace_of.set(realm.id, made.id);
            continue;
        }
        workspace_of.set(realm.id, existing.id);
        if (existing.name !== name) {
            await attempt('realm', realm.id, () => call('workspaces/update', { org_id: g_org, workspace_id: existing.id, name }, ref('realm', realm.id)));
        }
    }
    const wanted_realms = new Set(realms.map((r) => ref('realm', r.id)));
    for (const [r, w] of ws_by_ref) {
        if (wanted_realms.has(r) || !r.startsWith('realm:')) continue;
        await attempt('realm', r.slice(6), () => call('workspaces/delete', { org_id: g_org, workspace_id: w.id }, r));
    }

    const viewers = await runs_viewers(org_id);
    const mirrored_people = new Set(person_of.values());
    for (const [realm_id, ws] of workspace_of) {
        const want = new Map<string, WorkspaceRole>();
        for (const [user_id, level] of viewers.get(realm_id) ?? []) {
            const g_user = person_of.get(user_id);
            if (g_user) want.set(g_user, LEVEL_ROLE[level]);
        }
        const have = new Map((await read<{ items: HMember[] }>('workspaces/get_members', { org_id: g_org, workspace_id: ws })).items.map((m) => [m.user_id, m.role]));
        const add = [...want].filter(([u, role]) => have.get(u) !== role).map(([user_id, role]) => ({ user_id, role }));
        // Only people cliqhub mirrors are removed; anyone else in the workspace is getHugs' own.
        const remove = [...have.keys()].filter((u) => !want.has(u) && mirrored_people.has(u));
        for (let i = 0; i < add.length; i += 200) {
            const chunk = add.slice(i, i + 200);
            await attempt('realm', realm_id, () => call('workspaces/add_members', { org_id: g_org, workspace_id: ws, members: chunk }, ref('realm', realm_id)));
        }
        if (remove.length) {
            await attempt('realm', realm_id, () => call('workspaces/remove_members', { org_id: g_org, workspace_id: ws, user_ids: remove }, ref('realm', realm_id)));
        }
    }

    // Team hugs as templates (PLAN-gethugs-step8-4-cliqd.md).
    await reconcile_templates({ org_id, g_org, call, read, attempt });

    await save_links(org_id, g_org, person_of, workspace_of);
    log.info('gethugs_reconciled', { org_id, gethugs_org_id: g_org, writes: writes.length, refused: report.length });
    return { gethugs_org_id: g_org, writes, report };
}

/** Replaces the org's links with what this reconcile found. */
async function save_links(org_id: string, g_org: string, people: Map<string, string>, realms: Map<string, string>): Promise<void> {
    const values: Array<[Kind, string, string]> = [
        ['org', org_id, g_org],
        ...[...people].map(([c, g]) => ['user', c, g] as [Kind, string, string]),
        ...[...realms].map(([c, g]) => ['realm', c, g] as [Kind, string, string]),
    ];
    await get_sequelize().transaction(async (t) => {
        await get_sequelize().query('DELETE FROM cliq.gethugs_links WHERE org_id = :org_id', { replacements: { org_id }, transaction: t });
        for (let i = 0; i < values.length; i += 500) {
            const chunk = values.slice(i, i + 500);
            const replacements: Record<string, string> = { org_id };
            const tuples = chunk.map(([kind, cliq_id, gethugs_id], j) => {
                replacements[`k${j}`] = kind; replacements[`c${j}`] = cliq_id; replacements[`g${j}`] = gethugs_id;
                return `(:org_id, :k${j}, :c${j}, :g${j})`;
            });
            await get_sequelize().query(`INSERT INTO cliq.gethugs_links (org_id, kind, cliq_id, gethugs_id) VALUES ${tuples.join(', ')}`, { replacements, transaction: t });
        }
    });
}
