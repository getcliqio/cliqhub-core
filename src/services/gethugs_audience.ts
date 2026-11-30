/**
 * Who a team hug asks (PLAN-gethugs-partner-notifications.md §2, Asking): CliqHub resolves the channel names a hug
 * names, as its channels always meant, into people — getHugs is told people (their emails) and `all-workspace`, never
 * CliqHub's channel names. The only namespace the two share is people.
 *
 * Each name, in the run's realm:
 * - `all-realm-members` / `current-realm-members` / `all-org-members` (or their labels "All realm members" / "All org members", or a
 *   built-in members channel) → `all-workspace`;
 * - a CliqHub channel of the realm (else of the org) → the people it reaches in the realm: its `channel_ref`s followed
 *   as the fan-out follows them — another channel, or a person of that name who is a member of the realm;
 * - an org member's username → that person, when they're a member of the realm;
 * - nothing → unknown (the caller raises the "unknown channel" notice and refuses the ask).
 *
 * People a name leads to who aren't members of the realm are not asked: they're kept as `not_asked` (a warning for now).
 * A channel's other destinations (email, Slack, webhooks, in-app) ask no one — they hear about the Hug as notices.
 */
import { Op } from 'sequelize';

import { ORG_IN_APP_CHANNEL_KEY, ORG_REALM_MEMBERS_CHANNEL_KEY, REALM_MEMBERS_CHANNEL_KEY } from '../notifications/defaults.js';
import { has_external } from './huggable.js';
import { NotificationService, type ChannelRecord } from './notification.service.js';

/**
 * cliq's built-in "everyone" channels; in getHugs only workspace members answer, so both are `all-workspace`. Teams
 * use their names — `all-realm-members` (a realm's own), `current-realm-members` (the org's, for whichever realm it's
 * used in) and `all-org-members`; the channels table shows them — and the labels ("All realm members") are still
 * accepted, so teams written with them keep working. For a Hug all of them are the run's realm.
 */
const EVERYONE_NAMES = new Set(['all-realm-members', 'current-realm-members', 'all-org-members', 'all realm members', 'all org members']);
const EVERYONE_KEYS: ReadonlySet<string> = new Set([REALM_MEMBERS_CHANNEL_KEY, ORG_REALM_MEMBERS_CHANNEL_KEY, ORG_IN_APP_CHANNEL_KEY]);
export const GETHUGS_EVERYONE = 'all-workspace';
/** The most names getHugs takes on one Hug. */
export const GETHUGS_MAX_NAMES = 200;
/** How deep `channel_ref`s are followed (as getHugs follows channels). */
const MAX_DEPTH = 5;

/** One name a hug asked with, and whom it reached. */
export interface AskedName {
    name: string;
    /** Everyone in the realm (`all-workspace`). */
    everyone: boolean;
    /** The CliqHub channels it named (directly or through references): their other destinations get the notices. */
    channel_ids: string[];
    /** The realm's people it reached. */
    user_ids: string[];
}

/** Someone a name led to who isn't a member of the realm, so wasn't asked. */
export interface NotAsked {
    user_id: string;
    name: string;
    /** The name that led to them. */
    via: string;
}

export interface HugAudience {
    /** What getHugs is told: `all-workspace` and people's emails. */
    send: string[];
    asked: AskedName[];
    not_asked: NotAsked[];
    /** Names that matched nothing. */
    unknown: string[];
    /** Names that lead to a channel with external destinations: not huggable (PLAN §R) — they ask no one. */
    not_huggable: string[];
    /** Everyone it asks: the people the names reached, and every active member of the realm for `all-workspace`. */
    people: string[];
    /** Each person's email, by user id (for `via` back to names). */
    emails: Record<string, string>;
}

interface Person {
    id: string;
    username: string;
    email: string;
    in_realm: boolean;
}

/** Resolves a hug's channel names in a realm (see the module comment). */
export async function resolve_hug_audience(org_id: string, realm_id: string, names: readonly string[]): Promise<HugAudience> {
    const { User, OrgMember, RealmMember } = await import('../models/index.js');
    const people = new Map<string, Person>();

    /** An active org member by username, and whether they're a member of the realm. */
    async function person_named(name: string): Promise<Person | null> {
        const username = name.trim().replace(/^@/, '');
        if (!username) return null;
        const user = await User.findOne({ where: { username: { [Op.iLike]: username }, status: 'active', deleted_at: null } as never, attributes: ['id', 'username', 'email'], raw: true }) as { id: string; username: string; email: string } | null;
        if (!user) return null;
        return person_by_id(String(user.id), user);
    }
    async function person_by_id(id: string, known?: { username: string; email: string }): Promise<Person | null> {
        const cached = people.get(id);
        if (cached) return cached;
        const user = known ?? await User.findOne({ where: { id, status: 'active', deleted_at: null } as never, attributes: ['username', 'email'], raw: true }) as { username: string; email: string } | null;
        if (!user) return null;
        const member = await OrgMember.findOne({ where: { org_id, user_id: id, status: 'active' } as never, attributes: ['user_id'], raw: true });
        if (!member) return null;
        const in_realm = Boolean(await RealmMember.findOne({ where: { realm_id, member_type: 'user', member_id: id } as never, attributes: ['id'], raw: true }));
        const p = { id, username: user.username, email: user.email, in_realm };
        people.set(id, p);
        return p;
    }

    /** Walks one name (top level or a `channel_ref`) into `into`. False when it matched nothing. */
    async function walk(name: string, into: AskedName, not_asked: NotAsked[], via: string, depth: number, visited: Set<string>): Promise<boolean> {
        if (EVERYONE_NAMES.has(name.trim().toLowerCase())) {
            into.everyone = true;
            return true;
        }
        if (depth > MAX_DEPTH) return true;
        const found = (await NotificationService.find_realm_usable_channels(name.trim(), realm_id)).filter((c) => c.enabled !== 0);
        for (const c of found) await take_channel(c, into, not_asked, via, depth, visited);
        if (found.length) return true;
        // No channel and no member of the realm by that name: an org member outside the realm is left out.
        const p = await person_named(name);
        if (p) {
            if (p.in_realm) add_person(p, into);
            else left_out(p, not_asked, via);
            return true;
        }
        return false;
    }

    async function take_channel(c: ChannelRecord, into: AskedName, not_asked: NotAsked[], via: string, depth: number, visited: Set<string>): Promise<void> {
        if (visited.has(c.id)) return;
        visited.add(c.id);
        if (c.user_id) {
            const p = await person_by_id(String(c.user_id));
            if (p?.in_realm) add_person(p, into);
            else if (p) left_out(p, not_asked, via);
            return;
        }
        if (c.system_key && EVERYONE_KEYS.has(c.system_key)) {
            into.everyone = true;
            return;
        }
        // A channel with external destinations (email, Slack channels, webhooks) isn't huggable (PLAN §R).
        if (has_external(c.destinations)) external.add(via);
        if (!into.channel_ids.includes(c.id)) into.channel_ids.push(c.id);
        for (const d of c.destinations) {
            if (d.type !== 'channel_ref') continue;
            await walk(String((d as { name?: unknown }).name ?? ''), into, not_asked, via, depth + 1, visited);
        }
    }

    const add_person = (p: Person, into: AskedName) => {
        if (!into.user_ids.includes(p.id)) into.user_ids.push(p.id);
    };
    const left_out = (p: Person, not_asked: NotAsked[], via: string) => {
        if (!not_asked.some((n) => n.user_id === p.id && n.via === via)) not_asked.push({ user_id: p.id, name: p.username, via });
    };

    const asked: AskedName[] = [];
    const not_asked: NotAsked[] = [];
    const unknown: string[] = [];
    const external = new Set<string>();
    for (const raw of names) {
        const name = raw.trim();
        if (!name || asked.some((a) => a.name === name) || unknown.includes(name)) continue;
        const entry: AskedName = { name, everyone: false, channel_ids: [], user_ids: [] };
        if (await walk(name, entry, not_asked, name, 0, new Set())) asked.push(entry);
        else unknown.push(name);
    }

    const send = new Set<string>();
    const emails: Record<string, string> = {};
    if (asked.some((a) => a.everyone)) send.add(GETHUGS_EVERYONE);
    for (const a of asked) {
        for (const id of a.user_ids) {
            const p = people.get(id)!;
            emails[id] = p.email;
            send.add(p.email.toLowerCase());
        }
    }
    const people_ids = new Set(asked.flatMap((a) => a.user_ids));
    if (asked.some((a) => a.everyone)) {
        const members = await RealmMember.findAll({ where: { realm_id, member_type: 'user' } as never, attributes: ['member_id'], raw: true }) as unknown as Array<{ member_id: string }>;
        const active = members.length
            ? await User.findAll({ where: { id: members.map((m) => String(m.member_id)), status: 'active', deleted_at: null } as never, attributes: ['id'], raw: true }) as unknown as Array<{ id: string }>
            : [];
        for (const u of active) people_ids.add(String(u.id));
    }
    return {
        send: [...send],
        asked,
        not_asked,
        not_huggable: [...external],
        people: [...people_ids],
        unknown,
        emails,
    };
}

/**
 * getHugs' `via` (what reached a responder: an email or `all-workspace`) in the names the Hug asked with — every name
 * that led to that person, or the everyone name. A value no name maps to is kept as it is.
 */
export function via_names(asked: readonly AskedName[], emails: Readonly<Record<string, string>>, via: readonly string[]): string[] {
    const back = new Map<string, string[]>();
    const add = (key: string, name: string) => back.set(key, [...(back.get(key) ?? []), name]);
    for (const a of asked) {
        if (a.everyone) add(GETHUGS_EVERYONE, a.name);
        for (const id of a.user_ids) if (emails[id]) add(emails[id]!.toLowerCase(), a.name);
    }
    return [...new Set(via.flatMap((v) => back.get(v.toLowerCase()) ?? [v]))];
}
