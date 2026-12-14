import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion } from './shared';

/**
 * Read-only mirror of the permission catalogue (config/permissions.ts), synced on startup so
 * the dashboard and reports can list permissions from the database.
 */
const permissionSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 60 },
    group: { type: String, trim: true, maxlength: 60, default: '' },
    label: { type: String, trim: true, maxlength: 160, default: '' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export type Permission = InferSchemaType<typeof permissionSchema>;
export const PermissionModel = model('Permission', permissionSchema);
