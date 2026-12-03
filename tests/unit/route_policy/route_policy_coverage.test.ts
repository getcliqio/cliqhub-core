/**
 * Meta-tests: every mounted Core route has exactly one policy, and the
 * sensitive lists (public, daemon-callable, site-admin) only change on purpose.
 */
import { describe, it, expect } from 'vitest';
import express from 'express';

import { register_routes } from '../../../src/routes/index.js';
import { list_routes } from '../../../src/auth/route_policy/registry.js';
import { ROUTE_POLICY } from '../../../src/auth/route_policy/table.js';
import { check_route_policies } from '../../../src/middleware/enforce_route_policy.js';
import type { Container } from '../../../src/container.js';
import type { Policy } from '../../../src/auth/route_policy/policy.js';

/** Any controller, any method: routes only need handler functions to mount. */
function fake_container(): Container {
    const handler = () => undefined;
    const controller = new Proxy({}, {
        get: (_t, prop) => (prop === 'wrap' ? () => handler : handler),
    });
    return new Proxy({}, { get: () => controller }) as unknown as Container;
}

function mounted_routes(): string[] {
    const app = express();
    register_routes(app, fake_container());
    return list_routes(app);
}

describe('route policy coverage', () => {
    const routes = mounted_routes();

    it('mounts the full Core surface', () => {
        expect(routes.length).toBeGreaterThan(170);
    });

    it('no review, chat, supply-inputs, multipart-submit, Hug upload or answering route is mounted (PLAN-hug-requests §12, §17; getHugs cut-over)', () => {
        const gone = routes.filter((r) => /\/v1\/reviews\/|get_messages|send_message|stream_messages|claim_review|\/v1\/runs\/supply_inputs|\/v1\/artifacts\/submit|\/v1\/hugs\/upload|\/v1\/hugs\/respond|\/v1\/hug_bundles\/|remind/.test(r));
        expect(gone).toEqual([]);
        expect(routes).toEqual(expect.arrayContaining(['POST /v1/artifacts/upload', 'GET /v1/artifacts/download']));
    });

    it('every mounted route has a policy', () => {
        expect(check_route_policies(routes).missing).toEqual([]);
    });

    it('every policy belongs to a mounted route', () => {
        expect(check_route_policies(routes).stale).toEqual([]);
    });

    it('public routes are exactly these (change on purpose)', () => {
        const open = (p: Policy) => p.kind === 'public' || p.kind === 'bff_only' || p.kind === 'a2a_dispatch';
        const pub = Object.entries(ROUTE_POLICY)
            .filter(([, p]) => open(p) || (p.kind === 'by_body' && (open(p.when_present) || open(p.otherwise))))
            .map(([k, p]) => (p.kind === 'by_body'
                ? `by_body(${p.field} ? ${p.when_present.kind} : ${p.otherwise.kind}) ${k}`
                : `${p.kind} ${k}`)).sort();
        expect(pub).toMatchInlineSnapshot(`
          [
            "a2a_dispatch POST /a2a/o/:org/r/:slug/send",
            "bff_only POST /internal/auth/authenticate_user",
            "bff_only POST /internal/auth/revoke_session_token",
            "bff_only POST /internal/auth/signup",
            "by_body(body.email ? public : site_admin) POST /internal/users/reset_password",
            "by_body(body.reset_token ? public : signed_in) POST /internal/users/change_password",
            "public GET /a2a/o/:org/r/:slug/.well-known/agent-card.json",
            "public GET /v1/health",
            "public POST /v1/integrations/jira/disconnect_workspace",
            "public POST /v1/integrations/jira/get_workspaces",
            "public POST /v1/integrations/jira/register_workspace",
            "public POST /v1/integrations/jira/rotate_secret",
            "public POST /v1/invitations/accept",
            "public POST /v1/invitations/get_by_token",
            "public POST /v1/teams/get",
          ]
        `);
    });

    it('daemon-callable routes are exactly these (replaces the daemon allowlist)', () => {
        const daemon_callable = (p: (typeof ROUTE_POLICY)[string]): boolean =>
            p.kind === 'daemon_self' || p.kind === 'daemon_realm' || ('daemon' in p && Boolean(p.daemon))
            || (p.kind === 'by_body' && (daemon_callable(p.when_present) || daemon_callable(p.otherwise)));
        const daemon = Object.entries(ROUTE_POLICY)
            .filter(([, p]) => daemon_callable(p))
            .map(([k]) => k).sort();
        expect(daemon).toMatchInlineSnapshot(`
          [
            "POST /v1/artifacts/download",
            "POST /v1/artifacts/get_by_id",
            "POST /v1/artifacts/upload",
            "POST /v1/auth/acl",
            "POST /v1/auth/validate_token",
            "POST /v1/daemons/ack_command",
            "POST /v1/daemons/deregister",
            "POST /v1/daemons/heartbeat",
            "POST /v1/daemons/register",
            "POST /v1/daemons/register_teams",
            "POST /v1/events/submit",
            "POST /v1/hugs/close",
            "POST /v1/hugs/create",
            "POST /v1/hugs/get_by_id",
            "POST /v1/hugs/get_events",
            "POST /v1/hugs/reply",
            "POST /v1/hugs/update",
            "POST /v1/runs/append_logs",
            "POST /v1/runs/claim",
            "POST /v1/runs/complete",
            "POST /v1/runs/create",
            "POST /v1/runs/create_rdr",
            "POST /v1/runs/report_activity",
            "POST /v1/runs/report_telemetry",
            "POST /v1/runs/resume",
            "POST /v1/runs/update_status",
            "POST /v1/settings/get",
            "POST /v1/settings/get_by_key",
            "POST /v1/teams/download",
            "POST /v1/workspaces/remove",
          ]
        `);
    });

    it('site-admin routes never accept a daemon token for writes', () => {
        for (const [key, p] of Object.entries(ROUTE_POLICY)) {
            if (p.kind === 'site_admin' && p.daemon) {
                expect(key, key).toMatch(/\/settings\/get(_by_key)?$/);
            }
        }
    });
});
