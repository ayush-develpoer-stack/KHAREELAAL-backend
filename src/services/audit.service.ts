import type { Request } from 'express';
import { AuditLogModel } from '../models/AuditLog';
import { logger } from '../utils/logger';
import { privacyHash } from '../utils/privacy';

/** Best effort: an audit write failure is logged but never fails the user's action. */
export async function recordAudit(req: Request, action: string, entity = '', entityId = '', meta: Record<string, unknown> = {}) {
  try {
    await AuditLogModel.create({
      actor: req.user?.id,
      actorName: req.user?.name || '',
      action,
      entity,
      entityId,
      meta,
      ipHash: req.ip ? privacyHash(req.ip, 'audit') : '',
    });
  } catch (err) {
    logger.error(`Audit log write failed for ${action}`, err);
  }
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface AuditFilter {
  action?: string;
  entity?: string;
  actor?: string;
  from?: Date;
  to?: Date;
}

export async function listAudit(page = 1, limit = 50, filter: AuditFilter = {}) {
  const query: Record<string, unknown> = {};
  if (filter.action) query.action = { $regex: `^${escapeRegex(filter.action)}`, $options: 'i' };
  if (filter.entity) query.entity = filter.entity;
  if (filter.actor) query.actorName = { $regex: escapeRegex(filter.actor), $options: 'i' };
  if (filter.from || filter.to) query.createdAt = { ...(filter.from && { $gte: filter.from }), ...(filter.to && { $lte: filter.to }) };
  const hasFilter = Object.keys(query).length > 0;
  const [items, total] = await Promise.all([
    AuditLogModel.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    hasFilter ? AuditLogModel.countDocuments(query) : AuditLogModel.estimatedDocumentCount(),
  ]);
  return { items, total };
}
