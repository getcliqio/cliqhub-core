/**
 * CliqHub's Slack app (PLAN-cliqhub-slack-app.md §3): connecting an org's Slack workspace.
 *
 *   POST /v1/slack/get_install       { org_id }                   org members
 *   POST /v1/slack/start_install     { org_id }                   org.settings
 *   POST /v1/slack/complete_install  { org_id, state, code? }     org.settings (the person who started it)
 *   POST /v1/slack/remove_install    { org_id }                   org.settings
 */
import { z } from 'zod';

export const SlackOrgInput = z.object({ org_id: z.string().uuid() }).strict();
export type SlackOrgInput = z.infer<typeof SlackOrgInput>;

export const SlackCompleteInstallInput = z.object({
    org_id: z.string().uuid(),
    /** The state Slack sent back. */
    state: z.string().min(1).max(200),
    /** Slack's code; absent when the person declined in Slack. */
    code: z.string().min(1).max(500).optional(),
}).strict();
export type SlackCompleteInstallInput = z.infer<typeof SlackCompleteInstallInput>;
