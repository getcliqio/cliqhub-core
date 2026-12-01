/** A notification as a Slack message, kept tight: title and line with the button beside them; no repeats; long lines cut. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TEST_PUBLIC_APP_URL, use_test_link_env } from '../../helpers/link_env.js';
import { slack_message } from '../../../src/notifications/deliverers/slack_deliverer.js';

type Block = { type: string; text?: { text: string }; accessory?: { type: string; text: { text: string }; url: string }; elements?: Array<{ text: string }> };

describe('slack_message', () => {
	let restore: () => void = () => {};
	beforeEach(() => { restore = use_test_link_env(); });
	afterEach(() => restore());

	it('the title and line with the button beside them — no row of its own; the run named once', () => {
		const url = `${TEST_PUBLIC_APP_URL}/o/acme/realms/prod/runs/r1`;
		const m = slack_message({ event: 'run.failed', title: 'Run failed · fleet-crimson-wren', message: 'Phase ask failed', run_name: 'fleet-crimson-wren', url, url_label: 'Open the run' });
		const blocks = m.blocks as Block[];
		expect(blocks.map((b) => b.type)).toEqual(['section']);
		expect(blocks[0]!.text!.text).toBe('*Run failed · fleet-crimson-wren*\nPhase ask failed');
		expect(blocks[0]!.accessory).toMatchObject({ type: 'button', text: { text: 'Open the run' }, url });
	});

	it('the team and the org / realm on the first line; under it only what isn\'t already said', () => {
		const m = slack_message({ event: 'run.failed', title: 'Run failed · quiet-heron', message: 'boom', team_slug: '@acme/kyc', run_name: 'quiet-heron', phase_name: 'review', org_slug: 'measureone', realm_slug: 'prod' });
		expect((m.blocks as Block[])[0]!.text!.text).toBe('*Run failed · quiet-heron · @acme/kyc*\u2003(measureone/prod)\nboom');
		const context = (m.blocks as Block[]).find((b) => b.type === 'context')!;
		expect(context.elements![0]!.text).toBe('review');
		// An org-wide event: just the org, on the first line; nothing under it.
		const org = slack_message({ event: 'invite.accepted', title: 'Invite accepted', org_slug: 'measureone' });
		expect((org.blocks as Block[])[0]!.text!.text).toBe('*Invite accepted*\u2003(measureone)');
		expect((org.blocks as Block[]).some((b) => b.type === 'context')).toBe(false);
	});

	it('a long line is cut to about one line under the title, with the full text a click away; a Hug\'s question is kept whole', () => {
		const m = slack_message({ event: 'run.failed', title: 'Run failed', message: 'x'.repeat(1000) });
		const text = (m.blocks as Block[])[0]!.text!.text;
		expect(text.length).toBeLessThan(100);
		expect(text.endsWith('…')).toBe(true);
		const q = 'Who should we greet? '.repeat(12).trim();
		expect((slack_message({ event: 'hug.asked', title: 'Hug asked: Hello', message: q }).blocks as Block[])[0]!.text!.text).toBe(`*Hug asked: Hello*\n${q}`);
	});
});
