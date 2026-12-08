import { load_env } from './config/env.js';
import { get_logger } from './lib/log.js';
import { create_container } from './container.js';
import { create_app } from './app.js';
import { close_sequelize } from './db/sequelize.js';
import {
    close_control_plane_store,
    init_control_plane_store,
} from './db/control_plane_store.js';
import { start_run_reaper, stop_run_reaper } from './services/run_reaper.service.js';
import { start_dedup_gc, stop_dedup_gc } from './middleware/inbound_dedup.js';
import { start_command_outbox_worker, stop_command_outbox_worker } from './services/command_outbox.service.js';
import {
    start_webhook_delivery_retention,
    stop_webhook_delivery_retention,
} from './services/webhook_delivery.service.js';
import {
    start_hug_sweep,
    stop_hug_sweep,
} from './services/hug_sweep.service.js';
import { start_schedule_sweep, stop_schedule_sweep } from './services/schedule_sweep.service.js';
import { start_invite_sweep, stop_invite_sweep } from './services/invite_sweep.service.js';
import { start_gethugs_worker, stop_gethugs_worker } from './services/gethugs_worker.js';
import { start_gethugs_feed, stop_gethugs_feed } from './services/gethugs_feed.js';
import { gethugs_signin_config } from './services/gethugs_sign_in.js';
import { settle_background } from './lib/background.js';
const log = get_logger('server');

async function main() {
    const config = load_env();
    // The getHugs sign-in key too (PLAN-gethugs-step8-cutover.md decision 9): checked before serving anyone.
    await gethugs_signin_config();

    // Control-plane schema (`cliq`) must be ready before the HTTP server
    // accepts traffic — later slices mount /v1 control routes on this store.
    await init_control_plane_store(config.database_url);

    const container = await create_container(config);

    // Seed built-in data (agents, teams, settings) after both the
    // control-plane (`cliq`) and Hub (`public`) models are initialised.
    const { seed_all } = await import('./lib/seed.js');
    await seed_all();

    // One time: version zips move to id keys (PLAN-team-bundle S1.2). Not fatal: until it has run,
    // versions still download from their old keys.
    const { migrate_team_zips_by_id } = await import('./models/migrations/migrate_team_zips_by_id.js');
    await migrate_team_zips_by_id({ storage: container.storage, versions: container.version_repo, settings: container.settings_repo })
        .catch((err: unknown) => log.error('team_zips_by_id_failed', { error: err instanceof Error ? err.message : String(err), note: 'old keys still serve downloads' }));

    // The steps that only add (files, zips by id) run first and the two that remove (the old columns, the old zips)
    // last, so a Core still serving from before this release keeps working until just before this one listens.
    const { TeamFileRepository } = await import('./repositories/team_file_repository.js');
    const { build_version_zips, OLD_ZIP_KEYS_KEY } = await import('./models/migrations/old_zip_keys.js');
    const { TEAM_FILES_ONLY_KEY } = await import('./models/migrations/team_files_only.js');
    // The backfill reads the old columns, so it only runs while they exist (before the drop is recorded).
    if (!(await container.settings_repo.find_by_key(OLD_ZIP_KEYS_KEY)) && !(await container.settings_repo.find_by_key(TEAM_FILES_ONLY_KEY))) {
        const { backfill_team_files } = await import('./models/migrations/backfill_team_files.js');
        const zip_deps = { storage: container.storage, versions: container.version_repo, files: new TeamFileRepository() };
        await backfill_team_files(zip_deps)
            .then(() => build_version_zips(zip_deps))
            .catch((err: unknown) => log.error('version_zips_failed', { error: err instanceof Error ? err.message : String(err), note: 'retried below and next start' }));
    }

    // Until it has run (PLAN-team-bundle S1.5): every published version gets its files, its old content columns
    // are checked against them, and only when nothing differs are the columns dropped. Otherwise nothing is
    // dropped and the problems are logged and kept in cliq.settings; the next start tries again.
    const { team_files_only } = await import('./models/migrations/team_files_only.js');
    await team_files_only({ storage: container.storage, versions: container.version_repo, files: new TeamFileRepository(), settings: container.settings_repo })
        .catch((err: unknown) => log.error('team_files_only_failed', { error: err instanceof Error ? err.message : String(err), note: 'nothing dropped' }));

    // Until it has run (PLAN-team-bundle S1.5c): every published version gets its zip by id, and each pre-S1.2
    // zip is deleted only when its files are exactly a version's files. What's left is logged and kept in
    // cliq.settings; the next start tries again.
    const { drop_old_zip_keys } = await import('./models/migrations/old_zip_keys.js');
    await drop_old_zip_keys({ storage: container.storage, versions: container.version_repo, files: new TeamFileRepository(), settings: container.settings_repo })
        .catch((err: unknown) => log.error('old_zip_keys_failed', { error: err instanceof Error ? err.message : String(err), note: 'nothing more deleted' }));

    // Until it has run (PLAN-team-bundle S4.1): each realm's team_list JSON names become realm_teams rows by id.
    // An entry that can't move is logged and kept in cliq.settings; the next start tries again.
    const { realm_teams_from_json } = await import('./models/migrations/realm_teams_from_json.js');
    await realm_teams_from_json({ settings: container.settings_repo, versions: container.version_repo })
        .catch((err: unknown) => log.error('realm_teams_from_json_failed', { error: err instanceof Error ? err.message : String(err) }));
    // Then each daemon's installed teams are tied to their realm team (PLAN-team-bundle S4.2; waits for the move above).
    const { daemon_teams_to_realm_teams } = await import('./models/migrations/daemon_teams_to_realm_teams.js');
    await daemon_teams_to_realm_teams({ settings: container.settings_repo })
        .catch((err: unknown) => log.error('daemon_teams_to_realm_teams_failed', { error: err instanceof Error ? err.message : String(err) }));

    // Once (S8): sub-team calls of versions published before S8, and every realm team's tree.
    const { sub_teams_backfill } = await import('./models/migrations/sub_teams_backfill.js');
    await sub_teams_backfill({ settings: container.settings_repo })
        .catch((err: unknown) => log.error('sub_teams_backfill_failed', { error: err instanceof Error ? err.message : String(err) }));

    const app = create_app(container);

    start_run_reaper();
    start_dedup_gc();
    start_command_outbox_worker();
    start_webhook_delivery_retention();
    start_hug_sweep();
    start_invite_sweep();
    // Scheduled runs (PLAN-scheduled-runs.md).
    start_schedule_sweep();
    // Every org into getHugs: reconcile what changed, nightly everything (PLAN-gethugs-step2-provisioning.md).
    start_gethugs_worker();
    // Answers from getHugs: one reader of its event feed (PLAN-gethugs-step4-answers.md).
    start_gethugs_feed();

    // Bind explicitly to '::' so the backend is reachable on Railway's
    // IPv6-only private network. Node's default behavior is system-dependent.
    const server = app.listen(config.port, '::', () => {
        log.info('listening', { port: config.port, host: '::', env: config.node_env });
    });

    const shutdown = async () => {
        log.info('shutting_down', {});
        stop_run_reaper();
        stop_dedup_gc();
        stop_command_outbox_worker();
        stop_webhook_delivery_retention();
        stop_hug_sweep();
        stop_invite_sweep();
        stop_schedule_sweep();
        stop_gethugs_worker();
        stop_gethugs_feed();
        server.close();
        await settle_background();
        await close_control_plane_store();
        await close_sequelize();
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((err) => {
    log.fatal('startup_failed', {
        error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err),
    });
    process.exit(1);
});
