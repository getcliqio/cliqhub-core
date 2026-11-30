/** The Slack app manifest for self-hosted CliqHub asks for exactly what the code asks Slack for (PLAN-cliqhub-slack-app.md §2, §5). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { SLACK_SCOPES } from '../../../src/services/slack/slack_api.js';

describe('deploy/slack-app-manifest.json', () => {
    it('its bot scopes are the app’s scopes; Slack returns to /slack/callback', () => {
        const manifest = JSON.parse(readFileSync(new URL('../../../deploy/slack-app-manifest.json', import.meta.url), 'utf8'));
        expect(manifest.oauth_config.scopes.bot).toEqual([...SLACK_SCOPES]);
        expect(manifest.oauth_config.redirect_urls).toEqual(['https://YOUR-CLIQHUB-ADDRESS/slack/callback']);
        expect(manifest.display_information.name).toBe('CliqHub');
    });
});
