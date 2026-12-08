import { DataTypes, type Sequelize } from 'sequelize';
import { ModelConfig } from '../lib/model_options.js';
import { BaseModel } from './base_model.js';

export class Run extends BaseModel {
    declare run_id: string;
    declare workspace_id: string;
    declare team_id: string;
    declare daemon_id: string | null;
    /**
     * Realm this run was created for. Snapshotted at run-create time so
     * historical runs stay reachable to the realm even if the daemon row
     * is later removed or re-enrolled with a fresh UUID. Nullable for
     * runs created before this column existed (backfilled where possible).
     */
    declare realm_id: string | null;
    declare parent_run_id: string | null;
    declare parent_phase: string | null;
    /** Top-level ancestor run_id. For root runs, equals own run_id. */
    declare root_run_id: string | null;
    /** JSON array of parent phase names leading to this run. Root = '[]'. */
    declare call_path: string | null;
    /** Length of call_path — avoids JSON parsing for depth queries. */
    declare call_depth: number;
    /** Map iteration key. Null for non-map runs. */
    declare iteration_key: string | null;
    declare run_name: string | null;
    declare org_id: string | null;
    declare state: string;
    declare inputs: string | null;
    declare error: string | null;
    declare execution_type: string;
    declare current_pid: number | null;
    declare current_phase: string | null;
    declare external_id: string | null;
    declare context_labels: string | null;
    /** Reviewers chosen at run start per human phase (JSON `{ phase: [username] }`), or null. */
    declare reviewers: string | null;
    /** Notification channel refs chosen at run start for its lifecycle events (JSON array), or null. */
    declare notify_channels: string | null;
    /**
     * Hub action lease — when this epoch-ms passes while the run is still
     * non-terminal, RunReaper marks it crashed even if the daemon heartbeats.
     * Null = no lease (legacy rows / completed).
     */
    declare lease_expires_at: number | null;
    /** Who initiated this run: `'cli'` (local) or `'hub'` (Hub-dispatched). */
    declare origin: string | null;
    /** The person who started it: the Hub submitter, or the person behind the token that created it (a daemon token: its creator). */
    declare started_by: string | null;
    /** The schedule that started it (PLAN-scheduled-runs.md); null for a run someone started. */
    declare schedule_id: string | null;
    declare started_at: number;
    /** When an ended run last went live again (a resume); null if never resumed. `started_at` keeps the first start. */
    declare resumed_at: number | null;
    declare completed_at: number | null;
    /** `@scope/slug` of the run's team, kept from when the run was created (PLAN-team-bundle S4.3). */
    declare team_label: string | null;

    static register(sequelize: Sequelize): void {
        Run.init({
            run_id: { type: DataTypes.TEXT, primaryKey: true },
            workspace_id: { type: DataTypes.TEXT, allowNull: false },
            team_id: { type: DataTypes.TEXT, allowNull: false },
            daemon_id: { type: DataTypes.TEXT, allowNull: true },
            realm_id: { type: DataTypes.TEXT, allowNull: true },
            parent_run_id: { type: DataTypes.TEXT },
            parent_phase: { type: DataTypes.TEXT },
            root_run_id: { type: DataTypes.TEXT },
            call_path: { type: DataTypes.TEXT },
            call_depth: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
            iteration_key: { type: DataTypes.TEXT, allowNull: true },
            run_name: { type: DataTypes.TEXT },
            org_id: { type: DataTypes.TEXT, allowNull: true },
            state: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'running' },
            inputs: { type: DataTypes.TEXT },
            error: { type: DataTypes.TEXT },
            execution_type: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'local' },
            current_pid: { type: DataTypes.INTEGER },
            current_phase: { type: DataTypes.TEXT },
            external_id: { type: DataTypes.TEXT, allowNull: true },
            context_labels: { type: DataTypes.TEXT, allowNull: true },
            reviewers: { type: DataTypes.TEXT, allowNull: true },
            notify_channels: { type: DataTypes.TEXT, allowNull: true },
            lease_expires_at: { type: DataTypes.BIGINT, allowNull: true },
            origin: { type: DataTypes.TEXT, allowNull: true },
            started_by: { type: DataTypes.TEXT, allowNull: true },
            schedule_id: { type: DataTypes.TEXT, allowNull: true },
            started_at: { type: DataTypes.BIGINT, allowNull: false },
            resumed_at: { type: DataTypes.BIGINT, allowNull: true },
            completed_at: { type: DataTypes.BIGINT },
            team_label: { type: DataTypes.TEXT, allowNull: true },
        }, ModelConfig.table_options(sequelize, 'team_runs'));
    }
}

export type RunAttributes = {
    run_id: string;
    workspace_id: string;
    team_id: string;
    daemon_id: string | null;
    realm_id: string | null;
    parent_run_id: string | null;
    parent_phase: string | null;
    root_run_id: string | null;
    call_path: string | null;
    call_depth: number;
    iteration_key: string | null;
    run_name: string | null;
    org_id: string | null;
    state: string;
    inputs: string | null;
    error: string | null;
    execution_type: string;
    current_pid: number | null;
    current_phase: string | null;
    external_id: string | null;
    context_labels: string | null;
    reviewers?: string | null;
    notify_channels?: string | null;
    lease_expires_at: number | null;
    /** Who initiated this run: `'cli'` (local) or `'hub'` (Hub-dispatched). */
    origin: string | null;
    started_by?: string | null;
    started_at: number;
    resumed_at?: number | null;
    completed_at: number | null;
};
