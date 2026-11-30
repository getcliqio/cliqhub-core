/**
 * CliqHub's Slack app (PLAN-cliqhub-slack-app.md step 1): connecting an org's Slack workspace. People only — a daemon
 * token can't connect or read it. The route policy checks the org (members read; `org.settings` connects and
 * disconnects).
 */
import type { Request, Response } from 'express';

import { BaseController } from './base_controller.js';
import { ApiError } from '../lib/api_error.js';
import { SlackCompleteInstallInput, SlackOrgInput } from '../schemas/slack_types.js';
import { SlackInstallService } from '../services/slack/slack_install.service.js';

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

    /** POST /v1/slack/remove_install — disconnects: the token deleted, then revoked at Slack. */
    async remove_install(req: Request, res: Response): Promise<void> {
        const user_id = this.person(req);
        const body = this.parse_body(SlackOrgInput, req);
        res.json({ ok: true, data: await SlackInstallService.remove(body.org_id, user_id) });
    }
}
