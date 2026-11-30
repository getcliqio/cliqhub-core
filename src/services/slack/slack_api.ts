/**
 * A small client for Slack's Web API, for CliqHub's Slack app (PLAN-cliqhub-slack-app.md; copied from getHugs' and owned
 * here — cliq doesn't depend on getHugs code): fetch only, no SDK. Calls are form-encoded POSTs to
 * `<slack url>/api/<method>`; Slack answers `{ ok: true, … }` or `{ ok: false, error }`. A 429 is waited out (up to 3
 * times), as Slack's Retry-After says (up to 30 s each). Tokens never reach a log or an error message.
 */

/** Slack refused a call: `error` is Slack's code (`invalid_auth`, `channel_not_found`, …). */
export class SlackError extends Error {
    constructor(
        readonly method: string,
        readonly error: string,
    ) {
        super(`Slack ${method}: ${error}`);
    }
    /** Slack no longer accepts the token: the app was removed or the token revoked. */
    get token_refused(): boolean {
        return ['invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'not_authed', 'team_access_not_granted', 'missing_scope'].includes(this.error);
    }
}

/**
 * What CliqHub's app asks Slack for (PLAN-cliqhub-slack-app.md §2): post in channels (public ones without joining) and
 * DM people, list the channels (private ones it's invited to) and people — never read messages, history or files, never
 * act as anyone.
 */
export const SLACK_SCOPES = ['chat:write', 'chat:write.public', 'im:write', 'channels:read', 'groups:read', 'users:read', 'users:read.email'] as const;

export interface SlackOAuthAccess {
    access_token: string;
    scope: string;
    bot_user_id: string;
    team: { id: string; name: string };
}

const MAX_RETRY_WAIT_S = 30;
const MAX_RETRIES = 3;

export class SlackApi {
    constructor(
        private readonly url: string,
        private readonly opts: { timeout_ms?: number } = {},
    ) {}

    /** Slack's authorize page for installing the app. */
    authorize_url(p: { client_id: string; redirect_uri: string; state: string }): string {
        const u = new URL('/oauth/v2/authorize', this.url);
        u.searchParams.set('client_id', p.client_id);
        u.searchParams.set('scope', SLACK_SCOPES.join(','));
        u.searchParams.set('redirect_uri', p.redirect_uri);
        u.searchParams.set('state', p.state);
        return u.toString();
    }

    /** Exchanges an install's code for the bot token (the client's credentials go as HTTP basic auth). */
    async oauth_access(p: { client_id: string; client_secret: string; code: string; redirect_uri: string }): Promise<SlackOAuthAccess> {
        const basic = Buffer.from(`${encodeURIComponent(p.client_id)}:${encodeURIComponent(p.client_secret)}`).toString('base64');
        const r = await this.call('oauth.v2.access', { code: p.code, redirect_uri: p.redirect_uri }, { authorization: `Basic ${basic}` });
        const team = r.team as { id?: unknown; name?: unknown } | undefined;
        if (typeof r.access_token !== 'string' || typeof r.bot_user_id !== 'string' || typeof team?.id !== 'string') {
            throw new SlackError('oauth.v2.access', 'unexpected_response');
        }
        return { access_token: r.access_token, scope: String(r.scope ?? ''), bot_user_id: r.bot_user_id, team: { id: team.id, name: String(team.name ?? team.id) } };
    }

    /** The token's Slack workspace: its address (`https://acme.slack.com/`). */
    async auth_test(token: string): Promise<{ url: string | null; team_id: string }> {
        const r = await this.call('auth.test', {}, bearer(token));
        return { url: typeof r.url === 'string' ? r.url : null, team_id: String(r.team_id ?? '') };
    }

    /** Revokes the token at Slack (disconnecting). */
    async auth_revoke(token: string): Promise<void> {
        await this.call('auth.revoke', {}, bearer(token));
    }

    /** One page of the channels the app can post in: public ones, and private ones it was invited to (not archived). */
    async conversations_list(token: string, cursor?: string): Promise<{ items: SlackChannel[]; next: string | null }> {
        const r = await this.call('conversations.list', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) }, bearer(token));
        const items = ((r.channels as unknown[]) ?? []).flatMap((c) => {
            const x = c as { id?: unknown; name?: unknown; is_private?: unknown; is_archived?: unknown };
            return typeof x.id === 'string' && typeof x.name === 'string' && x.is_archived !== true ? [{ id: x.id, name: x.name, is_private: x.is_private === true }] : [];
        });
        return { items, next: next_cursor(r) };
    }

    /** One page of the workspace's people (bots, guests and deactivated people left out). */
    async users_list(token: string, cursor?: string): Promise<{ items: SlackPerson[]; next: string | null }> {
        const r = await this.call('users.list', { limit: '1000', ...(cursor ? { cursor } : {}) }, bearer(token));
        const items = ((r.members as unknown[]) ?? []).map(to_person).filter((p): p is SlackPerson => p !== null);
        return { items, next: next_cursor(r) };
    }

    /** One person, or null if they don't exist, are deactivated, a guest, or a bot. */
    async users_info(token: string, user: string): Promise<SlackPerson | null> {
        try {
            const r = await this.call('users.info', { user }, bearer(token));
            return to_person(r.user);
        } catch (err) {
            if (err instanceof SlackError && ['user_not_found', 'invalid_user'].includes(err.error)) return null;
            throw err;
        }
    }

    /** The person with this email address in the workspace, or null. */
    async users_lookup_by_email(token: string, email: string): Promise<SlackPerson | null> {
        try {
            const r = await this.call('users.lookupByEmail', { email }, bearer(token));
            return to_person(r.user);
        } catch (err) {
            if (err instanceof SlackError && err.error === 'users_not_found') return null;
            throw err;
        }
    }

    /** The DM channel with a person (opened if needed). */
    async conversations_open(token: string, user: string): Promise<string> {
        const r = await this.call('conversations.open', { users: user }, bearer(token));
        const id = (r.channel as { id?: unknown } | undefined)?.id;
        if (typeof id !== 'string') throw new SlackError('conversations.open', 'unexpected_response');
        return id;
    }

    /** Posts a message; returns where it went and its id (`ts`), to edit it later. */
    async chat_post_message(token: string, channel: string, message: { text: string; blocks: unknown[] }): Promise<{ channel: string; ts: string }> {
        const r = await this.call('chat.postMessage', { channel, text: message.text, blocks: JSON.stringify(message.blocks), unfurl_links: 'false', unfurl_media: 'false' }, bearer(token));
        if (typeof r.ts !== 'string') throw new SlackError('chat.postMessage', 'unexpected_response');
        return { channel: typeof r.channel === 'string' ? r.channel : channel, ts: r.ts };
    }

    /** Edits a message the app posted; false when it's gone (deleted, or the channel is). */
    async chat_update(token: string, channel: string, ts: string, message: { text: string; blocks: unknown[] }): Promise<boolean> {
        try {
            await this.call('chat.update', { channel, ts, text: message.text, blocks: JSON.stringify(message.blocks) }, bearer(token));
            return true;
        } catch (err) {
            if (err instanceof SlackError && ['message_not_found', 'channel_not_found', 'cant_update_message', 'is_archived'].includes(err.error)) return false;
            throw err;
        }
    }

    /** One Web API call; `{ ok: false }` throws a SlackError. */
    async call(method: string, params: Record<string, string>, headers: Record<string, string>, retries = 0): Promise<Record<string, unknown>> {
        const res = await fetch(`${this.url}/api/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', ...headers },
            body: new URLSearchParams(params).toString(),
            signal: AbortSignal.timeout(this.opts.timeout_ms ?? 10_000),
        });
        if (res.status === 429 && retries < MAX_RETRIES) {
            const wait = Math.min(Number(res.headers.get('retry-after') ?? 1) || 1, MAX_RETRY_WAIT_S);
            await new Promise((r) => setTimeout(r, wait * 1000));
            return this.call(method, params, headers, retries + 1);
        }
        if (res.status === 429) throw new SlackError(method, 'ratelimited');
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) throw new SlackError(method, `http_${res.status}`);
        if (body.ok !== true) throw new SlackError(method, typeof body.error === 'string' ? body.error : 'unknown_error');
        return body;
    }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A Slack channel the app can post in. */
export interface SlackChannel {
    id: string;
    name: string;
    is_private: boolean;
}

/** A person in the Slack workspace. */
export interface SlackPerson {
    id: string;
    /** As Slack shows them: the display name, else the real name, else the handle. */
    name: string;
    real_name: string | null;
    email: string | null;
}

function next_cursor(r: Record<string, unknown>): string | null {
    const c = (r.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
    return typeof c === 'string' && c !== '' ? c : null;
}

function to_person(u: unknown): SlackPerson | null {
    const x = u as { id?: unknown; name?: unknown; deleted?: unknown; is_bot?: unknown; is_restricted?: unknown; is_ultra_restricted?: unknown; real_name?: unknown; profile?: { display_name?: unknown; real_name?: unknown; email?: unknown } } | null;
    if (typeof x?.id !== 'string' || x.deleted === true || x.is_bot === true || x.id === 'USLACKBOT') return null;
    // Guests (single- and multi-channel) are usually outside the company, and Slack limits who can message them.
    if (x.is_restricted === true || x.is_ultra_restricted === true) return null;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
    const real_name = str(x.profile?.real_name) ?? str(x.real_name);
    return { id: x.id, name: str(x.profile?.display_name) ?? real_name ?? str(x.name) ?? x.id, real_name, email: str(x.profile?.email)?.toLowerCase() ?? null };
}
