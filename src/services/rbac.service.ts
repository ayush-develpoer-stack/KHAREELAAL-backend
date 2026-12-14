import {
  ADMIN_LEVEL,
  ADMIN_LEVEL_ONLY,
  ADMIN_ROLE,
  ALL_PERMISSIONS,
  PERMISSIONS,
  PERMISSION_KEYS,
  SUPER_ADMIN_ROLE,
  SYSTEM_ROLES,
  type PermissionKey,
} from '../config/permissions';
import { PermissionModel, RoleModel, UserModel } from '../models';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';

export interface ResolvedRole {
  key: string;
  name: string;
  level: number;
  permissions: string[];
}

/* ----------------------------------------------------------------------------
 * Permission cache. Roles change rarely; a short TTL keeps every request cheap while
 * still picking up edits made on another API instance within a few seconds.
 * ------------------------------------------------------------------------- */

const CACHE_TTL_MS = 15_000;
let cache: { at: number; roles: Map<string, ResolvedRole> } | null = null;

export function invalidateRoleCache() {
  cache = null;
}

async function loadRoles(): Promise<Map<string, ResolvedRole>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.roles;
  const docs = await RoleModel.find().lean();
  const roles = new Map<string, ResolvedRole>(
    docs.map((r) => [r.key, { key: r.key, name: r.name, level: r.level, permissions: r.permissions ?? [] }]),
  );
  cache = { at: Date.now(), roles };
  return roles;
}

/** Unknown roles resolve to "no permissions" so a deleted role can never grant access. */
export async function resolveRole(key: string): Promise<ResolvedRole> {
  const roles = await loadRoles();
  return roles.get(key) ?? { key, name: key, level: 0, permissions: [] };
}

export function hasPermission(permissions: readonly string[], permission: PermissionKey): boolean {
  return permissions.includes(ALL_PERMISSIONS) || permissions.includes(permission);
}

/** Expands the wildcard so the dashboard always receives a concrete list. */
export function expandPermissions(permissions: readonly string[]): PermissionKey[] {
  if (permissions.includes(ALL_PERMISSIONS)) return [...PERMISSION_KEYS];
  return PERMISSION_KEYS.filter((k) => permissions.includes(k));
}

/* ----------------------------------------------------------------------------
 * Bootstrap: runs on every start. Idempotent and safe on existing data.
 * ------------------------------------------------------------------------- */

export async function ensureRbacBootstrap() {
  // 1. Mirror the permission catalogue.
  await PermissionModel.bulkWrite(
    Object.entries(PERMISSIONS).map(([key, p]) => ({
      updateOne: { filter: { key }, update: { $set: { group: p.group, label: p.label } }, upsert: true },
    })),
  );
  await PermissionModel.deleteMany({ key: { $nin: PERMISSION_KEYS } });

  // 2. Built-in roles always match the code (their permissions are not editable).
  for (const role of SYSTEM_ROLES) {
    await RoleModel.updateOne(
      { key: role.key },
      { $set: { name: role.name, nameEnglish: role.nameEnglish, description: role.description, level: role.level, permissions: role.permissions, isSystem: true } },
      { upsert: true },
    );
  }
  // Custom roles may only reference permissions that still exist.
  await RoleModel.updateMany({ isSystem: false }, { $pull: { permissions: { $nin: PERMISSION_KEYS } } });
  invalidateRoleCache();

  // 3. Migration from the old two-role model (admin/editor): make sure someone can manage the system.
  if (!(await UserModel.exists({ role: SUPER_ADMIN_ROLE, isActive: true }))) {
    const firstAdmin = await UserModel.findOne({ role: ADMIN_ROLE, isActive: true }).sort({ createdAt: 1 });
    if (firstAdmin) {
      firstAdmin.role = SUPER_ADMIN_ROLE;
      await firstAdmin.save();
      logger.info(`RBAC: promoted the first admin (${firstAdmin.email}) to super admin`);
    }
  }
}

/* ----------------------------------------------------------------------------
 * Hierarchy rules for managing users and roles.
 * ------------------------------------------------------------------------- */

export interface Actor {
  id: string;
  roleLevel: number;
  permissions: string[];
}

/** May `actor` create/edit/deactivate a user who has (or will get) `targetRoleKey`? */
export async function assertCanManageRole(actor: Actor, targetRoleKey: string) {
  const target = await RoleModel.findOne({ key: targetRoleKey }).lean();
  if (!target) throw ApiError.badRequest('This role does not exist');
  const isSuper = actor.permissions.includes(ALL_PERMISSIONS);
  if (isSuper) return target;
  if (target.level >= ADMIN_LEVEL && !hasPermission(actor.permissions, 'admins.manage')) {
    throw ApiError.forbidden('Only a Super Admin can create or change admin-level accounts');
  }
  if (target.level >= actor.roleLevel) throw ApiError.forbidden('You cannot assign a role at or above your own level');
  return target;
}

export interface RoleInput {
  key?: string;
  name: string;
  nameEnglish?: string;
  description?: string;
  level: number;
  permissions: string[];
}

function sanitiseRolePermissions(level: number, permissions: string[]): string[] {
  const valid = permissions.filter((p): p is PermissionKey => (PERMISSION_KEYS as string[]).includes(p));
  const allowed = level >= ADMIN_LEVEL ? valid : valid.filter((p) => !ADMIN_LEVEL_ONLY.includes(p));
  return [...new Set(allowed)];
}

export async function listRoles() {
  const [roles, counts] = await Promise.all([
    RoleModel.find().sort({ level: -1, name: 1 }).lean(),
    UserModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
  ]);
  const byRole = Object.fromEntries(counts.map((c) => [c._id, c.count]));
  return roles.map((r) => ({ ...r, permissions: expandPermissions(r.permissions ?? []), userCount: byRole[r.key] || 0 }));
}

export async function createRole(input: RoleInput & { key: string }, actor: Actor) {
  if (input.level >= actor.roleLevel && !actor.permissions.includes(ALL_PERMISSIONS)) {
    throw ApiError.forbidden('You cannot create a role at or above your own level');
  }
  if (await RoleModel.exists({ key: input.key })) throw ApiError.conflict('A role with this key already exists');
  const role = await RoleModel.create({ ...input, permissions: sanitiseRolePermissions(input.level, input.permissions), isSystem: false });
  invalidateRoleCache();
  return role;
}

export async function updateRole(id: string, input: Partial<RoleInput>, actor: Actor) {
  const role = await RoleModel.findById(id);
  if (!role) throw ApiError.notFound('Role not found');
  if (role.isSystem) throw ApiError.badRequest('Built-in roles cannot be changed. Create a new role instead.');
  const isSuper = actor.permissions.includes(ALL_PERMISSIONS);
  const level = input.level ?? role.level;
  if (!isSuper && (role.level >= actor.roleLevel || level >= actor.roleLevel)) {
    throw ApiError.forbidden('You cannot change a role at or above your own level');
  }
  if (input.name !== undefined) role.name = input.name;
  if (input.nameEnglish !== undefined) role.nameEnglish = input.nameEnglish;
  if (input.description !== undefined) role.description = input.description;
  role.level = level;
  role.permissions = sanitiseRolePermissions(level, input.permissions ?? role.permissions);
  await role.save();
  invalidateRoleCache();
  // Permissions are resolved per request, so users with this role get the new rights immediately.
  return role;
}

export async function deleteRole(id: string) {
  const role = await RoleModel.findById(id);
  if (!role) throw ApiError.notFound('Role not found');
  if (role.isSystem) throw ApiError.badRequest('Built-in roles cannot be deleted');
  const users = await UserModel.countDocuments({ role: role.key });
  if (users) throw ApiError.conflict(`This role has ${users} user(s). Change their role first.`, 'ROLE_IN_USE');
  await role.deleteOne();
  invalidateRoleCache();
}

/** Users holding a permission (for notifications). Super admins are included. */
export async function findUserIdsWithPermission(permission: PermissionKey): Promise<string[]> {
  const roles = await RoleModel.find({ $or: [{ permissions: permission }, { permissions: ALL_PERMISSIONS }] }).select('key').lean();
  if (!roles.length) return [];
  const users = await UserModel.find({ role: { $in: roles.map((r) => r.key) }, isActive: true }).select('_id').lean();
  return users.map((u) => String(u._id));
}
