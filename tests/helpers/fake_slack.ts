/**
 * A stand-in for Slack's Web API, for CliqHub's Slack app (PLAN-cliqhub-slack-app.md §6; copied from getHugs' tests —
 * Slack is never called from tests). It answers the methods CliqHub uses and records each call. `oauth.v2.access`
 * accepts the code `good` from client `cid`/`csecret`.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { use_test_link_env } from './link_env.js';

export const FAKE_TOKEN = 'xoxb-fake-secret-token-1234';

export interface FakeCall {
    method: string;
    params: Record<string, string>;
    authorization: string | undefined;
}

export interface FakeSlack {
    url: string;
    calls: FakeCall[];
    /** Answers for a method instead of the defaults. */
    answers: Map<string, Record<string, unknown>>;
    /** The Slack workspace: channels (private ones listed only once `invited`), people, and what was posted. */
    channels: Array<{ id: string; name: string; is_private?: boolean; is_archived?: boolean }>;
    invited: Set<string>;
    people: Array<{ id: string; name: string; deleted?: boolean; is_bot?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; profile: { display_name?: string; real_name?: string; email?: string } }>;
    posts: Array<{ channel: string; text: string; blocks: unknown[]; ts: string }>;
    /** Messages edited (chat.update); a ts in `deleted` answers message_not_found. */
    updates: Array<{ channel: string; ts: string; text: string }>;
    deleted: Set<string>;
    /** When set, every bot call answers `{ ok: false, error }` (e.g. token_revoked). */
    refuse: string | null;
    close(): Promise<void>;
}

export async function fake_slack(): Promise<FakeSlack> {
    const calls: FakeCall[] = [];
    const answers = new Map<string, Record<string, unknown>>();
    const state = {
        channels: [
            { id: 'C1DEPLOYS', name: 'deploys' },
            { id: 'C2GENERAL', name: 'general' },
            { id: 'G9SECRET', name: 'secret', is_private: true },
            { id: 'C3OLD', name: 'old', is_archived: true },
        ] as FakeSlack['channels'],
        invited: new Set<string>(),
        people: [
            { id: 'U1ELAN', name: 'elan', profile: { display_name: 'Elan', real_name: 'Elan Amir', email: 'elan@acme.test' } },
            { id: 'U2SAPAN', name: 'sapan', profile: { display_name: '', real_name: 'Sapan Shah', email: 'Sapan@acme.test' } },
            { id: 'U3MARIA', name: 'maria', profile: { display_name: 'Maria', email: 'maria@acme.test' } },
            { id: 'U8BOT', name: 'bot', is_bot: true, profile: {} },
            { id: 'U7GUEST', name: 'guest', is_restricted: true, is_ultra_restricted: true, profile: { display_name: 'Gus Guest', email: 'gus@partner.test' } },
            { id: 'U9GONE', name: 'gone', deleted: true, profile: {} },
        ] as FakeSlack['people'],
        posts: [] as FakeSlack['posts'],
        updates: [] as FakeSlack['updates'],
        deleted: new Set<string>(),
        refuse: null as string | null,
    };
    let ts = 1000;
    const server: Server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            const method = (req.url ?? '').replace(/^\/api\//, '');
            const params = Object.fromEntries(new URLSearchParams(body));
            const authorization = req.headers.authorization;
            calls.push({ method, params, authorization });
            const reply = (o: Record<string, unknown>) => res.setHeader('content-type', 'application/json').end(JSON.stringify(o));
            const answer = answers.get(method);
            if (answer) return reply(answer);
            const bot = authorization === `Bearer ${FAKE_TOKEN}`;
            if (bot && state.refuse && method !== 'oauth.v2.access') return reply({ ok: false, error: state.refuse });
            const visible = (c: FakeSlack['channels'][number]) => !c.is_private || state.invited.has(c.id);
            const page = <T,>(list: T[], key: string) => {
                const at = Number(params.cursor || 0);
                const next = at + 2 < list.length ? String(at + 2) : '';
                return reply({ ok: true, [key]: list.slice(at, at + 2), response_metadata: { next_cursor: next } });
            };
            switch (method) {
                case 'conversations.list':
                    return bot ? page(state.channels.filter((c) => visible(c) && !c.is_archived), 'channels') : reply({ ok: false, error: 'invalid_auth' });
                case 'users.list':
                    return bot ? page(state.people, 'members') : reply({ ok: false, error: 'invalid_auth' });
                case 'conversations.info': {
                    const c = state.channels.find((x) => x.id === params.channel && visible(x));
                    return reply(c ? { ok: true, channel: c } : { ok: false, error: 'channel_not_found' });
                }
                case 'users.info': {
                    const u = state.people.find((x) => x.id === params.user);
                    return reply(u ? { ok: true, user: u } : { ok: false, error: 'user_not_found' });
                }
                case 'users.lookupByEmail': {
                    const u = state.people.find((x) => !x.deleted && x.profile.email?.toLowerCase() === params.email?.toLowerCase());
                    return reply(u ? { ok: true, user: u } : { ok: false, error: 'users_not_found' });
                }
                case 'conversations.open':
                    return reply({ ok: true, channel: { id: `D_${params.users}` } });
                case 'chat.update': {
                    const known = state.posts.some((p) => p.channel === params.channel && p.ts === params.ts);
                    if (!known || state.deleted.has(params.ts!)) return reply({ ok: false, error: 'message_not_found' });
                    state.updates.push({ channel: params.channel!, ts: params.ts!, text: params.text! });
                    return reply({ ok: true, channel: params.channel, ts: params.ts });
                }
                case 'chat.postMessage': {
                    const t = `${++ts}.0001`;
                    state.posts.push({ channel: params.channel!, text: params.text!, blocks: JSON.parse(params.blocks ?? '[]'), ts: t });
                    return reply({ ok: true, channel: params.channel, ts: t });
                }
                case 'oauth.v2.access': {
                    const basic = `Basic ${Buffer.from('cid:csecret').toString('base64')}`;
                    if (authorization !== basic) return reply({ ok: false, error: 'invalid_client_id' });
                    if (params.code !== 'good') return reply({ ok: false, error: 'invalid_code' });
                    return reply({ ok: true, access_token: FAKE_TOKEN, token_type: 'bot', scope: 'chat:write,im:write', bot_user_id: 'UBOT', team: { id: 'T123', name: 'Acme Slack' } });
                }
                case 'auth.test':
                    return reply(bot ? { ok: true, url: 'https://acme.slack.com/', team_id: 'T123' } : { ok: false, error: 'invalid_auth' });
                case 'auth.revoke':
                    return reply(bot ? { ok: true, revoked: true } : { ok: false, error: 'invalid_auth' });
                default:
                    return reply({ ok: false, error: 'unknown_method' });
            }
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return Object.assign(state, { url: `http://127.0.0.1:${port}`, calls, answers, close: () => new Promise<void>((r) => server.close(() => r())) });
}

/**
 * Turns CliqHub's Slack app on, pointed at a fake Slack (with the fake link settings: its tokens are sealed under
 * `TOKEN_ENCRYPTION_KEY`, its callback is on `PUBLIC_APP_URL`).
 *
 * @returns A function that restores the previous values.
 */
export function use_slack_env(fake: FakeSlack): () => void {
    const keys = ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_API_URL'] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const restore_link = use_test_link_env();
    process.env.SLACK_CLIENT_ID = 'cid';
    process.env.SLACK_CLIENT_SECRET = 'csecret';
    process.env.SLACK_API_URL = fake.url;
    return () => {
        for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
        restore_link();
    };
}
