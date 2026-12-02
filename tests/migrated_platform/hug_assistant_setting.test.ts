/**
 * The org's Hug Assistant setting (PLAN-cliq-hug-assistant.md, step 2): on/off, provider, model and the assistant's own
 * key, kept as org agent settings of `hug-assistant`; the key never comes back; changes are audited (fields, never the
 * key); OpenAI and Gemini need a model; another provider drops the old model and key; offered only on, with a key; the
 * org sync turns it on in getHugs (and back off), a new org included.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { FakeGethugs } from '../helpers/fake_gethugs.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { Org, OrgAgentSetting, User } from '../../src/models/index.js';
import { seed_default_roles_for_org } from '../../src/models/migrations/migrate_org_roles.js';
import { GethugsPartner } from '../../src/services/gethugs.service.js';
import { gethugs_reconcile } from '../../src/services/gethugs_reconcile.js';
import { get_hug_assistant, hug_assistant_offered, update_hug_assistant } from '../../src/services/hug_assistant_setting.js';
import { RealmService } from '../../src/services/realm.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `ha${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!has_postgres)('the Hug Assistant setting', () => {
    const orgs: string[] = [];
    let owner: string;

    async function an_org(): Promise<string> {
        const org = await Org.create({ slug: uid(), display_name: 'Acme', status: 'active', owner_id: owner, activated_at: new Date() } as never);
        orgs.push(org.id);
        return org.id;
    }

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        await open_test_control_plane_store();
        owner = randomUUID();
        const name = uid();
        await User.create({ id: owner, username: name, email: `${name}@cliq.test`, display_name: name, status: 'active', role: 'user', password_hash: 'x' } as never);
    });
    afterAll(async () => {
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.audit_log WHERE target_id = ANY(ARRAY[:ids]::text[])', ids);
            await OrgAgentSetting.destroy({ where: { org_id: orgs } });
            await get_sequelize().query('DELETE FROM cliq.realm_members WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[]))', ids);
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        await close_test_control_plane_store();
    });

    it('is off, Claude and claude-opus-5-5 until set; offered only when on with a key; the key never comes back; audited by field', async () => {
        const org_id = await an_org();
        expect(await get_hug_assistant(org_id)).toEqual({ enabled: false, provider: 'anthropic', model: 'claude-opus-5-5', key_set: false });
        await update_hug_assistant(org_id, { enabled: true }, owner);
        expect(await hug_assistant_offered(org_id)).toBe(false); // no key yet
        const set = await update_hug_assistant(org_id, { api_key: 'sk-ant-secret-1' }, owner);
        expect(set).toEqual({ enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', key_set: true });
        expect(JSON.stringify(set)).not.toContain('secret');
        expect(await hug_assistant_offered(org_id)).toBe(true);

        const rows = await OrgAgentSetting.findAll({ where: { org_id, agent_name: 'hug-assistant' }, raw: true }) as unknown as Array<{ setting_key: string; value: string }>;
        expect(Object.fromEntries(rows.map((r) => [r.setting_key, r.value]))).toEqual({ enabled: 'true', api_key: 'sk-ant-secret-1' });
        const audit = await get_sequelize().query<{ details: string }>(`SELECT details FROM cliq.audit_log WHERE target_id = :org_id AND action = 'org.hug_assistant_updated' ORDER BY created_at`, { replacements: { org_id }, type: 'SELECT' as never });
        expect(audit.map((a) => JSON.parse(a.details).fields)).toEqual([['enabled'], ['api_key_set']]);
        expect(JSON.stringify(audit)).not.toContain('secret');

        await update_hug_assistant(org_id, { api_key: null }, owner);
        expect((await get_hug_assistant(org_id)).key_set).toBe(false);
        expect(await hug_assistant_offered(org_id)).toBe(false);
    });

    it('OpenAI and Gemini need a model; another provider drops the old model and key', async () => {
        const org_id = await an_org();
        await update_hug_assistant(org_id, { enabled: true, api_key: 'sk-ant-1' }, owner);
        await expect(update_hug_assistant(org_id, { provider: 'openai' }, owner)).rejects.toThrow(/Name the OpenAI model/);
        const openai = await update_hug_assistant(org_id, { provider: 'openai', model: 'gpt-test' }, owner);
        expect(openai).toEqual({ enabled: true, provider: 'openai', model: 'gpt-test', key_set: false }); // Anthropic's key isn't OpenAI's
        await expect(update_hug_assistant(org_id, { model: '  ' }, owner)).rejects.toThrow(/Name the model/);
        await expect(update_hug_assistant(org_id, { provider: 'mistral' as never }, owner)).rejects.toThrow(/Unknown provider/);
        const back = await update_hug_assistant(org_id, { provider: 'anthropic' }, owner);
        expect(back).toEqual({ enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', key_set: false });
    });

    describe('the org sync', () => {
        let fake: FakeGethugs;
        let partner: GethugsPartner;
        beforeEach(() => {
            fake = new FakeGethugs();
            partner = new GethugsPartner({ url: 'http://gethugs.test', token: 'hugs_svc_test', app_url: 'http://app.gethugs.test' }, fake.fetch);
        });

        it('turns it on in getHugs — a new org included — and back off; nothing when unchanged', async () => {
            const org_id = await an_org();
            await seed_default_roles_for_org(org_id);
            await get_sequelize().query(`INSERT INTO cliq.org_members (org_id, user_id, role, role_id, status, joined_at) SELECT :org_id, :owner, 'admin', id, 'active', now() FROM cliq.org_roles WHERE org_id = :org_id AND slug = 'owner'`, { replacements: { org_id, owner } });
            await RealmService.create(owner, 'default', 'Acme', { org_id });
            await update_hug_assistant(org_id, { enabled: true }, owner);
            await gethugs_reconcile(org_id, partner);
            const org = fake.org_by_ref(`org:${org_id}`)!;
            expect(org.assistant_enabled).toBe(true);
            const writes = fake.writes().length;
            await gethugs_reconcile(org_id, partner);
            expect(fake.writes().length).toBe(writes);
            await update_hug_assistant(org_id, { enabled: false }, owner);
            await gethugs_reconcile(org_id, partner);
            expect(fake.org_by_ref(`org:${org_id}`)!.assistant_enabled).toBe(false);
        });
    });
});
