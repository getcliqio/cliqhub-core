export interface EnvConfig {
    port: number;
    database_url: string;
    jwt_secret: string;
    jwt_expires_in: string;
    packages_path: string;
    storage_backend: 'local' | 'r2';
    s3_endpoint: string;
    s3_teams_bucket: string;
    s3_artifacts_bucket: string;
    s3_access_key_id: string;
    s3_secret_access_key: string;
    allowed_origins: string[];
    node_env: string;
    rate_limit_public_rpm: number;
    rate_limit_auth_rpm: number;
    rate_limit_window_ms: number;
    /** Brevo API key (`BREVO_API_KEY`, `xkeysib-…`); used when SMTP is not set up. */
    brevo_api_key?: string;
    /** SMTP login (`SMTP_USER`; Brevo shows it under SMTP & API, e.g. `8a1b2c001@smtp-brevo.com`). Set → email goes over SMTP. */
    smtp_user?: string;
    /** SMTP password (`SMTP_PASS`; Brevo's SMTP key `xsmtpsib-…`). */
    smtp_pass?: string;
    /** SMTP server (`SMTP_HOST`, default Brevo's relay) and port (`SMTP_PORT`, default 587). */
    smtp_host?: string;
    smtp_port?: number;
    /** Sender address for all email (`EMAIL_FROM_ADDRESS`). */
    email_from_address?: string;
    /** Sender display name (`EMAIL_FROM_NAME`). */
    email_from_name?: string;
}

export const RESERVED_SCOPES = ['local', 'prebuilt', 'cliq', 'admin'];
export const RESERVED_SLUGS = new Set([
    'local', 'prebuilt', 'cliq', 'admin', 'api', 'bff',
    'new', 'settings', 'login', 'signup', 'logout',
]);
export const PROTECTED_USERNAMES = ['cliq', 'admin'];
export const SLUG_PATTERN = /^[a-z][a-z0-9-]*$/;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_SLUG_LENGTH = 2;
export const MAX_SLUG_LENGTH = 64;

const TOKEN_KEY_BYTES = 32;

/**
 * Parses `TOKEN_ENCRYPTION_KEY`: 32 bytes written as 64 hex characters or as
 * base64 / base64url.
 *
 * @throws Error when the value does not decode to exactly 32 bytes.
 */
export function parse_token_encryption_key(raw: string): Buffer {
    const value = raw.trim();
    const key = /^[0-9a-fA-F]{64}$/.test(value)
        ? Buffer.from(value, 'hex')
        : Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (key.length !== TOKEN_KEY_BYTES) {
        throw new Error(`TOKEN_ENCRYPTION_KEY must be ${TOKEN_KEY_BYTES} bytes (64 hex characters or base64)`);
    }
    return key;
}

/**
 * The key that encrypts stored link tokens (lib/secure_token.ts), read from
 * `TOKEN_ENCRYPTION_KEY` on each call.
 *
 * @throws Error when the variable is missing or malformed.
 */
export function token_encryption_key(): Buffer {
    const raw = process.env.TOKEN_ENCRYPTION_KEY;
    if (!raw) throw new Error('Missing required env var: TOKEN_ENCRYPTION_KEY');
    return parse_token_encryption_key(raw);
}

/**
 * Base URL of the web app (`PUBLIC_APP_URL`, no trailing slash), read on each call.
 *
 * @throws Error when the variable is missing or not an http(s) URL.
 */
export function public_app_url(): string {
    const raw = process.env.PUBLIC_APP_URL?.trim();
    if (!raw) throw new Error('Missing required env var: PUBLIC_APP_URL');
    if (!/^https?:\/\/[^\s]+$/.test(raw)) throw new Error('PUBLIC_APP_URL must be an http(s) URL');
    return raw.replace(/\/+$/, '');
}

/** getHugs, where every org's Hugs live (PLAN-gethugs-integration.md): its API, its web app and cliqhub's partner token. */
export interface GethugsConfig {
    /** `GETHUGS_URL`: the getHugs API origin, no trailing slash (e.g. https://api.gethugs.ai). */
    url: string;
    /** `GETHUGS_PARTNER_TOKEN`: cliqhub's partner service token (`hugs_svc_…`). Only ever in `.env`; never logged. */
    token: string;
    /** `GETHUGS_APP_URL`: the getHugs web app's origin, where a Hug's page is (`<app_url>/hugs/<id>`), e.g. https://app.gethugs.ai. */
    app_url: string;
}

/**
 * getHugs' settings, read on each call. Required: a CliqHub without getHugs can't ask anyone (`load_env` checks them at
 * start).
 *
 * @throws Error when one is missing, a URL isn't an http(s) origin, or the token isn't a service token.
 */
export function gethugs_config(): GethugsConfig {
    const url = process.env.GETHUGS_URL?.trim();
    const token = process.env.GETHUGS_PARTNER_TOKEN?.trim();
    const app_url = process.env.GETHUGS_APP_URL?.trim();
    if (!url || !token || !app_url) throw new Error('Missing required env var: GETHUGS_URL, GETHUGS_PARTNER_TOKEN and GETHUGS_APP_URL are all required');
    if (!/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(url)) throw new Error('GETHUGS_URL must be an http(s) origin, e.g. https://api.gethugs.ai');
    if (!token.startsWith('hugs_svc_')) throw new Error('GETHUGS_PARTNER_TOKEN must be a getHugs service token (hugs_svc_…)');
    if (!/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(app_url)) throw new Error('GETHUGS_APP_URL must be an http(s) origin, e.g. https://app.gethugs.ai');
    return { url: url.replace(/\/+$/, ''), token, app_url: app_url.replace(/\/+$/, '') };
}

/** CliqHub's Slack app (PLAN-cliqhub-slack-app.md): its credentials, and Slack's address (a fake one in tests). */
export interface SlackAppConfig {
    client_id: string;
    client_secret: string;
    url: string;
}

/**
 * CliqHub's Slack app, or null when this CliqHub has none (`SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` unset): then
 * Org settings › Slack says Slack isn't available. Its bot tokens are sealed under `TOKEN_ENCRYPTION_KEY`. Read on each
 * call.
 *
 * @throws Error when only one of the two is set, or `SLACK_API_URL` isn't an http(s) origin.
 */
export function slack_app_config(): SlackAppConfig | null {
    const client_id = process.env.SLACK_CLIENT_ID?.trim();
    const client_secret = process.env.SLACK_CLIENT_SECRET?.trim();
    if (!client_id && !client_secret) return null;
    if (!client_id || !client_secret) throw new Error('SLACK_CLIENT_ID and SLACK_CLIENT_SECRET go together: set both, or neither');
    const url = process.env.SLACK_API_URL?.trim() || 'https://slack.com';
    if (!/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(url)) throw new Error('SLACK_API_URL must be an http(s) origin, e.g. https://slack.com');
    return { client_id, client_secret, url: url.replace(/\/+$/, '') };
}

export function load_env(): EnvConfig {
    const required = (key: string): string => {
        const val = process.env[key];
        if (!val) throw new Error(`Missing required env var: ${key}`);
        return val;
    };

    const node_env = process.env.NODE_ENV || 'development';
    // Link tokens are encrypted at rest and every email link points at the web
    // app: production must have both; elsewhere a set value must be valid.
    if (node_env === 'production' || process.env.TOKEN_ENCRYPTION_KEY) token_encryption_key();
    if (node_env === 'production' || process.env.PUBLIC_APP_URL) public_app_url();
    // Every org asks through getHugs (PLAN-gethugs-step8-cutover.md decision 9).
    gethugs_config();
    // A Slack app is optional; half of one is a mistake, and its tokens need the encryption key.
    if (slack_app_config()) token_encryption_key();

    return {
        port: parseInt(process.env.PORT || '4000', 10),
        database_url: required('DATABASE_URL'),
        jwt_secret: process.env.JWT_SECRET || 'dev-only-secret-not-for-production',
        jwt_expires_in: process.env.JWT_EXPIRES_IN || '12h',
        packages_path: process.env.PACKAGES_PATH || './data/packages',
        storage_backend: (process.env.STORAGE_BACKEND || 'local') as 'local' | 'r2',
        s3_endpoint: process.env.S3_ENDPOINT || '',
        s3_teams_bucket: process.env.S3_TEAMS_BUCKET || 'cliqhub-packages',
        s3_artifacts_bucket: process.env.S3_ARTIFACTS_BUCKET || 'cliq-artifacts',
        s3_access_key_id: process.env.S3_ACCESS_KEY_ID || '',
        s3_secret_access_key: process.env.S3_SECRET_ACCESS_KEY || '',
        allowed_origins: (process.env.ALLOWED_ORIGINS || '')
            .split(',').map(s => s.trim()).filter(Boolean),
        node_env,
        rate_limit_public_rpm: parseInt(process.env.RATE_LIMIT_PUBLIC_RPM || '30', 10),
        rate_limit_auth_rpm: parseInt(process.env.RATE_LIMIT_AUTH_RPM || '120', 10),
        rate_limit_window_ms: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
        brevo_api_key: process.env.BREVO_API_KEY || undefined,
        smtp_user: process.env.SMTP_USER || undefined,
        smtp_pass: process.env.SMTP_PASS || undefined,
        smtp_host: process.env.SMTP_HOST || undefined,
        smtp_port: process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : undefined,
        email_from_address: process.env.EMAIL_FROM_ADDRESS || undefined,
        email_from_name: process.env.EMAIL_FROM_NAME || undefined,
    };
}
