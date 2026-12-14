import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion } from './shared';

/** Security-relevant actions (users, roles, settings, publishing). Kept for 1 year. */
const auditLogSchema = new Schema(
  {
    actor: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    actorName: { type: String, default: '' },
    action: { type: String, required: true, index: true },
    entity: { type: String, default: '' },
    entityId: { type: String, default: '' },
    meta: { type: Schema.Types.Mixed, default: {} },
    /** Hashed, never the raw IP. */
    ipHash: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: { transform: stripVersion }, minimize: false },
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 86400, name: 'audit_ttl' });

export type AuditLog = InferSchemaType<typeof auditLogSchema>;
export const AuditLogModel = model('AuditLog', auditLogSchema);
