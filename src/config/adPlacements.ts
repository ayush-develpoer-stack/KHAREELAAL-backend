/**
 * Advertisement placements of the public website. The catalogue is code-owned (the website renders a
 * slot only where its key is used); admins control each placement's state in the database
 * (enabled, mode, rotation, devices, AdSense slot). Missing placements are created on startup;
 * existing ones are never overwritten.
 */

export const AD_PAGES = ['global', 'home', 'category', 'article'] as const;
export type AdPage = (typeof AD_PAGES)[number];

export const AD_DEVICES = ['desktop', 'mobile'] as const;
export type AdDevice = (typeof AD_DEVICES)[number];

/** direct = sponsored campaigns only · adsense = Google AdSense only · auto = a campaign if one is eligible, otherwise AdSense. */
export const PLACEMENT_MODES = ['direct', 'adsense', 'auto'] as const;
export type PlacementMode = (typeof PLACEMENT_MODES)[number];

/** Visual shape of the slot; decides which campaign types fit and the AdSense format. */
export const PLACEMENT_SHAPES = ['banner', 'box', 'inline', 'sticky'] as const;
export type PlacementShape = (typeof PLACEMENT_SHAPES)[number];

export interface PlacementDefinition {
  key: string;
  name: string;
  page: AdPage;
  location: string;
  shape: PlacementShape;
  devices: AdDevice[];
  /** Default state for a new installation. */
  enabled: boolean;
  /** Placements that may show several campaigns in turn. All others are exclusive (one campaign at a time). */
  rotation: boolean;
}

export const PLACEMENT_CATALOGUE: PlacementDefinition[] = [
  { key: 'header_top', name: 'Header Top Ad', page: 'global', location: 'Above the main header, every page', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'home_top', name: 'Homepage Top Ad', page: 'home', location: 'Homepage, below the navigation', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'home_main', name: 'Homepage Main Ad', page: 'home', location: 'Homepage, between featured news and latest news', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'home_middle', name: 'Homepage Middle Ad', page: 'home', location: 'Homepage, between category sections', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: true },
  { key: 'home_sidebar_top', name: 'Homepage Sidebar Top', page: 'home', location: 'Homepage right sidebar, top', shape: 'box', devices: ['desktop'], enabled: true, rotation: false },
  { key: 'home_sidebar_middle', name: 'Homepage Sidebar Middle', page: 'home', location: 'Homepage right sidebar, middle', shape: 'box', devices: ['desktop'], enabled: true, rotation: true },
  { key: 'home_sidebar_bottom', name: 'Homepage Sidebar Bottom', page: 'home', location: 'Homepage right sidebar, bottom', shape: 'box', devices: ['desktop'], enabled: true, rotation: true },
  { key: 'trending', name: 'Trending Section Ad', page: 'home', location: 'Homepage, below the trending list', shape: 'box', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'category_top', name: 'Category Top Ad', page: 'category', location: 'Category page, below the heading', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'category_middle', name: 'Category Middle Ad', page: 'category', location: 'Category page, between news cards', shape: 'inline', devices: ['desktop', 'mobile'], enabled: true, rotation: true },
  { key: 'article_top', name: 'Article Top Ad', page: 'article', location: 'Article page, below the metadata, before the content', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'article_incontent', name: 'Article In-content Ad', page: 'article', location: 'Article page, between paragraphs (after the 3rd)', shape: 'inline', devices: ['desktop', 'mobile'], enabled: true, rotation: true },
  { key: 'article_sidebar', name: 'Article Sidebar Ad', page: 'article', location: 'Article page right sidebar', shape: 'box', devices: ['desktop'], enabled: true, rotation: false },
  { key: 'article_bottom', name: 'Article Bottom Ad', page: 'article', location: 'Article page, after the content', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'footer_top', name: 'Footer Top Ad', page: 'global', location: 'Before the footer, every page', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'footer', name: 'Footer Ad', page: 'global', location: 'Inside the footer, every page', shape: 'banner', devices: ['desktop', 'mobile'], enabled: true, rotation: false },
  { key: 'mobile_sticky', name: 'Mobile Sticky Ad', page: 'global', location: 'Bottom of the screen on phones; dismissible (sponsored campaigns only)', shape: 'sticky', devices: ['mobile'], enabled: false, rotation: false },
];

export const PLACEMENT_KEYS = PLACEMENT_CATALOGUE.map((p) => p.key);

/** Placements where AdSense is never served (sticky units are limited to sponsored campaigns). */
export const DIRECT_ONLY_PLACEMENTS = ['mobile_sticky'];

export const AD_TYPES = ['image', 'banner', 'sponsored', 'text'] as const;
export type AdType = (typeof AD_TYPES)[number];

export const AD_STATUSES = ['active', 'paused'] as const;
