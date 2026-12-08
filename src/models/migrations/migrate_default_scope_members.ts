/**
 * Everyone in an org is a member of its default scope (2026-12-08).
 *
 * Until now only an owner invite added the person to the org's default scope; member, admin and
 * realm invites didn't, so a plain Member who joined after the team-visibility backfill
 * (migrate_team_visibility, 2026-10) couldn't see the org's private `@org` teams. Joining now adds
 * everyone (activate_org_membership); this adds every active member who is missing. Pending and
 * former members, and the org's other scopes, are left alone.
 *
 * Runs once (a marker in `settings`). Never throws; a failure is logged.
 */
import { QueryTypes, type Sequelize } from 'sequelize';
import { get_logger } from '../../lib/log.js';

const log = get_logger('db.migrate');

export const DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY = 'migrate.default_scope_members_2026_12';

export async function migrate_default_scope_members(sq: Sequelize): Promise<void> {
    try {
        const [tables] = await sq.query(
            `SELECT to_regclass('cliq.settings') AS s, to_regclass('cliq.scope_members') AS m`,
            { type: QueryTypes.SELECT },
        ) as Array<{ s: string | null; m: string | null }>;
        if (!tables?.s || !tables?.m) {
            log.info('default_scope_members_deferred', { reason: 'tables not created yet' });
            return;
        }
        const done = await sq.query(`SELECT 1 FROM cliq."settings" WHERE "key" = :key`,
            { replacements: { key: DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY }, type: QueryTypes.SELECT });
        if (done.length > 0) return;

        const added = await sq.transaction(async (transaction) => {
            const rows = await sq.query(
                `INSERT INTO cliq."scope_members" ("scope_id", "user_id")
                 SELECT o."default_scope_id", m."user_id"
                   FROM cliq."orgs" o
                   JOIN cliq."org_members" m ON m."org_id" = o."id" AND m."status" = 'active' AND m."deleted_at" IS NULL
                  WHERE o."default_scope_id" IS NOT NULL
                 ON CONFLICT ("scope_id", "user_id") DO NOTHING
                 RETURNING "scope_id"`,
                { type: QueryTypes.SELECT, transaction },
            );
            await sq.query(
                `INSERT INTO cliq."settings" ("key", "value", "updated_at") VALUES (:key, :value, NOW()) ON CONFLICT ("key") DO NOTHING`,
                { replacements: { key: DEFAULT_SCOPE_MEMBERS_MIGRATION_KEY, value: new Date().toISOString() }, transaction },
            );
            return rows.length;
        });
        log.info('default_scope_members_migrated', { scope_members_added: added });
    } catch (err) {
        log.error('default_scope_members_migration_failed', { error: (err as Error)?.message ?? String(err) });
    }
}
