/**
 * CliqHub's Slack app routes (PLAN-cliqhub-slack-app.md §3).
 *
 * POST /v1/slack/get_install
 * POST /v1/slack/start_install
 * POST /v1/slack/complete_install
 * POST /v1/slack/remove_install
 * POST /v1/slack/get_channels
 * POST /v1/slack/get_people
 */
import type { Router } from 'express';
import { SlackController } from '../../controllers/slack_controller.js';

/** Mount `/v1/slack/*`. */
export function register_slack_routes(router: Router): void {
    const slack = new SlackController();
    router.post('/slack/get_install', slack.wrap(slack.get_install));
    router.post('/slack/start_install', slack.wrap(slack.start_install));
    router.post('/slack/complete_install', slack.wrap(slack.complete_install));
    router.post('/slack/remove_install', slack.wrap(slack.remove_install));
    router.post('/slack/get_channels', slack.wrap(slack.get_channels));
    router.post('/slack/get_people', slack.wrap(slack.get_people));
}
