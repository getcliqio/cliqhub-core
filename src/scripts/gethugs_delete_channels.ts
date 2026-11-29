/**
 * The cut-over's one-time channel clean-up (PLAN-gethugs-partner-notifications.md §5): deletes the getHugs channels
 * CliqHub mirrored (`cliqhub` `channel:<id>`) in every org it provisioned — or one org. Lists them unless `--apply`.
 *
 *   npm run gethugs:delete-channels                    (dry run: what would be deleted, per org)
 *   npm run gethugs:delete-channels -- --apply         (delete them)
 *   npm run gethugs:delete-channels -- <org_id> --apply
 *
 * Reads DATABASE_URL and GETHUGS_* from the environment (`npm run` passes `.env`); prints no secrets. Safe to run again:
 * a second run finds nothing.
 */
import { load_env } from '../config/env.js';
import { close_control_plane_store, init_control_plane_store } from '../db/control_plane_store.js';
import { gethugs_partner } from '../services/gethugs.service.js';
import { delete_mirrored_channels } from '../services/gethugs_cutover_channels.js';

async function main(): Promise<number> {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const org_id = args.find((a) => !a.startsWith('--'));
    const config = load_env();
    await init_control_plane_store(config.database_url);
    try {
        const results = await delete_mirrored_channels(gethugs_partner(), { apply, ...(org_id ? { org_id } : {}) });
        let total = 0;
        let failed = 0;
        for (const r of results) {
            if (!r.channels.length) continue;
            total += r.channels.length;
            failed += r.failed.length;
            console.log(`org ${r.org_id} (getHugs ${r.gethugs_org_id}): ${r.channels.length} mirrored channel(s)${apply ? ' deleted' : ''}`);
            for (const c of r.channels) {
                const why = r.failed.find((f) => f.id === c.id);
                console.log(`  ${c.name} [${c.ref}]${why ? ` — NOT deleted: ${why.error}` : ''}`);
            }
        }
        console.log(`${results.length} org(s) checked; ${total} mirrored channel(s)${apply ? `; ${total - failed} deleted, ${failed} failed` : ' (dry run: --apply deletes them)'}.`);
        return failed ? 1 : 0;
    } finally {
        await close_control_plane_store();
    }
}

main().then((code) => process.exit(code), (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
