/**
 * Idempotent Hub (`cliq` schema) upgrades for local / e2e / Railway DBs.
 */

import { migrate_slack } from '../../services/slack/slack_install.service.js';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { get_logger } from '../../lib/log.js';
import { migrate_hub_integer_pks_to_uuid } from './migrate_hub_uuid_pks.js';
import { migrate_remaining_integer_pks_to_uuid } from './migrate_remaining_int_pks.js';
import { migrate_hub_remint_legacy_uuids } from './migrate_hub_remint_uuids.js';
import { migrate_identity_lifecycle } from './migrate_identity_lifecycle.js';
import { migrate_gethugs_sync } from '../../services/gethugs_sync.js';
import { migrate_hug_assistant_setting } from '../../services/hug_assistant_setting.js';
import { migrate_run_history } from '../../services/run_history.schema.js';
import { migrate_schedules } from '../../services/schedule.schema.js';

const log = get_logger('boot');

const REGISTRY_TABLES = [
    'users',
    'orgs',
    'org_members',
    'scopes',
    'scope_members',
    'teams',
    'team_versions',
    'team_tags',
    'settings',
    'tokens',
    'audit_log',
    'download_log',
    'drafts',
    'org_roles',
    'org_agent_settings',
    'account_agent_settings',
    'account_invites',
    'realm_invites',
    // NOTE: realm_agent_settings is handled separately below — renamed to
    // user_realm_agent_settings to avoid conflict with store's cliq.realm_agent_settings.
] as const;

/**
 * Move all registry tables from `public` to the `cliq` schema.
 * Idempotent: each table is only moved if it still lives in `public`
 * and does not yet exist in `cliq`.  Must be called BEFORE sequelize.sync()
 * so that sync finds the tables in their final location and does not recreate
 * empty copies in `cliq`.
 */
export async function move_registry_to_cliq_schema(sequelize: Sequelize): Promise<void> {
    // Runs before migrate_store, so the target schema may not exist yet.
    await sequelize.query('CREATE SCHEMA IF NOT EXISTS cliq');
    await merge_public_rows_into_empty_cliq_tables(sequelize);

    for (const tbl of REGISTRY_TABLES) {
        const in_public = await table_exists(sequelize, 'public', tbl);
        const in_cliq = await table_exists(sequelize, 'cliq', tbl);
        if (in_public && !in_cliq) {
            await sequelize.query(`ALTER TABLE public."${tbl}" SET SCHEMA cliq`);
        }
    }

    // Hub registry's realm_agent_settings (per-user per-realm) must be renamed to
    // user_realm_agent_settings to avoid collision with the store's cliq.realm_agent_settings
    // (per-realm, different schema — no user_id column).
    // Handle all possible states across multiple boots:
    const hub_ras_in_public = await table_exists(sequelize, 'public', 'realm_agent_settings');
    const old_renamed_in_public = await table_exists(sequelize, 'public', 'user_realm_agent_settings');
    const renamed_in_cliq = await table_exists(sequelize, 'cliq', 'user_realm_agent_settings');

    if (!renamed_in_cliq) {
        if (hub_ras_in_public && !old_renamed_in_public) {
            await sequelize.query(`ALTER TABLE public."realm_agent_settings" RENAME TO "user_realm_agent_settings"`);
        }
        if (hub_ras_in_public || old_renamed_in_public) {
            // Rename indexes that conflict with store's cliq.realm_agent_settings indexes.
            await sequelize.query(`ALTER INDEX IF EXISTS public."realm_agent_settings_pkey" RENAME TO "user_realm_agent_settings_pkey"`);
            await sequelize.query(`ALTER INDEX IF EXISTS public."realm_agent_settings_realm_idx" RENAME TO "user_realm_agent_settings_realm_idx"`);
            await sequelize.query(`ALTER INDEX IF EXISTS public."realm_agent_settings_user_realm_idx" RENAME TO "user_realm_agent_settings_user_realm_idx"`);
            await sequelize.query(`ALTER TABLE public."user_realm_agent_settings" SET SCHEMA cliq`);
        }
    } else if (hub_ras_in_public || old_renamed_in_public) {
        // cliq already has it (created by sync or a previous boot); drop public remnants.
        if (hub_ras_in_public) {
            await sequelize.query(`DROP TABLE IF EXISTS public."realm_agent_settings" CASCADE`);
        }
        if (old_renamed_in_public) {
            await sequelize.query(`DROP TABLE IF EXISTS public."user_realm_agent_settings" CASCADE`);
        }
    }

    // ── Post-migration cleanup: no-op — daemon catalog tables are dropped
    // eagerly above before the registry tables move in.
}

// Parents before children so FK checks pass while copying.
const MERGE_ORDER = [
    'users',
    'orgs',
    'org_roles',
    'org_members',
    'scopes',
    'scope_members',
    'teams',
    'team_versions',
    'team_tags',
    'settings',
    'tokens',
    'audit_log',
    'download_log',
    'drafts',
    'org_agent_settings',
    'account_agent_settings',
    'account_invites',
    'realm_invites',
] as const;

/**
 * A registry table that exists in both schemas, empty in `cliq` and populated
 * in `public`, is the result of `sync()` creating the cliq copy before the move
 * ran. Copy the rows into the cliq table (keeping its current shape and
 * constraints) and drop the public copy. A table with rows on both sides is
 * left alone. All-or-nothing: one transaction.
 */
async function merge_public_rows_into_empty_cliq_tables(sequelize: Sequelize): Promise<void> {
    await sequelize.transaction(async (transaction) => {
        const merged: string[] = [];
        for (const tbl of MERGE_ORDER) {
            if (!(await table_exists(sequelize, 'public', tbl))) continue;
            if (!(await table_exists(sequelize, 'cliq', tbl))) continue;
            const public_rows = await count_rows(sequelize, 'public', tbl, transaction);
            const cliq_rows = await count_rows(sequelize, 'cliq', tbl, transaction);
            if (cliq_rows > 0) {
                if (public_rows > 0) {
                    log.warn('registry_table_in_both_schemas', { table: tbl, public_rows, cliq_rows });
                }
                continue;
            }
            if (public_rows > 0) {
                const columns = await shared_columns(sequelize, tbl, transaction);
                const col_list = columns.map((c) => `"${c}"`).join(', ');
                await sequelize.query(
                    `INSERT INTO cliq."${tbl}" (${col_list}) SELECT ${col_list} FROM public."${tbl}"`,
                    { transaction },
                );
            }
            merged.push(tbl);
            log.info('registry_table_merged', { table: tbl, rows: public_rows });
        }
        for (const tbl of merged) {
            await sequelize.query(`DROP TABLE public."${tbl}" CASCADE`, { transaction });
        }
    });
}

async function count_rows(
    sequelize: Sequelize,
    schema: string,
    table: string,
    transaction?: Transaction,
): Promise<number> {
    const rows = await sequelize.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM "${schema}"."${table}"`,
        { type: QueryTypes.SELECT, transaction },
    );
    return Number(rows[0]?.n ?? 0);
}

async function shared_columns(
    sequelize: Sequelize,
    table: string,
    transaction: Transaction,
): Promise<string[]> {
    const rows = await sequelize.query<{ column_name: string }>(
        `SELECT c.column_name FROM information_schema.columns c
         WHERE c.table_schema = 'cliq' AND c.table_name = :table
           AND EXISTS (
               SELECT 1 FROM information_schema.columns p
               WHERE p.table_schema = 'public' AND p.table_name = :table
                 AND p.column_name = c.column_name
           )
         ORDER BY c.ordinal_position`,
        { replacements: { table }, type: QueryTypes.SELECT, transaction },
    );
    return rows.map((r) => r.column_name);
}

async function table_exists(
    sequelize: Sequelize,
    schema: string,
    table: string,
): Promise<boolean> {
    const rows = await sequelize.query<{ exists: boolean }>(
        `SELECT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = :schema AND table_name = :table
        ) AS exists`,
        { replacements: { schema, table }, type: QueryTypes.SELECT },
    );
    return Boolean(rows[0]?.exists);
}

export async function migrate_hub_schema(sequelize: Sequelize): Promise<void> {
    // Convert legacy integer PKs → UUID before any CREATE that references users/orgs.
    await migrate_hub_integer_pks_to_uuid(sequelize);
    // Remaining SERIAL/int PKs (notification_*, run_logs, …) → random UUID.
    await migrate_remaining_integer_pks_to_uuid(sequelize);
    // Remint deterministic hub_legacy_uuid(n) values → gen_random_uuid().
    await migrate_hub_remint_legacy_uuids(sequelize);
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS tokens (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL DEFAULT '',
            token_hash TEXT NOT NULL,
            token_prefix TEXT,
            permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
            last_used_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMPTZ
        )
    `);

    // JIRA plugin slice 1.6: capability scopes on API tokens.
    // Empty array = legacy full-power token (backward compat).
    // Non-empty = least-privilege: enforced by require_token_scope
    // middleware on Forge-facing routes (dispatch, read:realms).
    await sequelize.query(`
        ALTER TABLE tokens
        ADD COLUMN IF NOT EXISTS "scopes" JSONB NOT NULL DEFAULT '[]'::jsonb
    `);

    await sequelize.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tokens_token_hash_uidx ON tokens (token_hash)
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS tokens_token_prefix_idx ON tokens (token_prefix)
        WHERE token_prefix IS NOT NULL
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS tokens_user_id_type_idx ON tokens (user_id, type)
    `);

    if (await table_exists(sequelize, 'public', 'api_tokens')) {
        await sequelize.query(`
            INSERT INTO tokens (
                id, type, user_id, name, token_hash, token_prefix,
                permissions, last_used_at, created_at, revoked_at
            )
            SELECT
                'migrated-pat-' || a.id::text,
                'user',
                a.user_id,
                a.name,
                a.token_hash,
                a.token_prefix,
                COALESCE(a.permissions, '{}'::jsonb),
                a.last_used_at,
                a.created_at,
                NULL
            FROM api_tokens a
            WHERE NOT EXISTS (
                SELECT 1 FROM tokens t WHERE t.id = 'migrated-pat-' || a.id::text
            )
        `);
    }

    if (await table_exists(sequelize, 'cliq', 'realm_tokens')) {
        await sequelize.query(`
            INSERT INTO tokens (
                id, type, user_id, name, token_hash, token_prefix,
                permissions, last_used_at, created_at, revoked_at
            )
            SELECT
                r.id,
                'realm',
                CASE
                    WHEN r.created_by ~ '^[0-9]+$'
                    THEN ('00000000-0000-4000-8000-' || lpad(to_hex(r.created_by::bigint), 12, '0'))::uuid
                    ELSE r.created_by::uuid
                END,
                r.name,
                r.token_hash,
                NULL,
                CASE
                    WHEN COALESCE(r.permissions, '{}'::jsonb) = '{}'::jsonb
                        OR (r.permissions->'domains'->'realms') IS NULL
                    THEN jsonb_build_object(
                        'domains', jsonb_build_object('realms', jsonb_build_array(r.realm_id)),
                        'access', COALESCE(r.permissions->'access', '{}'::jsonb)
                    )
                    ELSE r.permissions
                END,
                NULL,
                to_timestamp(r.created_at / 1000.0),
                CASE WHEN r.revoked_at IS NULL THEN NULL
                     ELSE to_timestamp(r.revoked_at / 1000.0)
                END
            FROM cliq.realm_tokens r
            WHERE EXISTS (
                SELECT 1 FROM users u
                WHERE u.id::text = r.created_by
                   OR (
                        r.created_by ~ '^[0-9]+$'
                        AND u.id = ('00000000-0000-4000-8000-' || lpad(to_hex(r.created_by::bigint), 12, '0'))::uuid
                   )
            )
            AND NOT EXISTS (
                SELECT 1 FROM tokens t WHERE t.id = r.id
            )
        `);
    }

    // Hard cutover: only user | realm remain. No aliases.
    await sequelize.query(`
        UPDATE tokens SET type = 'realm' WHERE type IN ('daemon', 'realm_token')
    `);
    await sequelize.query(`
        UPDATE tokens SET type = 'user' WHERE type IN ('personal', 'pat', 'api')
    `);
    // Fail loudly if anything else remains (forces a conscious migration for unknown types).
    const leftover = await sequelize.query<{ type: string; n: string }>(
        `SELECT type, COUNT(*)::text AS n FROM tokens
         WHERE type NOT IN ('user', 'realm')
         GROUP BY type`,
        { type: QueryTypes.SELECT },
    );
    if (leftover.length > 0) {
        const detail = leftover.map((r) => `${r.type}=${r.n}`).join(', ');
        throw new Error(`tokens.type migration incomplete; unexpected types: ${detail}`);
    }

    // Legacy tables superseded by public.tokens — drop after copy.
    await sequelize.query(`DROP TABLE IF EXISTS api_tokens`);
    await sequelize.query(`DROP TABLE IF EXISTS cliq.realm_tokens`);

    await sequelize.query(`
        ALTER TABLE orgs
        ADD COLUMN IF NOT EXISTS default_scope_id UUID
    `);

    // Org-level mesh / A2A defaults (Svantic provider settings, auto-enable).
    await sequelize.query(`
        ALTER TABLE orgs
        ADD COLUMN IF NOT EXISTS mesh_active_provider_id TEXT
    `);
    await sequelize.query(`
        ALTER TABLE orgs
        ADD COLUMN IF NOT EXISTS mesh_providers JSONB NOT NULL DEFAULT '{}'::jsonb
    `);
    await sequelize.query(`
        ALTER TABLE orgs
        ADD COLUMN IF NOT EXISTS mesh_auto_enable_a2a_on_realm_create BOOLEAN NOT NULL DEFAULT FALSE
    `);

    // Account-owned realms: personal default on user; orgs no longer parent realms.
    await sequelize.query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS default_realm_id TEXT
    `);
    await sequelize.query(`
        ALTER TABLE orgs
        DROP COLUMN IF EXISTS default_realm_id
    `);

    // Account invites: pending email invites join an existing Account (no new Account on accept).
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS account_invites (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
            email TEXT NOT NULL,
            invited_by UUID NOT NULL REFERENCES users(id),
            token_hash TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL DEFAULT 'member',
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,
            accepted_at TIMESTAMPTZ,
            accepted_user_id UUID REFERENCES users(id)
        )
    `);
    await sequelize.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS account_invites_pending_org_email_uidx
        ON account_invites (org_id, lower(email))
        WHERE status = 'pending'
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS account_invites_org_id_idx
        ON account_invites (org_id)
    `);

    // Realm invites: pending email invites join an existing realm (no new account on accept).
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS realm_invites (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            realm_id TEXT NOT NULL,
            email TEXT NOT NULL,
            invited_by UUID NOT NULL REFERENCES users(id),
            token_hash TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL DEFAULT 'member',
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,
            accepted_at TIMESTAMPTZ,
            accepted_user_id UUID REFERENCES users(id)
        )
    `);
    await sequelize.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS realm_invites_pending_realm_email_uidx
        ON realm_invites (realm_id, lower(email))
        WHERE status = 'pending'
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS realm_invites_realm_id_idx
        ON realm_invites (realm_id)
    `);

    // ── Org-as-account: roles + org-scoped agent settings ─────────────

    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS org_roles (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            permissions TEXT[] NOT NULL DEFAULT '{}',
            is_system BOOLEAN NOT NULL DEFAULT FALSE,
            is_default BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await sequelize.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS org_roles_org_slug_uidx
        ON org_roles (org_id, slug)
    `);

    await sequelize.query(`
        ALTER TABLE org_members
        ADD COLUMN IF NOT EXISTS role_id UUID REFERENCES org_roles(id)
    `);

    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS org_agent_settings (
            org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
            agent_name TEXT NOT NULL,
            setting_key TEXT NOT NULL,
            value TEXT NOT NULL DEFAULT '',
            updated_by UUID REFERENCES users(id),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (org_id, agent_name, setting_key)
        )
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS org_agent_settings_org_idx
        ON org_agent_settings (org_id)
    `);

    // Account-level agent settings: per-user defaults for each agent's
    // configurable settings (API keys, endpoints, etc.). Composite PK
    // so the same user can have many settings across many agents but
    // never duplicates for a single (agent, key) pair.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS account_agent_settings (
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            agent_name TEXT NOT NULL,
            setting_key TEXT NOT NULL,
            value TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, agent_name, setting_key)
        )
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS account_agent_settings_user_idx
        ON account_agent_settings (user_id)
    `);

    // Per-user per-realm agent settings — snapshot copies from account_agent_settings
    // that a realm can diverge freely. Named user_realm_agent_settings to avoid
    // collision with store's realm_agent_settings (per-realm, no user_id).
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS user_realm_agent_settings (
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            realm_id TEXT NOT NULL,
            agent_name TEXT NOT NULL,
            setting_key TEXT NOT NULL,
            value TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, realm_id, agent_name, setting_key)
        )
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS user_realm_agent_settings_user_realm_idx
        ON user_realm_agent_settings (user_id, realm_id)
    `);
    await sequelize.query(`
        CREATE INDEX IF NOT EXISTS user_realm_agent_settings_realm_idx
        ON user_realm_agent_settings (realm_id)
    `);

    // Per-user preferences — general-purpose JSON bag for UI settings,
    // alert toggles, etc. Defaults to empty object.
    await sequelize.query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}'
    `);

    await sequelize.query(`
        DO $$ BEGIN
            IF EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'cliq' AND table_name = 'runs'
            ) THEN
                ALTER TABLE cliq.runs ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES cliq.orgs(id) ON DELETE SET NULL;
                UPDATE cliq.runs SET org_id = r.org_id FROM cliq.realms r
                    WHERE cliq.runs.realm_id = r.id AND cliq.runs.org_id IS NULL;
                IF NOT EXISTS (
                    SELECT 1 FROM pg_indexes
                    WHERE schemaname = 'cliq' AND indexname = 'runs_org_id_run_name_uidx'
                ) THEN
                    BEGIN
                        CREATE UNIQUE INDEX runs_org_id_run_name_uidx
                            ON cliq.runs (org_id, run_name)
                            WHERE org_id IS NOT NULL AND run_name IS NOT NULL;
                    EXCEPTION WHEN unique_violation THEN
                        NULL;
                    END;
                END IF;
            END IF;
        END $$
    `);
    // Audit history outlives the admin who wrote it: the old association made
    // audit_log.admin_id cascade on user delete. Drop it (idempotent).
    await sequelize.query('ALTER TABLE IF EXISTS cliq.audit_log DROP CONSTRAINT IF EXISTS audit_log_admin_id_fkey');

    // User / org status and soft delete, pending memberships, tracked invite and
    // password links, system notification rows, email delivery log.
    await migrate_identity_lifecycle(sequelize);

    // Every org's Hugs live in getHugs (PLAN-gethugs-step8-cutover.md decision 1): the per-org switch is gone.
    await sequelize.query('ALTER TABLE cliq.orgs DROP COLUMN IF EXISTS hugs_provider');
    // The org's HUG Assistant setting (PLAN-cliq-hug-assistant.md): its own column, not an agent's settings.
    await migrate_hug_assistant_setting(sequelize);
    // A run's own history (PLAN-resources-not-events.md step 4): written by its operations, not read from events.
    await migrate_run_history(sequelize);
    // Scheduled runs (PLAN-scheduled-runs.md).
    await migrate_schedules(sequelize);

    // Marks and links for the getHugs reconcile (PLAN-gethugs-step2-provisioning.md sub-step 2).
    await migrate_gethugs_sync(sequelize);
    // CliqHub's Slack app (PLAN-cliqhub-slack-app.md): an org's install and install handshakes.
    await migrate_slack(sequelize);

    await align_org_with_realm(sequelize);
    await wire_scope_foreign_keys(sequelize);
    await drop_public_schema(sequelize);
}

/** child table, column, ON DELETE — as declared on the registry models. */
const SCOPE_INBOUND_FKS = [
    ['scope_members', 'scope_id', 'CASCADE'],
    ['orgs', 'default_scope_id', 'SET NULL'],
] as const;

/**
 * Scopes that were dropped and recreated lost their inbound FKs, leaving
 * memberships and org defaults pointing at scope ids that no longer exist.
 * Repoints dangling org defaults to the org's scope, drops dangling
 * memberships, then restores the FKs so `cliq.scopes` cannot be dropped
 * out from under them again.
 */
async function wire_scope_foreign_keys(sequelize: Sequelize): Promise<void> {
    if (!(await table_exists(sequelize, 'cliq', 'scopes'))) return;
    const [, repointed] = await sequelize.query(`
        UPDATE cliq.orgs AS o
           SET default_scope_id = (SELECT s.id FROM cliq.scopes s WHERE s.org_id = o.id ORDER BY s.created_at LIMIT 1)
         WHERE o.default_scope_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM cliq.scopes s WHERE s.id = o.default_scope_id)
    `);
    const [, dropped] = await sequelize.query(`
        DELETE FROM cliq.scope_members AS sm
         WHERE NOT EXISTS (SELECT 1 FROM cliq.scopes s WHERE s.id = sm.scope_id)
    `);
    const defaults_repointed = (repointed as { rowCount?: number } | undefined)?.rowCount ?? 0;
    const memberships_dropped = (dropped as { rowCount?: number } | undefined)?.rowCount ?? 0;
    if (defaults_repointed > 0 || memberships_dropped > 0) {
        log.info('dangling_scope_refs_repaired', { defaults_repointed, memberships_dropped });
    }

    for (const [child, column, on_delete] of SCOPE_INBOUND_FKS) {
        if (!(await table_exists(sequelize, 'cliq', child))) continue;
        const existing = await sequelize.query<{ n: number }>(`
            SELECT count(*)::int AS n
              FROM pg_constraint c
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
             WHERE c.contype = 'f'
               AND c.conrelid = 'cliq.${child}'::regclass
               AND c.confrelid = 'cliq.scopes'::regclass
               AND a.attname = :column`,
            { type: QueryTypes.SELECT, replacements: { column } },
        );
        if ((existing[0]?.n ?? 0) > 0) continue;
        await sequelize.query(`
            ALTER TABLE cliq."${child}"
              ADD CONSTRAINT "${child}_${column}_fkey"
              FOREIGN KEY ("${column}") REFERENCES cliq.scopes(id)
              ON UPDATE CASCADE ON DELETE ${on_delete}
        `);
        log.info('scope_fk_restored', { table: child, column });
    }
}

/** Realm-scoped rows whose `org_id` must equal their realm's org. */
const REALM_SCOPED_TABLES = ['in_app_notifications', 'team_runs', 'hugs'] as const;

/**
 * The realm's org is the tenancy source of truth. Rows written before a realm
 * moved org (personal `default` realms → account orgs) kept the old org and
 * showed up under the wrong org in inbox, runs and Hug lists.
 */
async function align_org_with_realm(sequelize: Sequelize): Promise<void> {
    for (const tbl of REALM_SCOPED_TABLES) {
        if (!(await table_exists(sequelize, 'cliq', tbl))) continue;
        const [, meta] = await sequelize.query(`
            UPDATE cliq."${tbl}" AS t
               SET org_id = re.org_id
              FROM cliq.realms AS re
             WHERE re.id::text = t.realm_id::text
               AND re.org_id IS NOT NULL
               AND t.org_id::text IS DISTINCT FROM re.org_id::text
        `);
        const updated = (meta as { rowCount?: number } | undefined)?.rowCount ?? 0;
        if (updated > 0) log.info('org_aligned_with_realm', { table: tbl, rows: updated });
    }
}

/** Leftovers of the public → cliq move that nothing reads any more. */
const OBSOLETE_PUBLIC_TABLES = ['_hub_uuid_remint_map', 'chat_messages'] as const;

/**
 * The Hub lives only in `cliq`. Drops the obsolete public tables (only when
 * empty — rows are kept and logged, never lost), moves pgcrypto into `cliq`,
 * then drops `public` once nothing is left in it.
 */
async function drop_public_schema(sequelize: Sequelize): Promise<void> {
    const present = await sequelize.query(
        `SELECT 1 FROM pg_namespace WHERE nspname = 'public'`,
        { type: QueryTypes.SELECT },
    );
    if (present.length === 0) return;

    for (const tbl of OBSOLETE_PUBLIC_TABLES) {
        if (!(await table_exists(sequelize, 'public', tbl))) continue;
        const rows = await count_rows(sequelize, 'public', tbl);
        if (rows > 0) {
            log.warn('public_table_kept', { table: tbl, rows });
            continue;
        }
        await sequelize.query(`DROP TABLE public."${tbl}"`);
        log.info('public_table_dropped', { table: tbl });
    }

    // Moving an extension needs its owner. Where pgcrypto was created by another role (e.g. a
    // superuser on a dev database), it stays in `public` — it works there — and boot carries on.
    await sequelize.query(`
        DO $$
        BEGIN
            IF EXISTS (
                SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                WHERE e.extname = 'pgcrypto' AND n.nspname = 'public'
            ) THEN
                ALTER EXTENSION pgcrypto SET SCHEMA cliq;
            END IF;
        EXCEPTION WHEN insufficient_privilege THEN
            RAISE NOTICE 'pgcrypto left in public: not its owner';
        END $$
    `);
    const [moved] = await sequelize.query<{ moved: boolean }>(`
        SELECT NOT EXISTS (
            SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
            WHERE e.extname = 'pgcrypto' AND n.nspname = 'public'
        ) AS moved
    `, { type: QueryTypes.SELECT });
    if (moved && !moved.moved) log.warn('pgcrypto_kept_in_public', { reason: 'the database role is not the extension owner' });

    const [left] = await sequelize.query<{ n: string }>(
        `SELECT ((SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace)
               + (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace)
               + (SELECT count(*) FROM pg_type WHERE typnamespace = 'public'::regnamespace))::text AS n`,
        { type: QueryTypes.SELECT },
    );
    const objects = Number(left?.n ?? 0);
    if (objects > 0) {
        log.warn('public_schema_kept', { objects });
        return;
    }
    try {
        await sequelize.query('DROP SCHEMA public');
        log.info('public_schema_dropped');
    } catch (err) {
        log.warn('public_schema_drop_failed', { error: err instanceof Error ? err.message : String(err) });
    }
}
