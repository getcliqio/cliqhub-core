import { ScopeMember, Scope } from '../models/index.js';
import { Op } from 'sequelize';
import { BaseRepository } from './base_repository.js';

export class ScopeMemberRepository extends BaseRepository<ScopeMember> {
    protected readonly model = ScopeMember;
    async find_by_scope_and_user(scope_id: string, user_id: string) {
        return ScopeMember.findOne({ where: { scope_id, user_id }, raw: true });
    }

    /** Who is assigned to each of `scope_ids` (scope id → user ids; scopes with nobody are absent). */
    async user_ids_by_scope(scope_ids: string[]): Promise<Map<string, string[]>> {
        const out = new Map<string, string[]>();
        if (scope_ids.length === 0) return out;
        const rows = await ScopeMember.findAll({ where: { scope_id: { [Op.in]: scope_ids } }, attributes: ['scope_id', 'user_id'], raw: true });
        for (const r of rows) {
            const id = String(r.scope_id);
            out.set(id, [...(out.get(id) ?? []), String(r.user_id)]);
        }
        return out;
    }

    async create(scope_id: string, user_id: string): Promise<void> {
        await ScopeMember.create({ scope_id, user_id });
    }

    async create_on_conflict_ignore(scope_id: string, user_id: string): Promise<void> {
        await ScopeMember.findOrCreate({
            where: { scope_id, user_id },
            defaults: { scope_id, user_id },
        });
    }

    async delete_by_scope_and_user(scope_id: string, user_id: string): Promise<number> {
        return ScopeMember.destroy({ where: { scope_id, user_id } });
    }

    async delete_by_scope_id(scope_id: string): Promise<void> {
        await ScopeMember.destroy({ where: { scope_id } });
    }

    async delete_by_user_and_org_scopes(user_id: string, org_id: string): Promise<void> {
        const scopes = await Scope.findAll({
            where: { org_id },
            attributes: ['id'],
            raw: true,
        });
        if (scopes.length === 0) return;
        const scope_ids = scopes.map(s => s.id);
        await ScopeMember.destroy({
            where: { user_id, scope_id: { [Op.in]: scope_ids } },
        });
    }
}
