import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion } from './shared';

/**
 * A role is a named set of permission keys. Built-in roles (isSystem) are kept in sync with
 * config/permissions.ts on startup; custom roles are created from the dashboard.
 */
const roleSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 40, match: /^[a-z][a-z0-9_]*$/ },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    nameEnglish: { type: String, trim: true, maxlength: 80, default: '' },
    description: { type: String, trim: true, maxlength: 400, default: '' },
    level: { type: Number, required: true, min: 1, max: 100 },
    permissions: { type: [String], default: [] },
    isSystem: { type: Boolean, default: false },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export type Role = InferSchemaType<typeof roleSchema>;
export const RoleModel = model('Role', roleSchema);
