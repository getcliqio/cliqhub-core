/**
 * Scheduled runs (PLAN-scheduled-runs.md): the schedules table, its fires, and the run's `schedule_id` — apart from the
 * service so the boot migrations load only this.
 */
import type { Sequelize } from 'sequelize';

/** What a fire came to. */
export const SCHEDULE_RESULTS = ['started', 'skipped', 'missed', 'paused'] as const;
export type ScheduleResult = (typeof SCHEDULE_RESULTS)[number];

/** Creates the tables and the run column (run by `migrate_hub_schema`; safe to run again). */
export async function migrate_schedules(sequelize: Sequelize): Promise<void> {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.schedules (
            id TEXT PRIMARY KEY,
            realm_id TEXT NOT NULL REFERENCES cliq.realms(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            team_id TEXT NOT NULL,
            inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
            cron TEXT NOT NULL,
            timezone TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT true,
            paused_reason TEXT,
            overlap TEXT NOT NULL DEFAULT 'skip',
            next_run_at BIGINT,
            waiting_since BIGINT,
            last_fired_at BIGINT,
            last_result TEXT,
            last_reason TEXT,
            last_run_id TEXT,
            created_by TEXT NOT NULL,
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL
        )
    `);
    await sequelize.query('CREATE INDEX IF NOT EXISTS schedules_realm ON cliq.schedules (realm_id)');
    await sequelize.query('CREATE INDEX IF NOT EXISTS schedules_due ON cliq.schedules (next_run_at) WHERE enabled');
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS cliq.schedule_fires (
            id BIGSERIAL PRIMARY KEY,
            schedule_id TEXT NOT NULL REFERENCES cliq.schedules(id) ON DELETE CASCADE,
            at BIGINT NOT NULL,
            result TEXT NOT NULL,
            reason TEXT,
            run_id TEXT
        )
    `);
    await sequelize.query('CREATE INDEX IF NOT EXISTS schedule_fires_schedule_at ON cliq.schedule_fires (schedule_id, at)');
    await sequelize.query('ALTER TABLE cliq.team_runs ADD COLUMN IF NOT EXISTS schedule_id TEXT');
}
