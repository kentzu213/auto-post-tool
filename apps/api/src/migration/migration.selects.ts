import { DeterministicOrderBy, ExactSelect } from './migration.types';

/**
 * Exact select projections for the izzi-auto-post-migration v1 export.
 *
 * Two invariants hold for every constant below and are enforced by
 * `assertManifestContract` in ./workspace-export.service.ts:
 *
 *   1. The projection is exact — no `include`, no implicit `SELECT *`.
 *   2. The exported record's key list equals the projection's key list, in the
 *      same order, and that list is exactly what Izzi AI beta.56 accepts.
 *      Adding a column here therefore also changes the manifest, which makes an
 *      accidental credential leak a compile/test failure rather than a silent
 *      one.
 *
 * `workspaceId` is absent from every projection: beta.56 names the tenant once,
 * in `source.workspace`, and rejects records that repeat it. Tenant *scoping*
 * still happens in the `where` clause — the column is filtered on, not read.
 *
 * Ordering columns need no projection either: PostgreSQL can `ORDER BY` a
 * column the `SELECT` list omits, which is how `hashtagSets` and friends stay
 * deterministically ordered by `createdAt` without exporting it.
 */

export const WORKSPACE_SELECT = {
  id: true,
  name: true,
} as const satisfies ExactSelect;

export const SOCIAL_ACCOUNT_SELECT = {
  id: true,
  platform: true,
  platformAccountId: true,
  displayName: true,
  username: true,
  status: true,
  tokenExpiresAt: true,
} as const satisfies ExactSelect;

export const CAMPAIGN_SELECT = {
  id: true,
  name: true,
  description: true,
  kpiTarget: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies ExactSelect;

export const POST_SELECT = {
  id: true,
  campaignId: true,
  title: true,
  content: true,
  contentType: true,
  status: true,
  scheduledAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies ExactSelect;

export const SCHEDULE_SELECT = {
  id: true,
  postId: true,
  socialAccountId: true,
  platform: true,
  scheduledAt: true,
  status: true,
  publishedPostId: true,
  publishedUrl: true,
  retryCount: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies ExactSelect;

export const MEDIA_ASSET_SELECT = {
  id: true,
  postId: true,
  type: true,
  mimeType: true,
  sizeBytes: true,
  createdAt: true,
} as const satisfies ExactSelect;

export const TEMPLATE_SELECT = {
  id: true,
  name: true,
  content: true,
  platforms: true,
  contentType: true,
} as const satisfies ExactSelect;

export const HASHTAG_SET_SELECT = {
  id: true,
  name: true,
  hashtags: true,
} as const satisfies ExactSelect;

export const RSS_SOURCE_SELECT = {
  id: true,
  url: true,
  name: true,
  autoPost: true,
  platforms: true,
  lastFetched: true,
  isActive: true,
} as const satisfies ExactSelect;

export const ANALYTICS_SELECT = {
  scheduleId: true,
  reach: true,
  impressions: true,
  engagement: true,
  views: true,
  watchTime: true,
  clicks: true,
  shares: true,
  comments: true,
  likes: true,
  saves: true,
} as const satisfies ExactSelect;

/**
 * Deterministic ordering. `createdAt` gives operators a readable, meaningful
 * sequence; the `id` tiebreak makes the order total, because `createdAt` is not
 * unique and PostgreSQL is free to return equal keys in any physical order.
 */
export const CREATED_AT_ORDER: DeterministicOrderBy = [{ createdAt: 'asc' }, { id: 'asc' }];

/** `analytics` has no `createdAt` column; its primary key is already total. */
export const ID_ORDER: DeterministicOrderBy = [{ id: 'asc' }];

/**
 * Fields that must never appear in an export, by model. This list is a
 * permanent product decision, not a temporary omission:
 *
 *  - `User.password` / `User.twoFactorSecret`     — authentication secrets.
 *  - `SocialAccount.accessToken` / `refreshToken` — AES-256-GCM OAuth secrets.
 *  - `SocialAccount.avatarUrl`                    — third-party CDN locator.
 *  - `MediaAsset.url` / `MediaAsset.key`          — bucket-scoped S3 locators.
 *  - `Schedule.errorLog`                          — may embed provider payloads.
 *
 * Entire models are excluded as well — see `EXCLUDED_MODELS`.
 */
export const PERMANENTLY_EXCLUDED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  User: ['password', 'twoFactorSecret'],
  SocialAccount: ['accessToken', 'refreshToken', 'avatarUrl'],
  MediaAsset: ['url', 'key'],
  Schedule: ['errorLog'],
  ProviderCredential: ['clientId', 'clientSecret'],
};

/**
 * Keys that must never appear on an exported record, whatever the collection.
 *
 * The exact-projection check already makes these impossible; this list states
 * the intent directly, so the guard keeps holding even if a projection is
 * widened by mistake. `workspaceId` is here because beta.56 forbids it, the
 * rest because they are credential or locator material.
 */
export const GLOBALLY_FORBIDDEN_RECORD_FIELDS: readonly string[] = [
  'workspaceId',
  'accessToken',
  'refreshToken',
  'clientId',
  'clientSecret',
  'password',
  'twoFactorSecret',
  'avatarUrl',
  'errorLog',
  'key',
];

/**
 * Per-collection additions to the list above. `url` is legitimate feed
 * configuration on `rssSources` and a signed S3 locator on `mediaAssets`, so it
 * can only be banned per collection.
 */
export const FORBIDDEN_RECORD_FIELDS_BY_COLLECTION: Readonly<
  Record<string, readonly string[]>
> = {
  mediaAssets: ['url'],
};

/**
 * Models that are never read by the exporter. `ProviderCredential` holds
 * encrypted OAuth client secrets; the rest are operational data outside the v1
 * contract and are re-created by the target system.
 */
export const EXCLUDED_MODELS: readonly string[] = [
  'ProviderCredential',
  'InboxMessage',
  'Notification',
  'AuditLog',
  'User',
  'TeamMember',
  'PostVersion',
  'ApprovalRequest',
  'QuotaAssignment',
];
