/**
 * izzi-auto-post-migration v1 — read-only export contract.
 *
 * These types describe the exact JSON document consumed by the Izzi AI importer
 * (the shape accepted since Izzi AI beta.56). The manifest is deliberately
 * closed: every key declared here is part of the contract and nothing outside
 * it is ever written.
 *
 * Credential material is permanently out of scope — see
 * `PERMANENTLY_EXCLUDED_FIELDS` in ./migration.selects.ts.
 */

export const MIGRATION_SCHEMA = 'izzi-auto-post-migration';
export const MIGRATION_VERSION = 1;

/** `name` of apps/api/package.json. beta.56 matches this string exactly. */
export const MIGRATION_SOURCE_APPLICATION = '@auto-post/api';

/**
 * `version` of apps/api/package.json. Kept as a literal rather than a runtime
 * `require` so the constant survives bundling; a test asserts the two agree.
 */
export const MIGRATION_SOURCE_APP_VERSION = '1.1.1';

/** Canonical `Date#toISOString()` output, e.g. `2026-08-24T09:15:00.000Z`. */
export type IsoDateString = string;

/** Supplies the single instant stamped into `source.exportedAt`. */
export type ExportClock = () => Date;

/** Root keys, in order. beta.56 rejects anything else at the top level. */
export const MIGRATION_ROOT_KEYS = ['schema', 'version', 'source', 'records'] as const;

/** `source` is an object, not a string — beta.56 changed this. */
export const MIGRATION_SOURCE_KEYS = [
  'application',
  'appVersion',
  'exportedAt',
  'workspace',
] as const;

/** The workspace identity lives inside `source`; there is no root `workspace`. */
export const MIGRATION_SOURCE_WORKSPACE_KEYS = ['id', 'name'] as const;

/**
 * Record collections in manifest order. The Izzi AI parser keys off these
 * names, so both the set and the order are part of the contract.
 */
export const MIGRATION_RECORD_KEYS = [
  'socialAccounts',
  'campaigns',
  'posts',
  'schedules',
  'mediaAssets',
  'templates',
  'hashtagSets',
  'rssSources',
  'analytics',
] as const;

export type MigrationRecordKey = (typeof MIGRATION_RECORD_KEYS)[number];

// ============================================================
// EXPORTED RECORDS (the JSON that leaves this process)
// ============================================================

/**
 * The exported workspace identity. It appears only inside `source`; a root
 * `workspace` key makes beta.56 reject the document.
 */
export interface ExportedSourceWorkspace {
  id: string;
  name: string;
}

export interface MigrationSource {
  application: typeof MIGRATION_SOURCE_APPLICATION;
  appVersion: string;
  /** The export instant, from the injected clock. */
  exportedAt: IsoDateString;
  workspace: ExportedSourceWorkspace;
}

/**
 * Token columns (`accessToken`, `refreshToken`) and `avatarUrl` are excluded,
 * and so is `workspaceId`: the tenant is named once, in `source.workspace`.
 */
export interface ExportedSocialAccount {
  id: string;
  platform: string;
  platformAccountId: string;
  displayName: string;
  username: string;
  status: string;
  tokenExpiresAt: IsoDateString | null;
}

export interface ExportedCampaign {
  id: string;
  name: string;
  description: string | null;
  kpiTarget: string | null;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

export interface ExportedPost {
  id: string;
  campaignId: string | null;
  title: string | null;
  content: string;
  contentType: string;
  status: string;
  scheduledAt: IsoDateString | null;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

/** `errorLog` is excluded: it can embed upstream provider payloads. */
export interface ExportedSchedule {
  id: string;
  postId: string;
  socialAccountId: string;
  platform: string;
  scheduledAt: IsoDateString;
  status: string;
  publishedPostId: string | null;
  publishedUrl: string | null;
  retryCount: number;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

/**
 * `url` and `key` are excluded: both are signed/bucket-scoped S3 locators.
 *
 * `mimeType` and `sizeBytes` are non-nullable here even though the legacy
 * columns are nullable, because beta.56 requires a non-empty `mimeType` and a
 * non-negative safe-integer `sizeBytes`. The mapper backfills the legacy nulls
 * with the documented sentinels in ./workspace-export.service.ts rather than
 * dropping the record.
 */
export interface ExportedMediaAsset {
  id: string;
  postId: string;
  type: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: IsoDateString;
}

export interface ExportedTemplate {
  id: string;
  name: string;
  content: string;
  platforms: string[];
  contentType: string;
}

export interface ExportedHashtagSet {
  id: string;
  name: string;
  hashtags: string[];
}

/**
 * `name` is non-nullable here for the same reason as `ExportedMediaAsset`:
 * beta.56 requires a non-empty name, while the legacy column is nullable.
 */
export interface ExportedRssSource {
  id: string;
  url: string;
  name: string;
  autoPost: boolean;
  platforms: string[];
  lastFetched: IsoDateString | null;
  isActive: boolean;
}

/** Keyed by `scheduleId`: beta.56 has no field for the analytics row id. */
export interface ExportedAnalytics {
  scheduleId: string;
  reach: number;
  impressions: number;
  engagement: number;
  views: number;
  watchTime: number;
  clicks: number;
  shares: number;
  comments: number;
  likes: number;
  saves: number;
}

export interface MigrationRecordsV1 {
  socialAccounts: ExportedSocialAccount[];
  campaigns: ExportedCampaign[];
  posts: ExportedPost[];
  schedules: ExportedSchedule[];
  mediaAssets: ExportedMediaAsset[];
  templates: ExportedTemplate[];
  hashtagSets: ExportedHashtagSet[];
  rssSources: ExportedRssSource[];
  analytics: ExportedAnalytics[];
}

export interface MigrationManifestV1 {
  schema: typeof MIGRATION_SCHEMA;
  version: typeof MIGRATION_VERSION;
  source: MigrationSource;
  records: MigrationRecordsV1;
}

// ============================================================
// DATABASE ROWS (what Prisma hands back before serialization)
// ============================================================
//
// Each row type mirrors its `*_SELECT` projection exactly: a column that is not
// projected is genuinely absent here, so a mapper cannot reach for it. Ordering
// columns (`createdAt`, `id`) are an exception — `orderBy` does not require the
// column to be selected, which is how e.g. `hashtagSets` stays ordered by
// `createdAt` without exporting it.

export interface WorkspaceRow {
  id: string;
  name: string;
}

export interface SocialAccountRow {
  id: string;
  platform: string;
  platformAccountId: string;
  displayName: string;
  username: string;
  status: string;
  tokenExpiresAt: Date | null;
}

export interface CampaignRow {
  id: string;
  name: string;
  description: string | null;
  kpiTarget: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PostRow {
  id: string;
  campaignId: string | null;
  title: string | null;
  content: string;
  contentType: string;
  status: string;
  scheduledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScheduleRow {
  id: string;
  postId: string;
  socialAccountId: string;
  platform: string;
  scheduledAt: Date;
  status: string;
  publishedPostId: string | null;
  publishedUrl: string | null;
  retryCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MediaAssetRow {
  id: string;
  postId: string;
  type: string;
  mimeType: string | null;
  sizeBytes: number | null;
  createdAt: Date;
}

export interface TemplateRow {
  id: string;
  name: string;
  content: string;
  platforms: string[];
  contentType: string;
}

export interface HashtagSetRow {
  id: string;
  name: string;
  hashtags: string[];
}

export interface RssSourceRow {
  id: string;
  url: string;
  name: string | null;
  autoPost: boolean;
  platforms: string[];
  lastFetched: Date | null;
  isActive: boolean;
}

export interface AnalyticsRow {
  scheduleId: string;
  reach: number;
  impressions: number;
  engagement: number;
  views: number;
  watchTime: number;
  clicks: number;
  shares: number;
  comments: number;
  likes: number;
  saves: number;
}

// ============================================================
// PRISMA SURFACE
// ============================================================
//
// The exporter is typed against the *smallest possible* structural view of the
// Prisma client: read-only delegates plus the transaction/lifecycle helpers.
// Declaring it here (rather than importing the generated `PrismaClient`) keeps
// the module compilable and unit-testable without `prisma generate`, and makes
// it impossible to reach a mutation API by accident — `tx.post.update` simply
// does not exist on these types.

export type ExactSelect = Readonly<Record<string, true>>;
export type DeterministicOrderBy = ReadonlyArray<Readonly<Record<string, 'asc'>>>;

export interface ReadFindFirstArgs {
  where: Readonly<Record<string, unknown>>;
  select: ExactSelect;
}

export interface ReadFindManyArgs {
  where: Readonly<Record<string, unknown>>;
  select: ExactSelect;
  orderBy: DeterministicOrderBy;
}

export interface ReadOnlyDelegate<TRow> {
  findFirst(args: ReadFindFirstArgs): Promise<TRow | null>;
  findMany(args: ReadFindManyArgs): Promise<TRow[]>;
}

export interface MigrationPrismaTransaction {
  /** Raw execution is only ever used for the read-only transaction guard. */
  $executeRawUnsafe(statement: string): Promise<number>;
  workspace: ReadOnlyDelegate<WorkspaceRow>;
  socialAccount: ReadOnlyDelegate<SocialAccountRow>;
  campaign: ReadOnlyDelegate<CampaignRow>;
  post: ReadOnlyDelegate<PostRow>;
  schedule: ReadOnlyDelegate<ScheduleRow>;
  mediaAsset: ReadOnlyDelegate<MediaAssetRow>;
  template: ReadOnlyDelegate<TemplateRow>;
  hashtagSet: ReadOnlyDelegate<HashtagSetRow>;
  rssSource: ReadOnlyDelegate<RssSourceRow>;
  analytics: ReadOnlyDelegate<AnalyticsRow>;
}

export interface MigrationPrismaClient {
  $transaction<TResult>(
    handler: (tx: MigrationPrismaTransaction) => Promise<TResult>,
  ): Promise<TResult>;
  $disconnect(): Promise<void>;
}
