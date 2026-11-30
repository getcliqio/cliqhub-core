/**
 * CliqHub's Slack app (PLAN-cliqhub-slack-app.md §3): connecting an org's Slack workspace.
 *
 *   POST /v1/slack/get_install       { org_id }                   org members
 *   POST /v1/slack/start_install     { org_id }                   org.settings
 *   POST /v1/slack/complete_install  { org_id, state, code? }     org.settings (the person who started it)
 *   POST /v1/slack/remove_install    { org_id }                   org.settings
 *   POST /v1/slack/get_channels      { org_id, query?, cursor?, refresh? }   org members (the Slack channel picker)
 *   POST /v1/slack/get_people        { org_id, query?, cursor?, refresh? }   org members (picking your own Slack account)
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

export const SlackGetChannelsInput = z.object({
    org_id: z.string().uuid(),
    /** Matches channel names (case-insensitive, anywhere in the name). */
    query: z.string().trim().max(100).optional(),
    /** From the previous page's `next_cursor`. */
    cursor: z.string().max(20).optional(),
    /** Read Slack again (Refresh from Slack) instead of the list kept for a few minutes. */
    refresh: z.boolean().optional(),
}).strict();
export type SlackGetChannelsInput = z.infer<typeof SlackGetChannelsInput>;

/** The same paging and search, for the workspace's people (matches a name or a real name). */
export const SlackGetPeopleInput = SlackGetChannelsInput;
