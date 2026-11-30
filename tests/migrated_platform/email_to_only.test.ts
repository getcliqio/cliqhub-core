/**
 * Email destinations are To only (2026-11-29): the one-time cleanup folds an email destination's Cc into its To,
 * removes its Bcc (recorded in the org's audit trail, never the addresses), and leaves other destinations alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { hub_legacy_uuid } from '../../src/lib/hub_legacy_uuid.js';

import { close_test_control_plane_store, open_test_control_plane_store, postgres_reachable } from './helpers/control_plane_store.js';
import { migrate_email_to_only } from '../../src/models/migrations/control_plane_schema_migrations.js';
import { ChannelDestination, NotificationChannel, Org } from '../../src/models/index.js';

const has_postgres = await postgres_reachable();
const OWNER = hub_legacy_uuid(1);
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!has_postgres)('email destinations are To only', () => {
	const orgs: string[] = [];
	beforeAll(async () => { await open_test_control_plane_store(); });
	afterAll(async () => {
		await Org.sequelize!.query(`DELETE FROM cliq."audit_log" WHERE "target_id" IN (:orgs)`, { replacements: { orgs: orgs.length ? orgs : [''] } });
		for (const id of orgs) {
			await NotificationChannel.destroy({ where: { org_id: id } });
			await Org.destroy({ where: { id } });
		}
		await close_test_control_plane_store();
	});

	it('Cc joins To, Bcc is removed and recorded; safe to repeat', async () => {
		const org = await Org.create({ id: randomUUID(), slug: `eto-${uid()}`.slice(0, 40), display_name: 'To only', owner_id: OWNER, activated_at: new Date() } as never);
		orgs.push(org.id);
		const now = Date.now();
		const channel = randomUUID();
		await NotificationChannel.create({ id: channel, realm_id: null, org_id: org.id, user_id: null, name: `ops-${uid()}`.slice(0, 40), enabled: 1, created_at: now, updated_at: now } as never);
		const d = { both: randomUUID(), cc: randomUUID(), plain: randomUUID(), hook: randomUUID() };
		await ChannelDestination.create({ id: d.both, channel_id: channel, type: 'email', config: { address: 'a@x.test', cc: 'b@x.test, c@x.test', bcc: 'secret@x.test' }, created_at: now } as never);
		await ChannelDestination.create({ id: d.cc, channel_id: channel, type: 'email', config: { address: 'd@x.test', cc: ' ', bcc: '' }, created_at: now } as never);
		await ChannelDestination.create({ id: d.plain, channel_id: channel, type: 'email', config: { address: 'e@x.test' }, created_at: now } as never);
		await ChannelDestination.create({ id: d.hook, channel_id: channel, type: 'webhook', config: { url: 'https://x.test/h', cc: 'kept' }, created_at: now } as never);

		await migrate_email_to_only(Org.sequelize!);
		await migrate_email_to_only(Org.sequelize!);

		const config = async (id: string) => ((await ChannelDestination.findByPk(id, { raw: true })) as unknown as { config: Record<string, unknown> }).config;
		expect(await config(d.both)).toEqual({ address: 'a@x.test, b@x.test, c@x.test' });
		expect(await config(d.cc)).toEqual({ address: 'd@x.test' });
		expect(await config(d.plain)).toEqual({ address: 'e@x.test' });
		expect(await config(d.hook)).toEqual({ url: 'https://x.test/h', cc: 'kept' });

		const audit = await Org.sequelize!.query(`SELECT "action", "admin_id", "details" FROM cliq."audit_log" WHERE "target_id" = :org`,
			{ replacements: { org: org.id }, type: 'SELECT' as never }) as Array<{ action: string; admin_id: string; details: string }>;
		expect(audit).toHaveLength(1);
		expect(audit[0]!.action).toBe('channel.destination_changed');
		expect(JSON.parse(audit[0]!.details)).toMatchObject({ by: 'system', channel_id: channel, destination_id: d.both, type: 'email' });
		expect(audit[0]!.details).not.toContain('secret@x.test');
	});
});
