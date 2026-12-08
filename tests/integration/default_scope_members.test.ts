/**
 * Everyone in an org is a member of its default scope (the `@org` namespace), so a private
 * team there is visible to the whole org. Scopes an org creates later stay opt-in.
 *
 *   1. Accepting an org invite (member or admin) adds the person to the org's default scope
 *   2. Accepting a realm invite (which makes the person an org Member) does the same
 *   3. An org without a default scope: joining still works and writes no scope membership
 *   4. The one-time backfill adds every active member missing from their org's default scope,
 *      skips pending and former members and other scopes, and runs only once
 *   5. orgs/get_by_id lists who is assigned to each scope (`member_ids`)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { Op, QueryTypes } from 'sequelize';

import { postgres_reachable } from '../migrated_platform/helpers/control_plane_store.js';
import { open_live_hub_app, close_live_hub_app } from '../migrated_platform/helpers/live_hub_app.js';
import { seed_authz, type Seed } from '../helpers/authz_seed.js';
import { use_test_link_env } from '../helpers/link_env.js';
import { token_from_invite_url } from '../helpers/invite_links.js';
import { AccountInvite, Org, OrgMember, RealmInvite, Scope, ScopeMember } from '../../src/models/index.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import {
    DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY, migrate_default_scope_members,
} from '../../src/models/migrations/migrate_default_scope_members.js';

const has_postgres = await postgres_reachable();

describe.skipIf(!has_postgres)('default scope membership', () => {
    let app: Express;
    let s: Seed;
    let restore_env: () => void;
    const emails: string[] = [];
    const made_scopes: string[] = [];
    let acme_default: string;
    let beta_default_before: string | null = null;

    const post = (path: string, token: string | null, body: Record<string, unknown> = {}) => {
        const r = request(app).post(path).send(body);
        return token ? r.set('Authorization', `Bearer ${token}`) : r;
    };
    const uniq = (label: string) => `${label}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const in_scope = async (scope_id: string, user_id: string) => (await ScopeMember.count({ where: { scope_id, user_id } })) === 1;

    /** A scope of `org_id`; cleaned up after. */
    async function make_scope(org_id: string): Promise<string> {
        const slug = uniq('dsm');
        const scope0 = { slug, display_name: slug, owner_id: null, org_id };
        const scope = await Scope.create(scope0 as never);
        made_scopes.push(String(scope.id));
        return String(scope.id);
    }

    /** Invite `email` and accept as the signed-up user `u`. */
    async function invite_and_accept(token: string, body: Record<string, unknown>, u: { token: string; email: string }) {
        emails.push(u.email);
        const created = await post('/v1/invitations/create', token, { ...body, email: u.email });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const ok = await post('/v1/invitations/accept', u.token, { token: token_from_invite_url(created.body.data.invite_url), decision: 'accept' });
        expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    }

    beforeAll(async () => {
        restore_env = use_test_link_env();
        app = (await open_live_hub_app()).app;
        s = await seed_authz(app);
        const acme = await Org.findByPk(s.acme, { attributes: ['default_scope_id'], raw: true });
        acme_default = acme?.default_scope_id ? String(acme.default_scope_id) : await make_scope(s.acme);
        await Org.update({ default_scope_id: acme_default } as never, { where: { id: s.acme } });
        const beta = await Org.findByPk(s.beta, { attributes: ['default_scope_id'], raw: true });
        beta_default_before = beta?.default_scope_id ? String(beta.default_scope_id) : null;
    }, 300_000);

    afterAll(async () => {
        if (s) {
            await AccountInvite.destroy({ where: { email: { [Op.in]: emails } } });
            await RealmInvite.destroy({ where: { email: { [Op.in]: emails } } });
            await Org.update({ default_scope_id: beta_default_before } as never, { where: { id: s.beta } });
            await Org.update({ default_scope_id: null } as never, { where: { default_scope_id: { [Op.in]: made_scopes } } });
            await ScopeMember.destroy({ where: { scope_id: { [Op.in]: made_scopes } } });
            await Scope.destroy({ where: { id: { [Op.in]: made_scopes } } });
            await s.cleanup();
        }
        await close_live_hub_app();
        restore_env();
    }, 300_000);

    it('an org invite as member or admin puts the person in the default scope', async () => {
        const member = await s.signup('dsmem');
        await invite_and_accept(s.token.adam, { target_type: 'org', org_id: s.acme, role: 'member' }, member);
        expect(await in_scope(acme_default, member.id)).toBe(true);

        const admin = await s.signup('dsadm');
        await invite_and_accept(s.token.adam, { target_type: 'org', org_id: s.acme, role: 'admin' }, admin);
        expect(await in_scope(acme_default, admin.id)).toBe(true);
    });

    it('a realm invite (an org Member by way of the realm) puts the person in the default scope', async () => {
        const u = await s.signup('dsrlm');
        await invite_and_accept(s.token.olivia, { target_type: 'realm', realm_id: s.A1, role: 'member' }, u);
        expect(await in_scope(acme_default, u.id)).toBe(true);
    });

    it('a scope the org created besides its default stays opt-in', async () => {
        const extra = await make_scope(s.acme);
        const u = await s.signup('dsext');
        await invite_and_accept(s.token.adam, { target_type: 'org', org_id: s.acme, role: 'member' }, u);
        expect(await in_scope(extra, u.id)).toBe(false);
    });

    it('an org with no default scope: joining works and writes no scope membership', async () => {
        await Org.update({ default_scope_id: null } as never, { where: { id: s.beta } });
        const u = await s.signup('dsnone');
        await invite_and_accept(s.token.ben, { target_type: 'org', org_id: s.beta, role: 'member' }, u);
        expect(await OrgMember.count({ where: { org_id: s.beta, user_id: u.id, status: 'active' } })).toBe(1);
        expect(await ScopeMember.count({ where: { user_id: u.id, scope_id: { [Op.ne]: (await s_personal_scope(u.org_id)) ?? '' } } })).toBe(0);
    });

    /** The signed-up user's own personal-org scope, which isn't this test's concern. */
    async function s_personal_scope(org_id: string): Promise<string | null> {
        const o = await Org.findByPk(org_id, { attributes: ['default_scope_id'], raw: true });
        return o?.default_scope_id ? String(o.default_scope_id) : null;
    }

    it('the backfill adds active members missing from the default scope, once', async () => {
        const sq = get_sequelize();
        const missing = await s.signup('dsbf');
        const pending = await s.signup('dsbfp');
        const former = await s.signup('dsbff');
        const extra = await make_scope(s.acme);
        await OrgMember.create({ org_id: s.acme, user_id: missing.id, role: 'member', status: 'active', joined_at: new Date() } as never);
        await OrgMember.create({ org_id: s.acme, user_id: pending.id, role: 'member', status: 'pending' } as never);
        await OrgMember.create({ org_id: s.acme, user_id: former.id, role: 'member', status: 'active', deleted_at: new Date() } as never);
        expect(await in_scope(acme_default, missing.id)).toBe(false);

        await sq.query(`DELETE FROM cliq."settings" WHERE "key" = :key`, { replacements: { key: DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY } });
        await migrate_default_scope_members(sq);

        expect(await in_scope(acme_default, missing.id)).toBe(true);
        expect(await in_scope(acme_default, pending.id)).toBe(false);
        expect(await in_scope(acme_default, former.id)).toBe(false);
        expect(await in_scope(extra, missing.id)).toBe(false);
        const marker = await sq.query(`SELECT 1 FROM cliq."settings" WHERE "key" = :key`,
            { replacements: { key: DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY }, type: QueryTypes.SELECT });
        expect(marker).toHaveLength(1);

        // Marked done: a later run adds nobody.
        const later = await s.signup('dsbfl');
        await OrgMember.create({ org_id: s.acme, user_id: later.id, role: 'member', status: 'active', joined_at: new Date() } as never);
        await migrate_default_scope_members(sq);
        expect(await in_scope(acme_default, later.id)).toBe(false);
    });

    it('orgs/get_by_id lists who is assigned to each scope', async () => {
        const u = await s.signup('dsget');
        await invite_and_accept(s.token.adam, { target_type: 'org', org_id: s.acme, role: 'member' }, u);
        const res = await post('/v1/orgs/get_by_id', s.token.adam, { org_id: s.acme });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const scope = (res.body.data.scopes as Array<{ id: string; member_ids: string[]; member_count: number }>).find((x) => x.id === acme_default)!;
        expect(scope.member_ids).toContain(u.id);
        expect(scope.member_ids).toHaveLength(scope.member_count);
    });
});
