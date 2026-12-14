import { Types } from 'mongoose';
import type { PermissionKey } from '../config/permissions';
import { NotificationModel } from '../models';
import { logger } from '../utils/logger';
import { findUserIdsWithPermission } from './rbac.service';

export interface NotificationInput {
  type: string;
  title: string;
  message?: string;
  link?: string;
  article?: string;
  submission?: string;
}

/** Best effort: a notification failure must never block the editorial action. */
export async function notifyUsers(userIds: (string | undefined | null)[], input: NotificationInput, exceptUserId?: string) {
  const ids = [...new Set(userIds.filter((id): id is string => Boolean(id) && id !== exceptUserId))];
  if (!ids.length) return;
  try {
    await NotificationModel.insertMany(ids.map((user) => ({ user, ...input })));
  } catch (err) {
    logger.error(`Notification "${input.type}" failed`, err);
  }
}

export async function notifyPermission(permission: PermissionKey, input: NotificationInput, exceptUserId?: string) {
  try {
    await notifyUsers(await findUserIdsWithPermission(permission), input, exceptUserId);
  } catch (err) {
    logger.error(`Notification "${input.type}" lookup failed`, err);
  }
}

export async function listNotifications(userId: string, opts: { unreadOnly?: boolean; limit?: number; page?: number } = {}) {
  const filter: Record<string, unknown> = { user: new Types.ObjectId(userId) };
  if (opts.unreadOnly) filter.readAt = { $exists: false };
  const limit = Math.min(Math.max(opts.limit || 30, 1), 100);
  const page = Math.max(opts.page || 1, 1);
  const [items, unread, total] = await Promise.all([
    NotificationModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    NotificationModel.countDocuments({ user: userId, readAt: { $exists: false } }),
    NotificationModel.countDocuments(filter),
  ]);
  return { items, unread, total, page, limit };
}

export async function markRead(userId: string, ids?: string[]) {
  const filter: Record<string, unknown> = { user: userId, readAt: { $exists: false } };
  if (ids?.length) filter._id = { $in: ids };
  const res = await NotificationModel.updateMany(filter, { $set: { readAt: new Date() } });
  return res.modifiedCount;
}
