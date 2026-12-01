/**
 * Slack, through CliqHub's Slack app (PLAN-cliqhub-slack-app.md): a channel's `slack_channel` destination posts the
 * event in that Slack channel (step 2); a person's `slack_dm` sends it to their DM with the app, for that org's events
 * (step 3) — as the app, with the org's token. Slack incoming webhooks are gone (decided
 * 2026-11-29). The message is the same as CliqHub's email for the event: its title, its line, where it happened, and a
 * link back to CliqHub.
 */
import { AbstractChannelDeliverer, type DeliveryContext } from './abstract_channel_deliverer.js';
import type { NotificationPayload } from '../types.js';
import { public_app_url } from '../../config/env.js';
import { get_logger } from '../../lib/log.js';
import { SlackNotConnected, SlackService, type SlackMessage } from '../../services/slack/slack.service.js';
import { SlackError } from '../../services/slack/slack_api.js';

import { with_event_link } from '../event_link.js';

const log = get_logger('notify.slack');

export class SlackDeliverer extends AbstractChannelDeliverer {
	readonly provider = 'slack';

	/** @throws when Slack isn't connected or refuses the post (the delivery counts as failed). */
	async deliver(config: Record<string, unknown>, payload: NotificationPayload, context?: DeliveryContext): Promise<void> {
		// A person's Slack DMs (step 3): in one org's Slack — the fan-out passes only that org's events.
		if (typeof config.user_id === 'string' && typeof config.org_id === 'string') {
			try {
				await SlackService.send(config.org_id, { user_id: config.user_id }, slack_message(await with_event_link(payload)), hug_of(payload));
			} catch (err) {
				const why = err instanceof SlackNotConnected ? 'Slack is not connected' : err instanceof SlackError ? `Slack: ${err.error}` : 'Slack didn’t answer';
				log.warn('slack_dm_failed', { org_id: config.org_id, event: payload.event, error: why });
				throw new Error(why);
			}
			return;
		}
		const channel_id = typeof config.channel_id === 'string' ? config.channel_id : '';
		if (!channel_id) {
			log.warn('slack_destination_without_channel');
			return;
		}
		const org_id = await org_of(context?.channel_id ?? null, payload.realm_id ?? null);
		if (!org_id) throw new Error('Slack: no org for this channel');
		try {
			await SlackService.send(org_id, { channel_id }, slack_message(await with_event_link(payload)), hug_of(payload));
		} catch (err) {
			const why = err instanceof SlackNotConnected ? 'Slack is not connected' : err instanceof SlackError ? `Slack: ${err.error}` : 'Slack didn’t answer';
			log.warn('slack_post_failed', { org_id, channel: channel_id, event: payload.event, error: why });
			throw new Error(why);
		}
	}
}

/** A Hug's event: which Hug, so its Slack messages are kept and edited (PLAN-cliqhub-slack-app.md step 4). */
function hug_of(p: NotificationPayload): { hug_id: string; event: string } | undefined {
	const event = String(p.event ?? '');
	return event.startsWith('hug.') && typeof p.hug_id === 'string' && p.hug_id ? { hug_id: p.hug_id, event } : undefined;
}

/** The org whose Slack posts it: the channel's (its own org, or its realm's), else the event's realm's. */
async function org_of(channel_id: string | null, realm_id: string | null): Promise<string | null> {
	const { get_sequelize } = await import('../../db/sequelize.js');
	const { QueryTypes } = await import('sequelize');
	const [row] = await get_sequelize().query<{ org_id: string | null }>(
		`SELECT COALESCE(c.org_id, r.org_id, er.org_id) AS org_id
		 FROM (SELECT 1) one
		 LEFT JOIN cliq.notification_channels c ON c.id = :channel_id
		 LEFT JOIN cliq.realms r ON r.id = c.realm_id
		 LEFT JOIN cliq.realms er ON er.id = :realm_id`,
		{ replacements: { channel_id, realm_id }, type: QueryTypes.SELECT },
	);
	return row?.org_id ? String(row.org_id) : null;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Two lines in all: the title, and about one line of the event's text beside the button (Slack wraps by the window, so
 * this is approximate); the rest is a click away in CliqHub. A Hug's question is shown in full (it's what people answer).
 */
const MAX_LINE = 70;

/**
 * An event as a Slack message, kept tight: the title (bold) and its team, then its line, with the button back to CliqHub
 * beside them, with the org / realm on the first line; and a small line with the run and phase when not already said.
 */
export function slack_message(p: NotificationPayload): SlackMessage {
	const title = (typeof p.title === 'string' && p.title.trim()) || String(p.event ?? 'CliqHub');
	const full = typeof p.message === 'string' ? p.message.trim() : '';
	const is_hug = String(p.event ?? '').startsWith('hug.');
	const line = !is_hug && full.length > MAX_LINE ? `${full.slice(0, MAX_LINE - 1).trimEnd()}…` : full;
	// The first line: the title, then the team and which org / realm it's about (one Slack workspace can serve several
	// orgs); a run's event names its run in the title already.
	const team = typeof p.team_slug === 'string' && p.team_slug.trim() && !title.includes(p.team_slug.trim()) ? p.team_slug.trim() : null;
	const place = typeof p.org_slug === 'string' && p.org_slug ? `${p.org_slug}${typeof p.realm_slug === 'string' && p.realm_slug ? `/${p.realm_slug}` : ''}` : null;
	// An em space sets the org/realm a little apart (Slack collapses ordinary spaces; one line can't mix text sizes).
	const head = `*${esc(title)}${team ? ` · ${esc(team)}` : ''}*${place ? `\u2003(${esc(place)})` : ''}`;
	// Under it, only what isn't already said: the run and phase.
	const where = [p.run_name, p.phase_name]
		.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !title.includes(x.trim()) && !line.includes(x.trim()));
	const app = public_app_url();
	const url = typeof p.url === 'string' && p.url.startsWith(`${app}/`) ? p.url : `${app}/`;
	const label = typeof p.url_label === 'string' && p.url_label.trim() && url !== `${app}/` ? p.url_label.trim() : 'Open CliqHub';
	const blocks: unknown[] = [
		{
			type: 'section',
			text: { type: 'mrkdwn', text: `${head}${line ? `\n${esc(line)}` : ''}` },
			accessory: { type: 'button', text: { type: 'plain_text', text: label }, url },
		},
		...(where.length ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: esc(where.join(' · ')) }] }] : []),
	];
	return { text: line ? `${title} — ${line}` : title, blocks };
}
