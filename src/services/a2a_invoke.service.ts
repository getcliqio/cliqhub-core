import { randomUUID } from 'node:crypto';
import { RealmRepository } from '../repositories/realm_repository.js';
import { RealmMemberRepository } from '../repositories/realm_member_repository.js';
import { RunRepository } from '../repositories/run_repository.js';
import { RunArtifactRepository } from '../repositories/run_artifact_repository.js';
import { RunPhaseRepository } from '../repositories/run_phase_repository.js';
import { StoredArtifactRepository } from '../repositories/stored_artifact_repository.js';
import { TeamRepository } from '../repositories/team_repository.js';
import { version_content } from './version_content.js';

const _realm_repo_a2ai = new RealmRepository();
const _realm_member_repo_a2ai = new RealmMemberRepository();
const _run_repo_a2ai = new RunRepository();
const _team_repo_a2ai = new TeamRepository();
const _run_artifact_repo_a2ai = new RunArtifactRepository();
const _run_phase_repo_a2ai = new RunPhaseRepository();
const _stored_artifact_repo_a2ai = new StoredArtifactRepository();
import { ApiError } from '../lib/api_error.js';
import { RealmA2aService } from './realm_a2a.service.js';
import { DispatchService } from './dispatch.service.js';
import { QueueService } from './queue.service.js';
import type { Queue_item_dto } from './queue.service.js';
import { InAppNotificationService } from './in_app_notification.service.js';
import { EventSubmitService } from './events_service.js';
import { get_logger } from '../lib/log.js';

const log = get_logger('svc.a2a_invoke');

export type A2a_task_state =
    | 'submitted'
    | 'working'
    | 'completed'
    | 'failed'
    | 'canceled';

export type A2a_part =
    | { kind: 'text'; text: string }
    | { kind: 'data'; data: unknown }
    | { kind: 'file'; file: { name: string; mimeType: string; uri: string } };

export interface A2a_artifact {
    artifactId: string;
    name: string;
    description?: string;
    parts: A2a_part[];
    metadata?: Record<string, unknown>;
}

export interface A2a_task {
    id: string;
    kind: 'task';
    contextId?: string;
    status: {
        state: A2a_task_state;
        message?: string;
        timestamp?: string;
    };
    metadata: {
        realm_id: string;
        skill_id: string;
        queue_item_id: string;
        run_id: string | null;
    };
    artifacts?: A2a_artifact[];
}

/** One phase output's text on a task (PLAN-a2a-svantic A1.2). */
const OUTPUT_TEXT_CAP = 256 * 1024;
/** All output text on one task; later phases' outputs are left out first. */
const TASK_TEXT_CAP = 1024 * 1024;

function cap_text(text: string, cap: number): { text: string; truncated: boolean } {
    return text.length > cap ? { text: text.slice(0, cap), truncated: true } : { text, truncated: false };
}

/**
 * A completed run's outputs as A2A artifacts (PLAN-a2a-svantic A1.2): the last phase's `output` record (final),
 * the other phases' outputs in workflow order, then the files the run stored. Transcripts, reviews and handoffs stay
 * internal; files a person attached to a Hug answer are inputs, not outputs. A file's `uri` is the Hub download URL.
 */
async function run_output_artifacts(run_id: string): Promise<A2a_artifact[]> {
    const [records, phases, files] = await Promise.all([
        _run_artifact_repo_a2ai.find_all_q({ where: { run_id, kind: 'output' }, order: [['created_at', 'ASC']] }),
        _run_phase_repo_a2ai.find_all_q({ where: { run_id }, attributes: ['phase', 'sequence'] }),
        _stored_artifact_repo_a2ai.find_by_run(run_id),
    ]);

    const order = new Map<string, number>();
    for (const p of phases) {
        const seq = Number(p.sequence);
        if (!order.has(p.phase) || seq < order.get(p.phase)!) order.set(p.phase, seq);
    }
    // The newest output of each phase (a retried phase writes it again), in workflow order.
    const latest = new Map<string, (typeof records)[number]>();
    for (const r of records) latest.set(r.phase, r);
    const outputs = [...latest.values()].sort(
        (a, b) => (order.get(a.phase) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.phase) ?? Number.MAX_SAFE_INTEGER),
    );

    const artifacts: A2a_artifact[] = [];
    const final = outputs.at(-1);
    let budget = TASK_TEXT_CAP;
    const omitted: string[] = [];
    if (final) {
        const { text, truncated } = cap_text(final.content ?? '', Math.min(OUTPUT_TEXT_CAP, budget));
        budget -= text.length;
        artifacts.push({
            artifactId: `rec:${final.id}`,
            name: 'output',
            description: `Final output (phase ${final.phase})`,
            parts: [{ kind: 'text', text }],
            metadata: { phase: final.phase, final: true, truncated },
        });
    }
    for (const r of outputs.slice(0, -1)) {
        const content = r.content ?? '';
        if (budget <= 0) { omitted.push(r.phase); continue; }
        const { text, truncated } = cap_text(content, Math.min(OUTPUT_TEXT_CAP, budget));
        budget -= text.length;
        artifacts.push({
            artifactId: `rec:${r.id}`,
            name: `${r.phase}.output`,
            parts: [{ kind: 'text', text }],
            metadata: { phase: r.phase, final: false, truncated },
        });
    }
    if (omitted.length > 0 && artifacts[0]) artifacts[0].metadata = { ...artifacts[0].metadata, omitted_phase_outputs: omitted };

    const daemon_files = files.filter((f) => (f.source ?? 'daemon') === 'daemon');
    if (daemon_files.length > 0) {
        const { download_url_for } = await import('./artifact_storage.service.js');
        for (const f of daemon_files) {
            artifacts.push({
                artifactId: f.id,
                name: f.name,
                ...(f.description ? { description: f.description } : {}),
                parts: [{ kind: 'file', file: { name: f.name, mimeType: f.mime_type, uri: download_url_for(f.id) } }],
                metadata: { phase: f.phase, size_bytes: Number(f.size_bytes) },
            });
        }
    }
    return artifacts;
}

function map_queue_status(status: string): A2a_task_state {
    if (status === 'completed') return 'completed';
    if (status === 'failed') return 'failed';
    if (status === 'cancelled') return 'canceled';
    if (status === 'queued') return 'submitted';
    return 'working';
}

function parse_inputs_schema(capability_json: string | null | undefined): Array<{
    name: string;
    required?: boolean;
}> {
    if (!capability_json) return [];
    try {
        const parsed = JSON.parse(capability_json) as { inputs?: unknown };
        if (!Array.isArray(parsed.inputs)) return [];
        return parsed.inputs
            .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
            .map((item) => ({
                name: String(item.name ?? item.key ?? ''),
                required: Boolean(item.required),
            }))
            .filter((item) => item.name);
    } catch {
        return [];
    }
}

function validate_inputs(
    schema: Array<{ name: string; required?: boolean }>,
    inputs: Record<string, unknown>,
): void {
    for (const field of schema) {
        if (!field.required) continue;
        const value = inputs[field.name];
        if (value === undefined || value === null || value === '') {
            throw ApiError.bad_request(`Missing required input '${field.name}'`);
        }
    }
}

function task_from_queue(
    item: Queue_item_dto,
    skill_id: string,
): A2a_task {
    const state = map_queue_status(item.status);
    const task: A2a_task = {
        id: item.id,
        kind: 'task',
        status: {
            state,
            message: item.error ?? undefined,
            ...(item.updated_at ? { timestamp: new Date(Number(item.updated_at)).toISOString() } : {}),
        },
        metadata: {
            realm_id: item.realm_id,
            skill_id,
            queue_item_id: item.id,
            run_id: item.run_id,
        },
    };

    if (state === 'completed' && item.results) {
        task.artifacts = [
            {
                artifactId: `result:${item.id}`,
                name: 'result',
                parts: [{ kind: 'data', data: item.results }],
            },
        ];
    }

    return task;
}

export class A2aInvokeService {
    /**
     * Invoke a realm skill (installed team) via Hub dispatch queue.
     * Actor is the realm owner (automation principal).
     */
    static async invoke_skill(input: {
        realm_id: string;
        skill_id: string;
        inputs?: Record<string, unknown>;
        context_id?: string;
    }): Promise<A2a_task> {
        log.debug('invoke_skill', { realm_id: input.realm_id, skill_id: input.skill_id });
        const enabled = await RealmA2aService.is_enabled(input.realm_id);
        if (!enabled) throw ApiError.forbidden('A2A is disabled for this realm');

        const realm = await _realm_repo_a2ai.find_by_id(input.realm_id);
        if (!realm || realm.deleted) throw ApiError.not_found('Realm not found');

        const skill_id = input.skill_id.trim();
        if (skill_id === 'notify_member') {
            return A2aInvokeService._invoke_notify_member(realm, input.inputs ?? {});
        }

        if (!skill_id.includes('/')) {
            throw ApiError.bad_request('skill_id must be scope/slug');
        }

        const [scope, slug] = skill_id.split('/');
        const hub_team = await _team_repo_a2ai.find_one_q({ where: { scope, name: slug } });
        // On the realm's list, through its service (PLAN-team-bundle S4.1).
        const { RealmTeamListService } = await import('./realm_team_list.service.js');
        const listed = hub_team ? await RealmTeamListService.find(realm.id, hub_team.id) : null;
        if (!listed) {
            throw ApiError.not_found(`Skill '${skill_id}' is not installed on this realm`);
        }

        // The inputs of the version the realm runs, from its files (PLAN-team-bundle S1.4b, S4.1).
        const latest = await version_content(listed.version_id);
        if (!latest) throw ApiError.not_found(`Team '${skill_id}' has no published version`);

        const inputs = input.inputs ?? {};
        validate_inputs(parse_inputs_schema(JSON.stringify({ inputs: latest.inputs })), inputs);

        const owner_user_id = String(realm.owner_user_id);
        const { item } = await DispatchService.enqueue({
            realm_id: realm.id,
            kind: 'run',
            user_id: owner_user_id,
            payload: {
                // The skill is named @scope/slug on the agent card; the run is started by the catalog team's id.
                team_id: listed.team_id,
                inputs,
                ...(input.context_id ? { a2a_context_id: input.context_id } : {}),
                a2a_request_id: randomUUID(),
            },
        });
        log.info('skill_invoked', { queue_item_id: item.id, realm_id: realm.id, skill_id });

        return task_from_queue(item, skill_id);
    }

    private static async _invoke_notify_member(
        realm: { id: string; owner_user_id: string },
        inputs: Record<string, unknown>,
    ): Promise<A2a_task> {
        log.debug('_invoke_notify_member', { realm_id: realm.id });
        const member_id = String(inputs.member_id ?? inputs.user_id ?? '').trim();
        const message = String(inputs.message ?? '').trim();
        const title = String(inputs.title ?? 'A2A notification').trim() || 'A2A notification';

        if (!member_id) throw ApiError.bad_request("Missing required input 'member_id'");
        if (!message) throw ApiError.bad_request("Missing required input 'message'");

        const member = await _realm_member_repo_a2ai.find_one_q({
            where: {
                realm_id: realm.id,
                member_type: 'user',
                member_id,
            },
        });
        if (!member) {
            throw ApiError.bad_request(`User '${member_id}' is not a member of this realm`);
        }

        const notification = await InAppNotificationService.create_from_payload({
            event: 'a2a.notify_member',
            title,
            message,
            realm_id: realm.id,
            severity: 'info',
            target_user_id: member_id,
        } as any);

        try {
            await EventSubmitService.submit({
                type: 'custom.a2a.notify_member',
                realm_id: realm.id,
                title,
                message,
                severity: 'info',
                actor_id: String(realm.owner_user_id),
                payload: {
                    target_user_id: member_id,
                    notification_id: notification.id,
                },
            });
        } catch (err) {
            log.warn('a2a_channel_fanout_failed', { error: err instanceof Error ? err.message : String(err) });
            // In-app already persisted; channel fan-out is best-effort.
        }

        const task_id = randomUUID();
        return {
            id: task_id,
            kind: 'task',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            metadata: {
                realm_id: realm.id,
                skill_id: 'notify_member',
                queue_item_id: task_id,
                run_id: null,
            },
            artifacts: [
                {
                    artifactId: `notification:${notification.id}`,
                    name: 'notification',
                    parts: [{
                        kind: 'data',
                        data: {
                            notification_id: notification.id,
                            member_id,
                        },
                    }],
                },
            ],
        };
    }

    static async get_task(task_id: string, realm_id?: string): Promise<A2a_task> {
        log.debug('get_task', { task_id, realm_id });
        const item = await QueueService.get(task_id);
        if (realm_id && item.realm_id !== realm_id) {
            throw ApiError.not_found('Task not found');
        }

        const enabled = await RealmA2aService.is_enabled(item.realm_id);
        if (!enabled) throw ApiError.forbidden('A2A is disabled for this realm');

        const skill_id = typeof item.payload?.team_id === 'string'
            ? item.payload.team_id
            : 'unknown';

        const task = task_from_queue(item, skill_id);

        if (item.run_id) {
            const run = await _run_repo_a2ai.find_by_id(item.run_id);
            if (run) {
                // A queue item gets its final status when its run ends (A1.1) and that status is kept.
                // While the item is still live, the run's own `state` says how it ended (a run that
                // ended before the item recorded it). `crashed` is a failure to an A2A caller.
                const run_state = String((run as { state?: string }).state ?? '');
                const final_state = run_state === 'crashed' ? 'failed' : run_state;
                const item_live = task.status.state === 'working' || task.status.state === 'submitted';
                if (item_live && (final_state === 'completed' || final_state === 'failed' || final_state === 'cancelled')) {
                    task.status.state = map_queue_status(final_state);
                    if (final_state !== 'completed' && !task.status.message) {
                        const run_error = (run as { error?: string | null }).error;
                        if (run_error) task.status.message = run_error;
                    }
                }
                if (task.status.state === 'completed' && run_state === 'completed') {
                    // The run's outputs first, then the queue's own result and the run reference (A1.2).
                    task.artifacts = [
                        ...(await run_output_artifacts(item.run_id)),
                        ...(task.artifacts ?? []),
                        {
                            artifactId: `run:${item.run_id}`,
                            name: 'run',
                            parts: [{
                                kind: 'data',
                                data: {
                                    run_id: item.run_id,
                                    status: run_state,
                                },
                            }],
                        },
                    ];
                }
            }
        }

        return task;
    }
}
