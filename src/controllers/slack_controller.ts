/**
 * CliqHub's Slack app (PLAN-cliqhub-slack-app.md step 1): connecting an org's Slack workspace. People only — a daemon
 * token can't connect or read it. The route policy checks the org (members read; `org.settings` connects and
 * disconnects).
 */
import type { Request, Response } from 'express';

import { BaseController } from './base_controller.js';
import { ApiError } from '../lib/api_error.js';
import { SlackCompleteInstallInput, SlackGetChannelsInput, SlackGetPeopleInput, SlackOrgInput } from '../schemas/slack_types.js';
import { SlackNotConnected, SlackService } from '../services/slack/slack.service.js';
import { SlackError } from '../services/slack/slack_api.js';
import { SlackInstallService } from '../services/slack/slack_install.service.js';

/** Channels per page of the picker. */
const PAGE = 1000;

export class SlackController extends BaseController {
    private person(req: Request): string {
        const user_id = req.auth?.user?.id?.trim();
        if (!user_id || req.auth?.auth_via === 'daemon_token') throw ApiError.unauthorized('A person connects Slack, with their own session');
        return user_id;
    }

    /** POST /v1/slack/get_install — the org's Slack connection (never the token). */
    async get_install(req: Request, res: Response): Promise<void> {
        this.person(req);
        const body = this.parse_body(SlackOrgInput, req);
        res.json({ ok: true, data: await SlackInstallService.get(body.org_id) });
    }

    /** POST /v1/slack/start_install — Slack's authorize URL, with a state bound to this person and org. */
    async start_install(req: Request, res: Response): Promise<void> {
        const user_id = this.person(req);
        const body = this.parse_body(SlackOrgInput, req);
        res.json({ ok: true, data: await SlackInstallService.start(body.org_id, user_id) });
    }

    /** POST /v1/slack/complete_install — Slack's answer, from the signed-in `/slack/connect` page. */
    async complete_install(req: Request, res: Response): Promise<void> {
        const user_id = this.person(req);
        const body = this.parse_body(SlackCompleteInstallInput, req);
        res.json({ ok: true, data: await SlackInstallService.complete(body.org_id, user_id, body.state, body.code) });
    }

    /**
     * POST /v1/slack/get_channels — the channels CliqHub's app can post in (public ones, and private ones it was invited
     * to), by name, in pages of 1000: `{ items: [{ id, name, is_private }], total, next_cursor }`. 409 `slack_not_connected`.
     */
    async get_channels(req: Request, res: Response): Promise<void> {
        this.person(req);
        const body = this.parse_body(SlackGetChannelsInput, req);
        let all;
        try {
            all = await SlackService.channels(body.org_id, body.refresh === true);
        } catch (err) {
            if (err instanceof SlackNotConnected) throw ApiError.conflict('Slack isn’t connected — an org admin connects it in Org settings › Slack', 'slack_not_connected');
            if (err instanceof SlackError || (err instanceof Error && err.name === 'TimeoutError')) throw new ApiError(502, 'Slack didn’t answer — try again', 'slack_unavailable');
            throw err;
        }
        const q = body.query?.toLowerCase();
        const matched = q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;
        const from = Math.max(0, Number(body.cursor ?? 0) || 0);
        const items = matched.slice(from, from + PAGE);
        res.json({ ok: true, data: { items, total: matched.length, next_cursor: from + PAGE < matched.length ? String(from + PAGE) : null } });
    }

    /**
     * POST /v1/slack/get_people — the people of the org's Slack (no guests, bots or deactivated people), by name, in
     * pages of 1000: `{ items: [{ id, name, real_name }], total, next_cursor }` — for picking your own Slack account
     * when your email doesn't match. Never their emails. 409 `slack_not_connected`.
     */
    async get_people(req: Request, res: Response): Promise<void> {
        this.person(req);
        const body = this.parse_body(SlackGetPeopleInput, req);
        let all;
        try {
            all = await SlackService.people(body.org_id, body.refresh === true);
        } catch (err) {
            if (err instanceof SlackNotConnected) throw ApiError.conflict('Slack isn’t connected — an org admin connects it in Org settings › Slack', 'slack_not_connected');
            if (err instanceof SlackError || (err instanceof Error && err.name === 'TimeoutError')) throw new ApiError(502, 'Slack didn’t answer — try again', 'slack_unavailable');
            throw err;
        }
        const q = body.query?.toLowerCase();
        const matched = (q ? all.filter((p) => p.name.toLowerCase().includes(q) || (p.real_name ?? '').toLowerCase().includes(q)) : all)
            .map((p) => ({ id: p.id, name: p.name, real_name: p.real_name }));
        const from = Math.max(0, Number(body.cursor ?? 0) || 0);
        res.json({ ok: true, data: { items: matched.slice(from, from + PAGE), total: matched.length, next_cursor: from + PAGE < matched.length ? String(from + PAGE) : null } });
    }

    /** POST /v1/slack/remove_install — disconnects: the token deleted, then revoked at Slack. */
    async remove_install(req: Request, res: Response): Promise<void> {
        const user_id = this.person(req);
        const body = this.parse_body(SlackOrgInput, req);
        res.json({ ok: true, data: await SlackInstallService.remove(body.org_id, user_id) });
    }
}
