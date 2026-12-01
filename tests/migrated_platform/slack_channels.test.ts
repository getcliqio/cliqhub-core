/**
 * CliqHub's Slack app, step 2 (PLAN-cliqhub-slack-app.md): Slack channels as destinations, posted in through the app;
 * the picker; a refused token; Slack incoming webhooks removed — against a fake Slack.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { fake_slack, FAKE_TOKEN, use_slack_env, type FakeSlack } from '../helpers/fake_slack.js';
import { TEST_PUBLIC_APP_URL } from '../helpers/link_env.js';
import { get_sequelize } from '../../src/db/sequelize.js';
import { encrypt_token } from '../../src/lib/secure_token.js';
import { Org, User } from '../../src/models/index.js';
import { NotificationFanOutService } from '../../src/notifications/fan_out.service.js';
import { parse_destinations } from '../../src/notifications/channel_config.js';
import { NotificationService } from '../../src/services/notification.service.js';
import { RealmService } from '../../src/services/realm.service.js';
import { forget_slack_channels, set_slack_spacing_ms, SlackNotConnected, SlackService } from '../../src/services/slack/slack.service.js';
import { migrate_slack } from '../../src/services/slack/slack_install.service.js';

const has_postgres = await postgres_reachable();
const uid = () => `sc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!has_postgres)('Slack channels through the app', () => {
    const orgs: string[] = [];
    let slack: FakeSlack;
    let restore: () => void = () => {};
    let org_id: string;
    let owner: string;
    let realm_id: string;

    const connect = () => get_sequelize().query(
        `INSERT INTO cliq.slack_installs (org_id, team_id, team_name, team_domain, bot_user_id, scopes, token_enc, installed_by)
         VALUES (:org_id, 'T123', 'Acme Slack', 'acme.slack.com', 'UBOT', 'chat:write', :token_enc, :owner)`,
        { replacements: { org_id, token_enc: encrypt_token(FAKE_TOKEN), owner } },
    );
    const notify = (channel_id: string, over: Record<string, unknown> = {}) => NotificationFanOutService.deliver_to_channels([channel_id], {
        id: randomUUID(), type: 'run.failed', occurred_at: new Date().toISOString(), realm_id, run_id: `run-${uid()}`, daemon_id: 'd1',
        title: 'Run failed', message: 'Release failed', ...over,
    } as never);
    const audits = async (action: string) => ((await get_sequelize().query(
        'SELECT details FROM cliq.audit_log WHERE action = :action AND target_id = :org_id', { replacements: { action, org_id } },
    ))[0] as Array<{ details: string }>).map((a) => JSON.parse(a.details));

    beforeAll(async () => {
        process.env.CLIQ_BFF_LOG_LEVEL = 'error';
        await open_test_control_plane_store();
        set_slack_spacing_ms(0);
    });
    beforeEach(async () => {
        slack = await fake_slack();
        restore = use_slack_env(slack);
        forget_slack_channels();
        owner = randomUUID();
        const name = uid();
        await User.create({ id: owner, username: name, email: `${name}@cliq.test`, display_name: 'Owner', status: 'active', role: 'user', password_hash: 'x' } as never);
        const org = await Org.create({ slug: uid(), display_name: 'Acme', status: 'active', owner_id: owner, activated_at: new Date() } as never);
        org_id = org.id;
        orgs.push(org_id);
        realm_id = (await RealmService.create(owner, uid(), 'Ops', { org_id })).id;
    });
    afterEach(async () => {
        restore();
        await slack.close();
    });
    afterAll(async () => {
        set_slack_spacing_ms(1_000);
        if (orgs.length) {
            const ids = { replacements: { ids: orgs } };
            await get_sequelize().query('DELETE FROM cliq.notification_channels WHERE realm_id IN (SELECT id FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])) OR org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await get_sequelize().query('DELETE FROM cliq.realms WHERE org_id = ANY(ARRAY[:ids]::uuid[])', ids);
            await Org.destroy({ where: { id: orgs } });
        }
        await close_test_control_plane_store();
    });

    it('the picker: channels the app can post in, by name (private ones once invited); kept a few minutes; Refresh reads Slack again', async () => {
        await connect();
        expect((await SlackService.channels(org_id)).map((c) => c.name)).toEqual(['deploys', 'general']);
        slack.invited.add('G9SECRET');
        expect((await SlackService.channels(org_id)).map((c) => c.name)).toEqual(['deploys', 'general']);
        forget_slack_channels(org_id); // past the 10 s a refresh waits
        expect((await SlackService.channels(org_id, true)).map((c) => [c.name, c.is_private])).toEqual([['deploys', false], ['general', false], ['secret', true]]);
    });

    it('posts an event in the Slack channel as the app — its title, line, where, and a link back; a channel named twice posts once', async () => {
        await connect();
        const deploys = await NotificationService.create_channel({ realm_id, name: 'deploys', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }] });
        const twice = await NotificationService.create_channel({ realm_id, name: 'twice', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }, { type: 'channel_ref', name: 'deploys' }] });
        expect(await notify(deploys.id)).toBe('dispatched');
        expect(slack.posts).toHaveLength(1);
        expect(slack.posts[0]).toMatchObject({ channel: 'C1DEPLOYS', text: 'Run failed — Release failed' });
        expect(JSON.stringify(slack.posts[0]!.blocks)).toContain(`${TEST_PUBLIC_APP_URL}/`);
        expect(slack.calls.find((c) => c.method === 'chat.postMessage')!.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
        await notify(twice.id);
        expect(slack.posts).toHaveLength(2);
    });

    it('Send test posts in the Slack channel, on a realm’s channel and an org’s', async () => {
        await connect();
        const in_realm = await NotificationService.create_channel({ realm_id, name: 'deploys', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }] });
        const in_org = await NotificationService.create_channel({ org_id, name: 'first_test', destinations: [{ type: 'slack_channel', channel_id: 'C2GENERAL', name: 'general' }] });
        expect(await NotificationService.test_channel(in_realm.id)).toEqual({ delivered: 1, errors: [] });
        expect(await NotificationService.test_channel(in_org.id)).toEqual({ delivered: 1, errors: [] });
        expect(slack.posts.map((p) => p.channel)).toEqual(['C1DEPLOYS', 'C2GENERAL']);
    });

    it('a run’s event links to that run’s page (from its name, in the text)', async () => {
        await connect();
        const ch = await NotificationService.create_channel({ realm_id, name: 'runs', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
        await notify(ch.id, { run_id: 'run-xyz' });
        const blocks = JSON.stringify(slack.posts[0]!.blocks);
        const [org] = (await get_sequelize().query('SELECT o.slug AS org, r.slug AS realm FROM cliq.realms r JOIN cliq.orgs o ON o.id = r.org_id WHERE r.id = :realm_id', { replacements: { realm_id }, type: 'SELECT' as never })) as Array<{ org: string; realm: string }>;
        expect(blocks).toContain(`${TEST_PUBLIC_APP_URL}/o/${org!.org}/realms/${org!.realm}/runs/run-xyz`);
        expect(blocks).not.toContain('"accessory"');
    });

    it('a Hug’s link goes to the Hug in CliqHub', async () => {
        await connect();
        const deploys = await NotificationService.create_channel({ realm_id, name: 'deploys', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
        await notify(deploys.id, { payload: { url: `${TEST_PUBLIC_APP_URL}/hugs/h-1`, url_label: 'Answer in CliqHub' } });
        expect(JSON.stringify(slack.posts[0]!.blocks)).toContain(`${TEST_PUBLIC_APP_URL}/hugs/h-1`);
        expect(JSON.stringify(slack.posts[0]!.blocks)).not.toContain('"accessory"');
    });

    it('not connected: nothing is posted and the delivery fails; Slack refusing the token marks it failed (Reconnect), audited once', async () => {
        const deploys = await NotificationService.create_channel({ realm_id, name: 'deploys', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
        expect(await notify(deploys.id)).toBe('failed');
        expect(slack.posts).toHaveLength(0);

        await connect();
        slack.refuse = 'token_revoked';
        expect(await notify(deploys.id)).toBe('failed');
        const [[row]] = await get_sequelize().query('SELECT failed_at FROM cliq.slack_installs WHERE org_id = :org_id', { replacements: { org_id } }) as [Array<{ failed_at: Date | null }>, unknown];
        expect(row!.failed_at).not.toBeNull();
        await expect(SlackService.channels(org_id, true)).rejects.toBeInstanceOf(SlackNotConnected);
        await notify(deploys.id);
        expect(await audits('slack.token_refused')).toEqual([{ by: 'system', slack_error: 'token_revoked' }]);
    });

    describe('a Hug’s messages kept current (step 4)', () => {
        const hug_event = (channel_id: string, type: string, hug_id: string, title: string) => NotificationFanOutService.deliver_to_channels([channel_id], {
            id: randomUUID(), type, occurred_at: new Date().toISOString(), realm_id, run_id: `run-${uid()}`, daemon_id: 'd1', title, message: 'line', payload: { hug_id },
        } as never);

        it('asked posts; a reminder posts anew; answered and closed edit them all in place, nothing new', async () => {
            await connect();
            const ch = await NotificationService.create_channel({ realm_id, name: 'reviewers', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
            await hug_event(ch.id, 'hug.asked', 'h-1', 'Hug asked: Ship it?');
            await hug_event(ch.id, 'hug.reminded', 'h-1', 'Reminder: Ship it?');
            expect(slack.posts.map((p) => p.text)).toEqual(['Hug asked: Ship it? — line', 'Reminder: Ship it? — line']);
            await hug_event(ch.id, 'hug.answered', 'h-1', 'Hug answered: Ship it?');
            expect(slack.posts).toHaveLength(2);
            expect(slack.updates.map((u) => [u.ts, u.text])).toEqual(slack.posts.map((p) => [p.ts, 'Hug answered: Ship it? — line']));
            slack.updates.length = 0;
            await hug_event(ch.id, 'hug.closed', 'h-1', 'Hug closed: Ship it?');
            expect(slack.posts).toHaveLength(2);
            expect(slack.updates.map((u) => u.text)).toEqual(['Hug closed: Ship it? — line', 'Hug closed: Ship it? — line']);
            // Another Hug's messages are its own; other events post as they happen.
            await hug_event(ch.id, 'hug.closed', 'h-2', 'Hug closed: Other');
            await notify(ch.id);
            await notify(ch.id);
            expect(slack.posts).toHaveLength(5);
        });

        it('messages deleted in Slack: the end posts a new one (kept, so a later end edits it)', async () => {
            await connect();
            const ch = await NotificationService.create_channel({ realm_id, name: 'reviewers', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS' }] });
            await hug_event(ch.id, 'hug.asked', 'h-3', 'Hug asked: Q');
            slack.deleted.add(slack.posts[0]!.ts);
            await hug_event(ch.id, 'hug.answered', 'h-3', 'Hug answered: Q');
            expect(slack.posts.map((p) => p.text)).toEqual(['Hug asked: Q — line', 'Hug answered: Q — line']);
            await hug_event(ch.id, 'hug.closed', 'h-3', 'Hug closed: Q');
            expect(slack.posts).toHaveLength(2);
            expect(slack.updates.map((u) => [u.ts, u.text])).toEqual([[slack.posts[1]!.ts, 'Hug closed: Q — line']]);
        });
    });

    it('a channel renamed in Slack: its destinations take the new name on the next read', async () => {
        await connect();
        const ch = await NotificationService.create_channel({ realm_id, name: 'deploys', destinations: [{ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }] });
        slack.channels.find((c) => c.id === 'C1DEPLOYS')!.name = 'ship-it';
        await SlackService.channels(org_id, true);
        const [[d]] = await get_sequelize().query('SELECT config FROM cliq.channel_destinations WHERE channel_id = :id', { replacements: { id: ch.id } }) as [Array<{ config: { name: string } }>, unknown];
        expect(d!.config.name).toBe('ship-it');
    });

    it('Slack incoming webhooks are refused, and the old ones are recorded (never the URL) and removed', async () => {
        // A request naming a Slack webhook is refused (the channel request schemas check destinations).
        expect(() => parse_destinations([{ type: 'slack', webhook_url: 'https://hooks.slack.com/services/T/B/x' }])).toThrow(/Invalid destinations/);
        expect(parse_destinations([{ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }])).toEqual([{ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }]);
        const ch = await NotificationService.create_channel({ realm_id, name: 'legacy', destinations: [{ type: 'email', address: 'ops@cliq.test' }] });
        const dest = randomUUID();
        await get_sequelize().query(`INSERT INTO cliq.channel_destinations (id, channel_id, type, config, created_at) VALUES (:id, :channel_id, 'slack', :config, :now)`,
            { replacements: { id: dest, channel_id: ch.id, config: JSON.stringify({ webhook_url: 'https://hooks.slack.com/services/T/B/secret' }), now: Date.now() } });
        await migrate_slack(get_sequelize());
        const [left] = await get_sequelize().query('SELECT type FROM cliq.channel_destinations WHERE channel_id = :id', { replacements: { id: ch.id } }) as [Array<{ type: string }>, unknown];
        expect(left.map((d) => d.type)).toEqual(['email']);
        const recorded = await audits('channel.destination_removed');
        expect(recorded).toEqual([expect.objectContaining({ by: 'system', channel_id: ch.id, channel: 'legacy', destination_id: dest, type: 'slack' })]);
        expect(JSON.stringify(recorded)).not.toContain('hooks.slack.com');
        await migrate_slack(get_sequelize());
        expect(await audits('channel.destination_removed')).toHaveLength(1);
    });
});
