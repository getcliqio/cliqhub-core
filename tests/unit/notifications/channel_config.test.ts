import { describe, it, expect } from 'vitest';

import { ApiError } from '../../../src/lib/api_error.js';
import {
	mask_channel_config,
	parse_channel_config,
	destination_schema,
	destinations_array_schema,
	parse_destinations,
} from '../../../src/notifications/channel_config.js';

describe('parse_channel_config', () => {
	it('accepts valid slack config (a Slack channel through the app)', () => {
		const config = parse_channel_config('slack', {
			channel_id: 'C1DEPLOYS',
		});
		expect(config.channel_id).toBe('C1DEPLOYS');
		// Slack incoming webhooks are gone (PLAN-cliqhub-slack-app.md).
		expect(() => parse_channel_config('slack', { webhook_url: 'https://hooks.slack.com/services/T/B/X' })).toThrow(ApiError);
	});

	it('rejects slack without channel_id', () => {
		expect(() => parse_channel_config('slack', {})).toThrow(ApiError);
	});

	it('accepts valid email config (To only)', () => {
		expect(parse_channel_config('email', { to: 'ops@example.com' }).to).toBe('ops@example.com');
	});

	it('rejects email missing to, and Cc or Bcc (To only)', () => {
		expect(() => parse_channel_config('email', {})).toThrow(ApiError);
		expect(() => parse_channel_config('email', { to: 'ops@example.com', cc: 'a@b.c' })).toThrow(ApiError);
		expect(() => parse_channel_config('email', { to: 'ops@example.com', bcc: 'a@b.c' })).toThrow(ApiError);
	});

	it('rejects email smtp fields (Hub-owned transport)', () => {
		expect(() => parse_channel_config('email', {
			to: 'ops@example.com',
			smtp_host: 'smtp.example.com',
		})).toThrow(ApiError);
	});

	it('accepts webhook with headers', () => {
		const config = parse_channel_config('webhook', {
			url: 'https://example.com/hook',
			headers: { Authorization: 'Bearer x' },
		});
		expect(config.url).toBe('https://example.com/hook');
	});

	it('accepts empty cliqhub config', () => {
		expect(parse_channel_config('cliqhub', {})).toEqual({});
	});

	it('rejects unknown provider', () => {
		expect(() => parse_channel_config('pagerduty', {})).toThrow(/Unknown notification provider/);
	});

	it('rejects unknown keys (strict)', () => {
		expect(() => parse_channel_config('cliqhub', { extra: 1 })).toThrow(ApiError);
	});
});

describe('mask_channel_config', () => {
	it('masks email password when present', () => {
		const masked = mask_channel_config('email', {
			to: 'a@b.c',
			password: 'secret',
		});
		expect(masked.password).toBe('***');
		expect(masked.to).toBe('a@b.c');
	});
});


describe('destination_schema (v2)', () => {

	it('accepts a Slack channel destination; refuses a Slack webhook (gone)', () => {
		expect(destination_schema.safeParse({ type: 'slack_channel', channel_id: 'C1DEPLOYS', name: 'deploys' }).success).toBe(true);
		expect(destination_schema.safeParse({ type: 'slack', webhook_url: 'https://hooks.slack.com/services/T/B/X' }).success).toBe(false);
	});

	it('accepts email destination, To only: a Cc or Bcc sent is not kept', () => {
		const result = destination_schema.safeParse({
			type: 'email',
			address: 'ops@example.com',
			cc: 'lead@example.com',
			bcc: 'audit@example.com',
		});
		expect(result.success).toBe(true);
		expect(result.success && result.data).toEqual({ type: 'email', address: 'ops@example.com' });
	});

	it('accepts webhook destination', () => {
		const result = destination_schema.safeParse({
			type: 'webhook',
			url: 'https://example.com/hook',
			headers: { Authorization: 'Bearer x' },
		});
		expect(result.success).toBe(true);
	});

	it('accepts http destination', () => {
		const result = destination_schema.safeParse({
			type: 'http',
			url: 'https://api.example.com/notify',
			method: 'PUT',
		});
		expect(result.success).toBe(true);
	});

	it('refuses a jira destination (removed: never delivered; PLAN-gethugs-step8-cutover.md)', () => {
		const result = destination_schema.safeParse({
			type: 'jira',
			url: 'https://jira.example.com',
			project_key: 'OPS',
			issue_type: 'Task',
		});
		expect(result.success).toBe(false);
	});

	it('accepts channel_ref destination', () => {
		const result = destination_schema.safeParse({
			type: 'channel_ref',
			name: 'ops-team',
		});
		expect(result.success).toBe(true);
	});

	it('accepts cliqhub destination', () => {
		const result = destination_schema.safeParse({ type: 'cliqhub' });
		expect(result.success).toBe(true);
	});

	it('rejects unknown type', () => {
		const result = destination_schema.safeParse({ type: 'pagerduty' });
		expect(result.success).toBe(false);
	});

	it('rejects a Slack channel without a Slack channel id', () => {
		expect(destination_schema.safeParse({ type: 'slack_channel' }).success).toBe(false);
		expect(destination_schema.safeParse({ type: 'slack_channel', channel_id: '#deploys' }).success).toBe(false);
	});

	it('rejects email without address', () => {
		const result = destination_schema.safeParse({ type: 'email' });
		expect(result.success).toBe(false);
	});

	it('rejects jira without project_key', () => {
		const result = destination_schema.safeParse({
			type: 'jira',
			url: 'https://jira.example.com',
			issue_type: 'Task',
		});
		expect(result.success).toBe(false);
	});
});


describe('destinations_array_schema', () => {

	it('accepts array with one destination', () => {
		const result = destinations_array_schema.safeParse([
			{ type: 'cliqhub' },
		]);
		expect(result.success).toBe(true);
	});

	it('accepts mixed destination types', () => {
		const result = destinations_array_schema.safeParse([
			{ type: 'slack_channel', channel_id: 'C1DEPLOYS' },
			{ type: 'email', address: 'ops@co.com' },
			{ type: 'channel_ref', name: 'pager' },
		]);
		expect(result.success).toBe(true);
	});

	it('rejects empty array', () => {
		const result = destinations_array_schema.safeParse([]);
		expect(result.success).toBe(false);
	});
});


describe('parse_destinations', () => {

	it('validates and returns typed destinations', () => {
		const dests = parse_destinations([
			{ type: 'slack_channel', channel_id: 'C1DEPLOYS' },
		]);
		expect(dests).toHaveLength(1);
		expect(dests[0].type).toBe('slack_channel');
	});

	it('throws ApiError on invalid input', () => {
		expect(() => parse_destinations([{ type: 'bogus' }])).toThrow();
	});
});
