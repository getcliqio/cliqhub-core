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
 * Two lines in all: the title, and about one full line of the event's text (Slack wraps by the window, so this is
 * approximate); the rest is a click away in CliqHub. A Hug's question is shown in full (it's what people answer).
 */
const MAX_LINE = 140;

/**
 * An event as a Slack message, kept tight: the title and its team (bold), then which org/realm it's about; then its
 * line; and a small line with the run and phase when not already said. The link back to CliqHub is in the text — a
 * run's name in the title opens the run; otherwise the title opens the event's page (a Hug's) — not a button: a
 * button sends Slack a click notice, which an app without an interactivity URL shows as a warning.
 */
export function slack_message(p: NotificationPayload): SlackMessage {
	const title = (typeof p.title === 'string' && p.title.trim()) || String(p.event ?? 'CliqHub');
	// A Hug's own message (to the people it asked) carries its id; an event about a Hug (a rule's) is drawn like any event.
	const is_hug = String(p.event ?? '').startsWith('hug.') && typeof p.hug_id === 'string' && p.hug_id !== '';
	let full = typeof p.message === 'string' ? p.message.trim() : '';
	// A Hug's line names who asks ("@cliq/hello-ask · run 3da3f1c7 asks for your input."): Slack's first line already
	// says the team and run, so here it's just "Asks for your input." (email and the inbox keep the whole line).
	const asked_by = is_hug && typeof p.asked_by === 'string' ? p.asked_by.trim() : '';
	if (asked_by && full.startsWith(`${asked_by} `)) {
		const rest = full.slice(asked_by.length + 1);
		full = rest.charAt(0).toUpperCase() + rest.slice(1);
	}
	const line = !is_hug && full.length > MAX_LINE ? `${full.slice(0, MAX_LINE - 1).trimEnd()}…` : full;
	const app = public_app_url();
	const url = typeof p.url === 'string' && p.url.startsWith(`${app}/`) && p.url !== `${app}/` ? p.url : null;
	const run = typeof p.run_name === 'string' && p.run_name.trim() ? p.run_name.trim() : null;
	// The title, with its link: on the run's name when the title names the run, else on the whole title.
	const titled = !url ? esc(title)
		: run && title.includes(run)
			? title.split(run).map(esc).join(`<${url}|${esc(run)}>`)
			: `<${url}|${esc(title)}>`;
	// The first line: the title, then the team and which org/realm it's about (one Slack workspace can serve several orgs).
	// A Hug's title says what it asks, often naming the team: it shows which run is waiting instead (else the team).
	const team_name = typeof p.team_slug === 'string' && p.team_slug.trim() && !title.includes(p.team_slug.trim()) ? p.team_slug.trim() : null;
	const hug_run = is_hug && run && !title.includes(run) ? run : null;
	const team = hug_run ?? team_name;
	const org_realm = typeof p.org_slug === 'string' && p.org_slug ? `${p.org_slug}${typeof p.realm_slug === 'string' && p.realm_slug ? `/${p.realm_slug}` : ''}` : null;
	// For a Hug, the team goes in the parentheses with the org/realm (the run's name took its place).
	const place = [hug_run ? team_name : null, org_realm].filter((x): x is string => Boolean(x)).join(' · ') || null;
	// An em space sets the org/realm a little apart (Slack collapses ordinary spaces; one line can't mix text sizes).
	const head = `*${titled}${team ? ` · ${esc(team)}` : ''}*${place ? `\u2003(${esc(place)})` : ''}`;
	// Under it, only what isn't already said: the run and phase.
	const where = [p.run_name, p.phase_name]
		.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && x.trim() !== team && !title.includes(x.trim()) && !line.includes(x.trim()));
	// A Hug: the title alone (the link to it); under it, small, which run, team and org/realm; then its line.
	if (is_hug) {
		const meta = [run, team_name, org_realm].filter((x): x is string => Boolean(x)).map(esc).join(' · ');
		const hug_blocks: unknown[] = [
			{ type: 'section', text: { type: 'mrkdwn', text: `*${titled}*` } },
			...(meta ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] }] : []),
			...(line ? [{ type: 'section', text: { type: 'mrkdwn', text: esc(line) } }] : []),
		];
		return { text: line ? `${title} — ${line}` : title, blocks: hug_blocks };
	}
	const blocks: unknown[] = [
		{ type: 'section', text: { type: 'mrkdwn', text: `${head}${line ? `\n${esc(line)}` : ''}` } },
		...(where.length ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: esc(where.join(' · ')) }] }] : []),
	];
	return { text: line ? `${title} — ${line}` : title, blocks };
}
