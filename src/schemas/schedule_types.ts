/**
 * Scheduled runs (PLAN-scheduled-runs.md): request schemas.
 *
 * POST /v1/schedules/get | get_by_id | create | update | delete | run_now
 */
import { z } from 'zod';

const Name = z.string().trim().min(1).max(100).describe('What people call it, e.g. "Nightly parse"');
const TeamId = z.string().uuid().describe('The catalog team id (as runs/enqueue takes it)');
const Inputs = z.record(z.string(), z.unknown()).describe('The run’s inputs, as `cliq run -i name=value` takes them');
const Cron = z.string().trim().min(9).max(120).describe('Standard 5-field cron: minute hour day-of-month month day-of-week, e.g. `0 9 * * 1-5`');
const Timezone = z.string().trim().min(1).max(64).describe('IANA timezone the cron is read in, e.g. America/Los_Angeles');
const Overlap = z.enum(['skip', 'allow']).describe('skip (default): don’t fire while this schedule’s last run is still live; allow: fire anyway');
const ScheduleId = z.string().uuid().describe('The schedule');

/** POST /v1/schedules/get */
export const SchedulesGetInput = z.object({
    realm_id: z.string().min(1).describe('The realm'),
    team_id: TeamId.optional().describe('Only this team’s schedules'),
}).strict();
export type SchedulesGetInput = z.infer<typeof SchedulesGetInput>;

/** POST /v1/schedules/get_by_id */
export const SchedulesGetByIdInput = z.object({ schedule_id: ScheduleId }).strict();
export type SchedulesGetByIdInput = z.infer<typeof SchedulesGetByIdInput>;

/** POST /v1/schedules/create */
export const SchedulesCreateInput = z.object({
    realm_id: z.string().min(1).describe('The realm it runs in'),
    name: Name,
    team_id: TeamId,
    inputs: Inputs.optional(),
    cron: Cron,
    timezone: Timezone,
    overlap: Overlap.optional(),
}).strict();
export type SchedulesCreateInput = z.infer<typeof SchedulesCreateInput>;

/** POST /v1/schedules/update */
export const SchedulesUpdateInput = z.object({
    schedule_id: ScheduleId,
    name: Name.optional(),
    team_id: TeamId.optional(),
    inputs: Inputs.optional(),
    cron: Cron.optional(),
    timezone: Timezone.optional(),
    overlap: Overlap.optional(),
    enabled: z.boolean().optional().describe('On or off'),
    take_over: z.literal(true).optional().describe('A realm admin becomes the schedule’s owner'),
}).strict();
export type SchedulesUpdateInput = z.infer<typeof SchedulesUpdateInput>;

/** POST /v1/schedules/delete */
export const SchedulesDeleteInput = z.object({ schedule_id: ScheduleId }).strict();
export type SchedulesDeleteInput = z.infer<typeof SchedulesDeleteInput>;

/** POST /v1/schedules/run_now */
export const SchedulesRunNowInput = z.object({ schedule_id: ScheduleId }).strict();
export type SchedulesRunNowInput = z.infer<typeof SchedulesRunNowInput>;
