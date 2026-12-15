/**
 * Permission catalogue and the built-in roles.
 *
 * Permissions are the unit of authorisation: every protected route checks a permission,
 * never a role name. Roles are stored in MongoDB (see Role model) so new roles can be
 * added from the dashboard; the built-in ones below are created/updated on startup.
 */

export const PERMISSIONS = {
  // Dashboard
  'dashboard.access': { group: 'Dashboard', label: 'Sign in to the dashboard' },

  // Articles
  'articles.create': { group: 'Articles', label: 'Write new articles' },
  'articles.edit_own': { group: 'Articles', label: 'Edit own draft articles' },
  'articles.view_all': { group: 'Articles', label: 'View all articles' },
  'articles.edit_any': { group: 'Articles', label: 'Edit any article' },
  'articles.submit': { group: 'Articles', label: 'Submit articles for review' },
  'articles.review': { group: 'Articles', label: 'Review: approve / request changes / reject' },
  'articles.approve': { group: 'Articles', label: 'Final approval (admin)' },
  'articles.publish': { group: 'Articles', label: 'Publish / schedule / archive' },
  'articles.flags': { group: 'Articles', label: 'Set breaking / featured / trending flags' },
  'articles.delete': { group: 'Articles', label: 'Permanently delete articles' },
  'articles.translate': { group: 'Articles', label: 'Prepare English translations' },

  // Taxonomy & media
  'categories.manage': { group: 'Content', label: 'Categories and navigation' },
  'tags.manage': { group: 'Content', label: 'Create / edit / delete tags' },
  'authors.manage': { group: 'Content', label: 'Manage authors (bylines)' },
  'media.upload': { group: 'Content', label: 'Upload images' },
  'media.manage': { group: 'Content', label: 'Manage media library (delete)' },

  // AI
  'ai.use': { group: 'AI', label: 'Generate content with AI' },
  'ai.stats': { group: 'AI', label: 'View AI usage statistics' },
  'automation.view': { group: 'AI', label: 'AI News Automation: view collected news and the approval queue' },
  'automation.manage': { group: 'AI', label: 'AI News Automation: manage sources, limits and settings' },

  // Public submissions
  'submissions.view': { group: 'Reader submissions', label: 'View reader submissions' },
  'submissions.manage': { group: 'Reader submissions', label: 'Approve / reject reader submissions' },

  // Insights
  'analytics.view': { group: 'Reports', label: 'View analytics' },
  'reports.view': { group: 'Reports', label: 'View reports' },
  'reports.export': { group: 'Reports', label: 'Download report CSVs' },

  // Social media
  'social.view': { group: 'Social media', label: 'Social media: view posts, accounts and publishing history' },
  'social.publish': { group: 'Social media', label: 'Social media: edit captions, approve, publish and retry posts' },
  'social.manage': { group: 'Social media', label: 'Social media: connect accounts and change settings' },

  // Newsletter
  'newsletter.manage': { group: 'Newsletter', label: 'Manage subscribers and send newsletters' },

  // Advertising
  'ads.view': { group: 'Advertising', label: 'View advertisement performance' },
  'ads.manage': { group: 'Advertising', label: 'Manage advertisements, placements and AdSense' },

  // Site
  'seo.manage': { group: 'Website', label: 'SEO settings' },
  'settings.manage': { group: 'Website', label: 'Website settings' },
  'scheduler.view': { group: 'Website', label: 'View schedule' },
  'scheduler.manage': { group: 'Website', label: 'Run / retry scheduled jobs' },

  // People
  'users.view': { group: 'Team', label: 'View staff list' },
  'users.manage': { group: 'Team', label: 'Add / edit staff' },
  'admins.manage': { group: 'Team', label: 'Add / edit admins' },
  'roles.manage': { group: 'Team', label: 'Change roles and permissions' },
  'system.manage': { group: 'Team', label: 'System configuration' },
} as const;

export type PermissionKey = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

/** Wildcard granted only to the super admin. */
export const ALL_PERMISSIONS = '*';

export interface RoleDefinition {
  key: string;
  name: string;
  nameEnglish: string;
  description: string;
  /** Higher level = more senior. A user can only manage users/roles below their own level. */
  level: number;
  permissions: (PermissionKey | typeof ALL_PERMISSIONS)[];
}

export const SUPER_ADMIN_ROLE = 'super_admin';
export const ADMIN_ROLE = 'admin';
export const EDITOR_ROLE = 'editor';
export const REPORTER_ROLE = 'reporter';
export const CONTRIBUTOR_ROLE = 'contributor';

export const SYSTEM_ROLES: RoleDefinition[] = [
  {
    key: SUPER_ADMIN_ROLE,
    name: 'Super Admin',
    nameEnglish: 'Super Admin',
    description: 'Full control: admins, roles, settings and everything else.',
    level: 100,
    permissions: [ALL_PERMISSIONS],
  },
  {
    key: ADMIN_ROLE,
    name: 'Admin',
    nameEnglish: 'Admin',
    description: 'Manages the editorial team and staff; final approval and publishing.',
    level: 80,
    permissions: [
      'dashboard.access',
      'articles.create', 'articles.edit_own', 'articles.view_all', 'articles.edit_any', 'articles.submit',
      'articles.review', 'articles.approve', 'articles.publish', 'articles.flags', 'articles.delete', 'articles.translate',
      'categories.manage', 'tags.manage', 'authors.manage', 'media.upload', 'media.manage',
      'ai.use', 'ai.stats', 'automation.view', 'automation.manage',
      'social.view', 'social.publish', 'social.manage',
      'submissions.view', 'submissions.manage',
      'analytics.view', 'reports.view', 'reports.export',
      'newsletter.manage',
      'ads.view', 'ads.manage',
      'seo.manage', 'scheduler.view', 'scheduler.manage',
      'users.view', 'users.manage',
    ],
  },
  {
    key: EDITOR_ROLE,
    name: 'Editor',
    nameEnglish: 'Editor',
    description: 'Reviews and corrects reporters\' articles and forwards them to admins. Cannot publish directly.',
    level: 60,
    permissions: [
      'dashboard.access',
      'articles.create', 'articles.edit_own', 'articles.view_all', 'articles.edit_any', 'articles.submit',
      'articles.review', 'articles.translate',
      'tags.manage', 'media.upload',
      'ai.use', 'automation.view', 'social.view', 'social.publish',
      'submissions.view',
      'reports.view', 'scheduler.view',
    ],
  },
  {
    key: REPORTER_ROLE,
    name: 'Employee / Reporter',
    nameEnglish: 'Employee / Reporter',
    description: 'Writes articles, drafts with AI, adds images and submits for review.',
    level: 40,
    permissions: ['dashboard.access', 'articles.create', 'articles.edit_own', 'articles.submit', 'media.upload', 'ai.use'],
  },
  {
    key: CONTRIBUTOR_ROLE,
    name: 'Contributor / Public user',
    nameEnglish: 'Contributor / Public user',
    description: 'Can only send stories through the public portal. No dashboard access.',
    level: 10,
    permissions: [],
  },
];

/** Permissions that must never be granted to roles below admin level, whatever a role editor selects. */
export const ADMIN_LEVEL_ONLY: PermissionKey[] = ['articles.approve', 'articles.publish', 'admins.manage', 'roles.manage', 'system.manage'];
export const ADMIN_LEVEL = 80;
