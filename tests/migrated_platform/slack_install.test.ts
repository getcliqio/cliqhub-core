/**
 * CliqHub's Slack app, installing (PLAN-cliqhub-slack-app.md step 1), against a fake Slack: the handshake bound to the
 * person and org, the token kept sealed and never shown, refusals, disconnecting.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { fake_slack, FAKE_TOKEN, use_slack_env, type FakeSlack } from '../helpers/fake_slack.js';
import { TEST_PUBLIC_APP_URL } from '../helpers/link_env.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { decrypt_token } from '../../src/lib/secure_token.js';
import { Org, User } from '../../src/models/index.js';
import { SlackInstallService } from '../../src/services/slack/slack_install.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `sl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!has_postgres)('connecting Slack', () => {
    const orgs: string[] = [];
    let slack: FakeSlack;
    let restore: () => void = () => {};
    let org_id: string;
    let ann: string;
    let bob: string;

    async function person(display_name: string) {
        const name = uid();
        const id = randomUUID();
        await User.create({ id, username: name, email: `${name}@cliq.test`, display_name, status: 'active', role: 'user', password_hash: 'x' } as never);
        return id;
    }
    const state_of = (authorize_url: string) => new URL(authorize_url).searchParams.get('state')!;
    const audits = async (action: string) => (await get_sequelize().query(
        'SELECT details FROM cliq.audit_log WHERE action = :action AND target_id = :org_id', { replacements: { action, org_id } },
    ))[0] as Array<{ details: string }>;

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        await open_test_control_plane_store();
    });
    beforeEach(async () => {
        slack = await fake_slack();
        restore = use_slack_env(slack);
        ann = await person('Ann Admin');
        bob = await person('Bob');
        const org = await Org.create({ slug: uid(), display_name: 'Acme', status: 'active', owner_id: ann, activated_at: new Date() } as never);
        org_id = org.id;
        orgs.push(org_id);
    });
    afterEach(async () => {
        // Each test's orgs disconnected, so the next one's are the only ones on the fake workspace.
        await get_sequelize().query('DELETE FROM cliq.slack_installs WHERE org_id IN (:orgs)', { replacements: { orgs } });
        restore();
        await slack.close();
    });
    afterAll(async () => {
        if (orgs.length) await Org.destroy({ where: { id: orgs } });
        await close_test_control_plane_store();
    });

    it('not set up: nothing to connect (409 slack_not_configured); the card says so', async () => {
        restore();
        delete process.env.SLACK_CLIENT_ID;
        delete process.env.SLACK_CLIENT_SECRET;
        expect(await SlackInstallService.get(org_id)).toMatchObject({ available: false, status: 'not_connected' });
        await expect(SlackInstallService.start(org_id, ann)).rejects.toMatchObject({ status_code: 409, code: 'slack_not_configured' });
    });

    it('connects: Slack’s authorize page with the app’s scopes; back with a code, the workspace and who connected it; the token sealed, never shown; audited', async () => {
        const { authorize_url } = await SlackInstallService.start(org_id, ann);
        const u = new URL(authorize_url);
        expect(u.origin + u.pathname).toBe(`${slack.url}/oauth/v2/authorize`);
        expect(u.searchParams.get('client_id')).toBe('cid');
        expect(u.searchParams.get('redirect_uri')).toBe(`${TEST_PUBLIC_APP_URL}/slack/callback`);
        expect(u.searchParams.get('scope')!.split(',')).toEqual(['chat:write', 'chat:write.public', 'im:write', 'channels:read', 'groups:read', 'users:read', 'users:read.email']);
        // The org rides in the state, so the page Slack returns to knows which org to finish.
        expect(state_of(authorize_url).startsWith(`${org_id}.`)).toBe(true);

        const done = await SlackInstallService.complete(org_id, ann, state_of(authorize_url), 'good');
        expect(done).toMatchObject({
            status: 'connected', error: null,
            install: { available: true, status: 'connected', team: { id: 'T123', name: 'Acme Slack', domain: 'acme.slack.com' }, installed_by: { id: ann, name: 'Ann Admin' }, failed_at: null },
        });
        expect(JSON.stringify(done)).not.toContain('xoxb');
        const [[row]] = await get_sequelize().query('SELECT token_enc FROM cliq.slack_installs WHERE org_id = :org_id', { replacements: { org_id } }) as [Array<{ token_enc: string }>, unknown];
        expect(row!.token_enc).not.toContain('xoxb');
        expect(decrypt_token(row!.token_enc)).toBe(FAKE_TOKEN);
        expect((await audits('slack.connected')).map((a) => JSON.parse(a.details))).toEqual([{ team_id: 'T123', team_name: 'Acme Slack' }]);
    });

    it('the state works once, for the person and org that started it, in time', async () => {
        const first = state_of((await SlackInstallService.start(org_id, ann)).authorize_url);
        await expect(SlackInstallService.complete(org_id, bob, first, 'good')).rejects.toMatchObject({ status_code: 404, code: 'state_gone' });
        const other = await Org.create({ slug: uid(), display_name: 'Other', status: 'active', owner_id: ann, activated_at: new Date() } as never);
        orgs.push(other.id);
        await expect(SlackInstallService.complete(other.id, ann, first, 'good')).rejects.toMatchObject({ code: 'state_gone' });
        expect((await SlackInstallService.complete(org_id, ann, first, 'good')).status).toBe('connected');
        await expect(SlackInstallService.complete(org_id, ann, first, 'good')).rejects.toMatchObject({ code: 'state_gone' });

        const late = state_of((await SlackInstallService.start(org_id, ann)).authorize_url);
        await get_sequelize().query(`UPDATE cliq.slack_install_states SET expires_at = now() - interval '1 second' WHERE org_id = :org_id AND used_at IS NULL`, { replacements: { org_id } });
        await expect(SlackInstallService.complete(org_id, ann, late, 'good')).rejects.toMatchObject({ code: 'state_gone' });
    });

    it('declined in Slack, or Slack refusing the code: nothing is connected, and it says why', async () => {
        const declined = await SlackInstallService.complete(org_id, ann, state_of((await SlackInstallService.start(org_id, ann)).authorize_url));
        expect(declined).toMatchObject({ status: 'failed', error: 'declined', install: { status: 'not_connected' } });
        const refused = await SlackInstallService.complete(org_id, ann, state_of((await SlackInstallService.start(org_id, ann)).authorize_url), 'bad');
        expect(refused).toMatchObject({ status: 'failed', error: 'invalid_code', install: { status: 'not_connected' } });
    });

    it('disconnects: the token goes at once and is revoked at Slack; audited; again, nothing to do', async () => {
        await SlackInstallService.complete(org_id, ann, state_of((await SlackInstallService.start(org_id, ann)).authorize_url), 'good');
        expect(await SlackInstallService.remove(org_id, ann)).toMatchObject({ status: 'not_connected', team: null });
        expect(slack.calls.filter((c) => c.method === 'auth.revoke').map((c) => c.authorization)).toEqual([`Bearer ${FAKE_TOKEN}`]);
        expect(await audits('slack.disconnected')).toHaveLength(1);
        expect(await SlackInstallService.remove(org_id, ann)).toMatchObject({ status: 'not_connected' });
        expect(slack.calls.filter((c) => c.method === 'auth.revoke')).toHaveLength(1);
    });

    it('two orgs on one Slack workspace share its token: the first to disconnect leaves it working; the last revokes it', async () => {
        const other = (await Org.create({ slug: uid(), display_name: 'Beta', status: 'active', owner_id: ann, activated_at: new Date() } as never)).id;
        orgs.push(other);
        await SlackInstallService.complete(org_id, ann, state_of((await SlackInstallService.start(org_id, ann)).authorize_url), 'good');
        await SlackInstallService.complete(other, ann, state_of((await SlackInstallService.start(other, ann)).authorize_url), 'good');
        expect(await SlackInstallService.remove(org_id, ann)).toMatchObject({ status: 'not_connected' });
        expect(slack.calls.filter((c) => c.method === 'auth.revoke')).toHaveLength(0);
        expect(await SlackInstallService.get(other)).toMatchObject({ status: 'connected' });
        expect(await SlackInstallService.remove(other, ann)).toMatchObject({ status: 'not_connected' });
        expect(slack.calls.filter((c) => c.method === 'auth.revoke').map((c) => c.authorization)).toEqual([`Bearer ${FAKE_TOKEN}`]);
    });
});
