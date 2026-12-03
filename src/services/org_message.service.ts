/**
 * An invite's or account's own messages (PLAN-resources-not-events.md step 2): the invite email with its link and its
 * reminder, the setup and password-reset links, "password changed", and the inbox items that go with them. The change
 * sends them itself — they are not an event and don't depend on one — then raises its event as a separate record, for
 * the org's rules and history ({@link OrgEventService}). Removing the event, or every rule, changes nothing here.
 *
 * Services call {@link OrgMessageService.send_after_commit} inside their transaction, so messages go out only for a
 * committed change, then read the outcome (`email_sent`) once the transaction has returned.
 */

import type { Transaction } from 'sequelize';

import { get_logger } from '../lib/log.js';
import { NotificationFanOutService } from '../notifications/fan_out.service.js';
import { EVENT_TYPE_SEVERITY } from '../schemas/event_types.js';
import {
    describe_org_event,
    type OrgDeliveryOutcome,
    type OrgEventResult,
    type OrgEventType,
    type RaiseOrgEventInput,
} from '../notifications/org_events.js';
import { OrgEventService, type PendingOrgEvent } from './org_event.service.js';

const log = get_logger('svc.org_messages');

export class OrgMessageService {
    /**
     * Sends the messages, then raises the event. Never throws: a failure is logged and reported as `status: 'failed'`.
     *
     * @returns The messages' outcome (`email_sent`: an email reached its recipient — with the link, when there is one;
     *   false means the caller returns the link itself), with the event's id and its rules' deliveries.
     */
    static async send<T extends OrgEventType>(input: RaiseOrgEventInput<T>): Promise<OrgEventResult> {
        let messages: OrgDeliveryOutcome[] = [];
        try {
            const { title, message } = describe_org_event(input.event, input.data);
            messages = await NotificationFanOutService.send_org_messages({
                id: null,
                type: input.event,
                occurred_at: input.occurred_at ?? new Date().toISOString(),
                realm_id: input.realm_id ?? null,
                org_id: input.org_id,
                team: null,
                run_id: null,
                phase: null,
                daemon_id: null,
                title,
                message,
                severity: EVENT_TYPE_SEVERITY[input.event],
                payload: { actor: input.actor, data: input.data } as unknown as Record<string, unknown>,
                actor_id: 'user_id' in input.actor ? input.actor.user_id : null,
                created_at: Date.now(),
                notifications: 'deferred',
            }, input.link);
        } catch (err) {
            log.error('org_message_failed', { message: input.event, org_id: input.org_id, error: err instanceof Error ? err.message : String(err) });
        }
        const emails = messages.filter((d) => d.type === 'email' && d.ok);
        const email_sent = input.link ? emails.some((d) => d.with_links) : emails.length > 0;
        log.info('org_messages_sent', { message: input.event, org_id: input.org_id, sent: messages.filter((d) => d.ok).length, email_sent });

        // Then the record of the change: the event, for rules and history. It never carries the link.
        const { link: _link, ...record } = input;
        const event = await OrgEventService.raise(record as RaiseOrgEventInput<T>);
        const deliveries = [...messages, ...event.deliveries];
        const status = deliveries.length === 0 ? 'skipped' : deliveries.some((d) => d.ok) ? 'dispatched' : 'failed';
        return { event_id: event.event_id, status, deliveries, email_sent };
    }

    /**
     * Sends when `t` commits (nothing happens on rollback).
     *
     * @returns A handle whose `result` settles after commit and sending.
     */
    static send_after_commit<T extends OrgEventType>(t: Transaction, input: RaiseOrgEventInput<T>): PendingOrgEvent {
        let settle: (r: OrgEventResult) => void = () => undefined;
        const result = new Promise<OrgEventResult>((resolve) => { settle = resolve; });
        t.afterCommit(async () => { settle(await OrgMessageService.send(input)); });
        return { result };
    }
}
