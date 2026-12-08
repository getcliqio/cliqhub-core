/**
 * Scheduled runs (PLAN-scheduled-runs.md). People's routes, as `runs/enqueue`: no `tx_id`.
 *
 * POST /v1/schedules/get
 * POST /v1/schedules/get_by_id
 * POST /v1/schedules/create
 * POST /v1/schedules/update
 * POST /v1/schedules/delete
 * POST /v1/schedules/run_now
 */
import type { Router } from 'express';
import { SchedulesController } from '../../controllers/schedules_controller.js';

/** Mount `/v1/schedules/*`. */
export function register_schedules_routes(router: Router): void {
    const c = new SchedulesController();
    router.post('/schedules/get', c.wrap(c.get));
    router.post('/schedules/get_by_id', c.wrap(c.get_by_id));
    router.post('/schedules/create', c.wrap(c.create));
    router.post('/schedules/update', c.wrap(c.update));
    router.post('/schedules/delete', c.wrap(c.delete));
    router.post('/schedules/run_now', c.wrap(c.run_now));
}
