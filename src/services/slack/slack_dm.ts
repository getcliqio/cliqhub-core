/**
 * A person's Slack DMs from CliqHub's Slack app (PLAN-cliqhub-slack-app.md step 3): a `slack_dm` destination on their
 * own (personal) channel, in one org's Slack — a Slack person id belongs to one Slack workspace, and an org's events go
 * only to its own Slack. Saving resolves each one:
 *
 * - only on a personal channel, for an org the person is an active member of, whose Slack is connected;
 * - no `user_id`: the person with the channel owner's account email in that Slack (409 `slack_email_unmatched` when
 *   none — they pick their account instead, from `slack/get_people`);
 * - a `user_id`: checked in that Slack (not a guest, bot or deactivated person);
 * - `team_id` and `name` filled in; one per org. A DM already resolved (re-saved with the rest) isn't looked up again.
 */
import { QueryTypes } from 'sequelize';

import { get_sequelize } from '../../db/sequelize.js';
import { ApiError } from '../../lib/api_error.js';
import { SlackNotConnected, SlackService } from './slack.service.js';

type Dm = { type: 'slack_dm'; org_id?: unknown; user_id?: unknown; team_id?: unknown; name?: unknown };

/** The destinations with each Slack DM resolved (see the module comment). */
export async function resolve_slack_dms(destinations: unknown[], owner_id: string | null): Promise<unknown[]> {
    const dms = destinations.filter((d): d is Dm => (d as { type?: unknown })?.type === 'slack_dm');
    if (!dms.length) return destinations;
    if (!owner_id) throw new ApiError(422, 'Slack DMs are a person’s own — add them to your own Notifications; a shared channel posts in a Slack channel', 'invalid_params');
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const d of destinations) {
        if ((d as { type?: unknown })?.type !== 'slack_dm') { out.push(d); continue; }
        const dm = d as Dm;
        const org_id = String(dm.org_id ?? '');
        if (seen.has(org_id)) continue;
        seen.add(org_id);
        out.push(await resolve_one(dm, org_id, owner_id));
    }
    return out;
}

async function resolve_one(dm: Dm, org_id: string, owner_id: string): Promise<Record<string, unknown>> {
    const team_id = await SlackService.team_id(org_id);
    // Already resolved for this workspace: kept as it is (the rest of the list is being saved).
    if (typeof dm.user_id === 'string' && dm.team_id === team_id && typeof dm.name === 'string' && team_id) {
        return { type: 'slack_dm', org_id, user_id: dm.user_id, team_id, name: dm.name };
    }
    const [member] = await get_sequelize().query<{ email: string }>(
        `SELECT u.email FROM cliq.org_members m JOIN cliq.users u ON u.id = m.user_id
         WHERE m.org_id = :org_id AND m.user_id = :owner_id AND m.status = 'active' AND m.deleted_at IS NULL`,
        { replacements: { org_id, owner_id }, type: QueryTypes.SELECT },
    );
    if (!member) throw new ApiError(422, 'You can add Slack DMs only for an org you’re a member of', 'invalid_params');
    if (!team_id) throw ApiError.conflict('This org hasn’t connected Slack — an org admin connects it in Org settings › Slack', 'slack_not_connected');
    try {
        const person = typeof dm.user_id === 'string'
            ? await SlackService.person(org_id, dm.user_id)
            : await SlackService.person_by_email(org_id, member.email);
        if (!person) {
            if (typeof dm.user_id === 'string') throw new ApiError(422, 'That Slack account can’t get messages from CliqHub (a guest, a bot, or deactivated) — pick another', 'invalid_params');
            throw ApiError.conflict(`No one in this org’s Slack has your email (${member.email}) — pick your Slack account`, 'slack_email_unmatched');
        }
        return { type: 'slack_dm', org_id, user_id: person.id, team_id, name: person.name };
    } catch (err) {
        if (err instanceof SlackNotConnected) throw ApiError.conflict('This org’s Slack isn’t connected — an org admin connects it in Org settings › Slack', 'slack_not_connected');
        throw err;
    }
}
