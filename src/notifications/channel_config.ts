import { z, type ZodTypeAny } from 'zod';

import { ApiError } from '../lib/api_error.js';
import {
	CHANNEL_PROVIDERS,
	is_channel_provider,
	type ChannelProvider,
} from './types.js';

// ---------------------------------------------------------------------------
// Legacy single-provider config schemas (backward compat)
// ---------------------------------------------------------------------------

/** A Slack channel the org's Slack app posts in (PLAN-cliqhub-slack-app.md; incoming webhooks are gone). */
const slack_config_schema = z.object({
	channel_id: z.string().regex(/^[CG][A-Z0-9]{2,}$/),
	name: z.string().optional(),
}).strict();

const email_config_schema = z.object({
	to: z.string().min(1),
}).strict();

const webhook_config_schema = z.object({
	url: z.string().url(),
	headers: z.record(z.string()).optional(),
	// Optional shared secret. When present, WebhookDeliverer signs each
	// POST with X-Cliq-Signature so the receiver can verify authenticity.
	// Slice 1.2 will migrate this into a dedicated column; for now it
	// rides in the JSON blob to keep the schema change minimal.
	secret: z.string().min(1).optional(),
}).strict();

const cliqhub_config_schema = z.object({}).strict();

export const CONFIG_SCHEMA_BY_PROVIDER: Record<ChannelProvider, ZodTypeAny> = {
	slack: slack_config_schema,
	email: email_config_schema,
	webhook: webhook_config_schema,
	cliqhub: cliqhub_config_schema,
};

// ---------------------------------------------------------------------------
// Destination schemas (v2 — multi-destination channels)
// ---------------------------------------------------------------------------

/**
 * A Slack channel, posted in through CliqHub's Slack app (PLAN-cliqhub-slack-app.md): picked from the org's Slack
 * workspace (`slack/get_channels`); `name` is kept current from Slack. Slack incoming webhooks are gone (2026-11-29).
 */
const slack_channel_destination = z.object({
	type: z.literal('slack_channel'),
	channel_id: z.string().regex(/^[CG][A-Z0-9]{2,}$/, 'A Slack channel id (C… or G…), as the Slack channel picker gives it'),
	name: z.string().min(1).max(200).optional().describe('The Slack channel\'s name (kept current from Slack)'),
});

/**
 * Email to `address`, or — on a personal channel — to the channel owner's
 * current account address (`account: true`), or — on a built-in channel — to
 * each of the channel's members at their account address (`members: true`).
 * Account and members addresses are resolved when sending.
 */
/**
 * A person's own Slack DMs from CliqHub's Slack app, in one org's Slack (PLAN-cliqhub-slack-app.md step 3): only on a
 * personal channel, only that org's events. Added with just `org_id` (matched by the person's account email in that
 * Slack) or with `user_id` (the account they picked); CliqHub fills in `team_id` and `name`.
 */
const slack_dm_destination = z.object({
	type: z.literal('slack_dm'),
	org_id: z.string().uuid(),
	user_id: z.string().regex(/^[UW][A-Z0-9]{2,}$/, 'A Slack person id (U…), as the Slack people picker gives it').optional(),
	team_id: z.string().optional(),
	name: z.string().max(200).optional(),
});

const email_destination = z.object({
	type: z.literal('email'),
	address: z.string().min(1).optional(),
	account: z.literal(true).optional().describe("Send to the channel owner's account email (personal channels)"),
	members: z.literal(true).optional().describe("Send to each member of the channel's org or realm (built-in channels only)"),
	org_id: z.string().uuid().optional().describe("On a person's own channel, an extra address's org: it gets only that org's events (required there)"),
});

const webhook_destination = z.object({
	type: z.literal('webhook'),
	url: z.string().url(),
	headers: z.record(z.string()).optional(),
	org_id: z.string().uuid().optional().describe("On a person's own channel, the webhook's org: it gets only that org's events (required there)"),
});

const http_destination = z.object({
	type: z.literal('http'),
	url: z.string().url(),
	method: z.enum(['POST', 'PUT']).optional().default('POST'),
	headers: z.record(z.string()).optional(),
	org_id: z.string().uuid().optional().describe("On a person's own channel, the destination's org: it gets only that org's events (required there)"),
});

const channel_ref_destination = z.object({
	type: z.literal('channel_ref'),
	name: z.string().min(1),
});

const cliqhub_destination = z.object({
	type: z.literal('cliqhub'),
});

export const destination_schema = z.discriminatedUnion('type', [
	slack_channel_destination,
	slack_dm_destination,
	email_destination,
	webhook_destination,
	http_destination,
	channel_ref_destination,
	cliqhub_destination,
]).superRefine((d, ctx) => {
	// An email destination names its address, the owner's account email, or the members — exactly one.
	if (d.type === 'email' && [Boolean(d.address), Boolean(d.account), Boolean(d.members)].filter(Boolean).length !== 1) {
		ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: 'Give one of address, account: true or members: true' });
	}
});

export type Destination = z.infer<typeof destination_schema>;

export const destinations_array_schema = z.array(destination_schema).min(1);

/** All recognized destination type strings. */
export const DESTINATION_TYPES = [
	'slack_channel', 'slack_dm', 'email', 'webhook', 'http', 'channel_ref', 'cliqhub',
] as const;
export type DestinationType = (typeof DESTINATION_TYPES)[number];

/**
 * Validate a destinations array. Throws `ApiError` on failure.
 */
export function parse_destinations(raw: unknown[]): Destination[] {
	const result = destinations_array_schema.safeParse(raw);
	if (result.success) return result.data;

	const messages = result.error.issues
		.map((i) => `${i.path.join('.') || 'destinations'}: ${i.message}`)
		.join('; ');
	throw ApiError.bad_request(`Invalid destinations: ${messages}`);
}

export function parse_channel_config(
	provider: string,
	config: Record<string, unknown>,
): Record<string, unknown> {
	if (!is_channel_provider(provider)) {
		throw ApiError.bad_request(
			`Unknown notification provider '${provider}'. `
			+ `Must be one of: ${CHANNEL_PROVIDERS.join(', ')}`,
		);
	}

	const schema = CONFIG_SCHEMA_BY_PROVIDER[provider];
	const result = schema.safeParse(config ?? {});
	if (result.success) {
		return result.data as Record<string, unknown>;
	}

	const messages = result.error.issues
		.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`)
		.join('; ');
	throw ApiError.bad_request(
		`Invalid config for provider '${provider}': ${messages}`,
	);
}

const SECRET_KEYS = new Set(['password', 'url']);

export function mask_channel_config(
	provider: ChannelProvider,
	config: Record<string, unknown>,
): Record<string, unknown> {
	const masked: Record<string, unknown> = { ...config };

	if (typeof masked.password === 'string' && masked.password.length > 0) {
		masked.password = '***';
	}

	if (provider === 'webhook' && typeof masked.url === 'string') {
		masked.url = mask_url(masked.url);
	}

	if (provider === 'webhook' && typeof masked.secret === 'string' && masked.secret.length > 0) {
		masked.secret = '***';
	}

	const headers = masked.headers;
	if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
		const out: Record<string, string> = {};
		for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
			if (typeof value !== 'string') continue;
			out[key] = SECRET_KEYS.has(key.toLowerCase()) || /token|secret|auth/i.test(key)
				? '***'
				: value;
		}
		masked.headers = out;
	}

	return masked;
}

function mask_url(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.origin}/***`;
	} catch {
		return '***';
	}
}
