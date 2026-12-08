/**
 * Scheduled runs (PLAN-scheduled-runs.md).
 *
 *   POST /v1/schedules/get        — a realm's schedules (or one team's), with owner and team names
 *   POST /v1/schedules/get_by_id  — one schedule, its last fires and next five times
 *   POST /v1/schedules/create     — a new schedule, owned by its creator
 *   POST /v1/schedules/update     — change it (owner or realm admin); take it over (realm admin)
 *   POST /v1/schedules/delete     — delete it (owner or realm admin)
 *   POST /v1/schedules/run_now    — fire it once now (owner or realm admin)
 *
 * Access to the realm is the route policy's; who may change a schedule is the service's.
 */
import type { Request, Response } from 'express';
import { BaseController } from './base_controller.js';
import { ApiError } from '../lib/api_error.js';
import { ScheduleService, type ScheduleData } from '../services/schedule.service.js';
import { UserRefs } from '../services/user_refs.service.js';
import { Team } from '../models/team.model.js';
import {
    SchedulesCreateInput,
    SchedulesDeleteInput,
    SchedulesGetByIdInput,
    SchedulesGetInput,
    SchedulesRunNowInput,
    SchedulesUpdateInput,
} from '../schemas/schedule_types.js';

/**
 * The names a schedule's page shows: its owner (`owner`) and its team (`team`: scope and name). A deleted owner or
 * team is null.
 */
async function with_names<T extends ScheduleData>(items: T[]) {
    const [refs, teams] = await Promise.all([
        UserRefs.by_ids(items.map((s) => s.owner_id)),
        Team.findAll({ where: { id: [...new Set(items.map((s) => s.team_id))] }, attributes: ['id', 'scope', 'name'], raw: true }),
    ]);
    const by_id = new Map(teams.map((t) => [String(t.id), { scope: t.scope ?? null, name: String(t.name) }]));
    return items.map((s) => ({ ...s, owner: UserRefs.pick(refs, s.owner_id), team: by_id.get(s.team_id) ?? null }));
}

export class SchedulesController extends BaseController {
    private actor(req: Request): string {
        const id = (req as { auth?: { user?: { id?: string } } }).auth?.user?.id;
        if (!id) throw ApiError.forbidden('Not authenticated');
        return id;
    }

    /** POST /v1/schedules/get */
    async get(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesGetInput, req);
        this.ok(res, { items: await with_names(await ScheduleService.list(body.realm_id, body.team_id)) });
    }

    /** POST /v1/schedules/get_by_id */
    async get_by_id(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesGetByIdInput, req);
        this.ok(res, (await with_names([await ScheduleService.get(body.schedule_id)]))[0]);
    }

    /** POST /v1/schedules/create */
    async create(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesCreateInput, req);
        this.ok(res, await ScheduleService.create(body, this.actor(req)), 201);
    }

    /** POST /v1/schedules/update */
    async update(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesUpdateInput, req);
        this.ok(res, await ScheduleService.update(body, this.actor(req)));
    }

    /** POST /v1/schedules/delete */
    async delete(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesDeleteInput, req);
        await ScheduleService.remove(body.schedule_id, this.actor(req));
        this.ok(res, { deleted: true });
    }

    /** POST /v1/schedules/run_now */
    async run_now(req: Request, res: Response): Promise<void> {
        const body = this.parse_body(SchedulesRunNowInput, req);
        this.ok(res, await ScheduleService.run_now(body.schedule_id, this.actor(req)));
    }
}
