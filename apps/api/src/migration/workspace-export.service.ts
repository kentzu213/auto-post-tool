import { MigrationExportError } from './migration.errors';
import {
  ANALYTICS_SELECT,
  CAMPAIGN_SELECT,
  CREATED_AT_ORDER,
  FORBIDDEN_RECORD_FIELDS_BY_COLLECTION,
  GLOBALLY_FORBIDDEN_RECORD_FIELDS,
  HASHTAG_SET_SELECT,
  ID_ORDER,
  MEDIA_ASSET_SELECT,
  POST_SELECT,
  RSS_SOURCE_SELECT,
  SCHEDULE_SELECT,
  SOCIAL_ACCOUNT_SELECT,
  TEMPLATE_SELECT,
  WORKSPACE_SELECT,
} from './migration.selects';
import {
  AnalyticsRow,
  CampaignRow,
  ExactSelect,
  ExportClock,
  ExportedAnalytics,
  ExportedCampaign,
  ExportedHashtagSet,
  ExportedMediaAsset,
  ExportedPost,
  ExportedRssSource,
  ExportedSchedule,
  ExportedSocialAccount,
  ExportedSourceWorkspace,
  ExportedTemplate,
  HashtagSetRow,
  IsoDateString,
  MIGRATION_RECORD_KEYS,
  MIGRATION_ROOT_KEYS,
  MIGRATION_SCHEMA,
  MIGRATION_SOURCE_APPLICATION,
  MIGRATION_SOURCE_APP_VERSION,
  MIGRATION_SOURCE_KEYS,
  MIGRATION_SOURCE_WORKSPACE_KEYS,
  MIGRATION_VERSION,
  MediaAssetRow,
  MigrationManifestV1,
  MigrationPrismaClient,
  PostRow,
  RssSourceRow,
  ScheduleRow,
  SocialAccountRow,
  TemplateRow,
  WorkspaceRow,
} from './migration.types';

/**
 * The first application statement inside the export transaction.
 *
 * PostgreSQL only accepts `SET TRANSACTION READ ONLY` before the first query of
 * a transaction, which is why it runs ahead of every read below. From that
 * point on the database itself rejects any write this process could attempt,
 * independently of the read-only Prisma types.
 *
 * The statement is a module-level constant with no interpolation, so
 * `$executeRawUnsafe` carries no injection surface here; the tagged-template
 * raw variant would try to prepare `SET TRANSACTION`, which PostgreSQL does not
 * accept as a prepared statement.
 */
export const READ_ONLY_TRANSACTION_STATEMENT = 'SET TRANSACTION READ ONLY';

/** Two-space indent + trailing newline: stable bytes, reviewable diffs. */
const JSON_INDENT = 2;

/** `YYYY-MM-DDTHH:MM:SS.sssZ` — the only timestamp form beta.56 accepts. */
export const CANONICAL_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The UUID rule the beta.56 parser applies.
 *
 * Canonical 8-4-4-4-12 hexadecimal shape *plus* the RFC 4122 nibbles: the
 * version nibble that opens the third group must be `1`-`5`, and the variant
 * nibble that opens the fourth group must be one of `8`, `9`, `a`, `b`. A
 * shape-only match is therefore not enough — `…-0000-…` or `…-4000-c000-…` is
 * rejected. The `i` flag is what makes the hex, the version and the variant
 * classes case-insensitive together.
 *
 * Every `id`, and every id-shaped reference between records (`postId`,
 * `socialAccountId`, `campaignId`, `scheduleId`), must match. Platform-issued
 * ids such as `schedules.publishedPostId` are *not* UUIDs and are validated as
 * plain nullable strings instead.
 *
 * This is stricter than the CLI's `--workspace` shape check, deliberately: the
 * CLI guards a lookup key, this guards a value the importer parses.
 */
export const BETA56_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Length and cardinality ceilings enforced by the beta.56 parser.
 *
 * The keys carry the parser's own constant names so the whole set can be
 * reconciled against
 * `apps/desktop/src/main/customer-marketing/customer-marketing-legacy-import.ts`
 * in one place. Exceeding any of them fails the export closed
 * (`manifest_contract_violation`) rather than producing a document the
 * fail-closed importer would reject on the other side.
 */
export const BETA56_VALUE_LIMITS = {
  /** Label-shaped columns: names, statuses, MIME types, usernames, titles. */
  MAX_SHORT_STRING: 512,
  /** Locator columns: `rssSources.url`, `schedules.publishedUrl`. */
  MAX_URL_STRING: 2048,
  /** Free-text columns: post/template bodies, descriptions, KPI blobs. */
  MAX_CONTENT_STRING: 100_000,
  /** Items in an ordinary string array, i.e. every `platforms` array. */
  MAX_STRING_ARRAY_ITEMS: 64,
  /** Items in a `hashtags` array, which the parser allows to be far longer. */
  MAX_HASHTAG_ARRAY_ITEMS: 256,
  /** Records in a single `records.<collection>` array. */
  MAX_RECORDS_PER_COLLECTION: 10_000,
} as const;

// ------------------------------------------------------------
// Legacy value backfill
//
// Three legacy columns are nullable while beta.56 requires a value. Dropping
// the affected rows would silently lose data, and emitting `null` would be
// rejected by the importer, so each null is replaced by an explicit, documented
// sentinel. The substitutions are pure functions of data already in the
// manifest, so the export stays deterministic, and none of them reads the media
// `url`/`key` columns — those are never projected in the first place.
// ------------------------------------------------------------

/**
 * `mediaAssets.mimeType` when the legacy column is null.
 *
 * The generic "unknown binary" type is used deliberately rather than guessing
 * from `type` or from the excluded object key: the record keeps its `type`
 * discriminator, so nothing is lost and nothing is fabricated.
 */
export const LEGACY_MEDIA_MIME_TYPE = 'application/octet-stream';

/** `mediaAssets.sizeBytes` when the legacy column is null: "size unknown". */
export const LEGACY_MEDIA_SIZE_BYTES = 0;

/** Prefix of the synthesised `rssSources.name`; grep-able after an import. */
export const LEGACY_RSS_SOURCE_NAME_PREFIX = 'Untitled RSS source ';

/**
 * The feed id, not its URL, keys the synthesised name: it is stable across
 * exports and unique per record, and it keeps the locator out of a field the
 * importer surfaces as a user-facing label.
 */
export function legacyRssSourceName(id: string): string {
  return `${LEGACY_RSS_SOURCE_NAME_PREFIX}${id}`;
}

/**
 * The default clock. It is a parameter rather than a direct `new Date()` call
 * inside the mapper so that tests can pin `source.exportedAt` and assert the
 * rest of the document is a pure function of the data.
 */
export const SYSTEM_CLOCK: ExportClock = () => new Date();

/**
 * Read the clock exactly once per export and canonicalise it.
 *
 * A clock that returns a non-Date or an Invalid Date would otherwise surface as
 * a bare `RangeError` from `toISOString()`, or worse, as `null` in the
 * document; both are caught here instead.
 */
function readExportClock(clock: ExportClock): IsoDateString {
  const now = clock();

  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new MigrationExportError(
      'invalid_export_clock',
      'the export clock must return a valid Date',
    );
  }

  return now.toISOString();
}

function toIso(value: Date): IsoDateString {
  return value.toISOString();
}

function toIsoOrNull(value: Date | null | undefined): IsoDateString | null {
  return value === null || value === undefined ? null : value.toISOString();
}

/**
 * Nullable columns stay `null` — never `undefined`, which `JSON.stringify`
 * would silently drop and the Izzi AI parser would read as "field absent".
 */
function orNull<T>(value: T | null | undefined): T | null {
  return value === null || value === undefined ? null : value;
}

/**
 * Substitute `fallback` for a legacy string that is absent.
 *
 * Only `null`/`undefined` is absent. A blank string is *not*: beta.56 does not
 * trim, so `"   "` is a three-character string the parser accepts verbatim, and
 * substituting a sentinel for it would rewrite data the importer would have
 * taken. `""` is a present-but-invalid value and is likewise returned untouched
 * so the value contract can fail closed on it with a precise message, rather
 * than being papered over by a silent substitution. The same holds for values
 * that are not strings at all.
 */
function legacyText(value: unknown, fallback: string): string {
  if (value === null || value === undefined) {
    return fallback;
  }
  return value as string;
}

// ------------------------------------------------------------
// Row -> exported record mappers
//
// Key order matches the matching *_SELECT constant exactly; that equality is
// asserted at runtime by assertManifestContract().
// ------------------------------------------------------------

function mapSourceWorkspace(row: WorkspaceRow): ExportedSourceWorkspace {
  return {
    id: row.id,
    name: row.name,
  };
}

function mapSocialAccount(row: SocialAccountRow): ExportedSocialAccount {
  return {
    id: row.id,
    platform: row.platform,
    platformAccountId: row.platformAccountId,
    displayName: row.displayName,
    username: row.username,
    status: row.status,
    tokenExpiresAt: toIsoOrNull(row.tokenExpiresAt),
  };
}

function mapCampaign(row: CampaignRow): ExportedCampaign {
  return {
    id: row.id,
    name: row.name,
    description: orNull(row.description),
    kpiTarget: orNull(row.kpiTarget),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapPost(row: PostRow): ExportedPost {
  return {
    id: row.id,
    campaignId: orNull(row.campaignId),
    title: orNull(row.title),
    content: row.content,
    contentType: row.contentType,
    status: row.status,
    scheduledAt: toIsoOrNull(row.scheduledAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapSchedule(row: ScheduleRow): ExportedSchedule {
  return {
    id: row.id,
    postId: row.postId,
    socialAccountId: row.socialAccountId,
    platform: row.platform,
    scheduledAt: toIso(row.scheduledAt),
    status: row.status,
    publishedPostId: orNull(row.publishedPostId),
    publishedUrl: orNull(row.publishedUrl),
    retryCount: row.retryCount,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapMediaAsset(row: MediaAssetRow): ExportedMediaAsset {
  return {
    id: row.id,
    postId: row.postId,
    type: row.type,
    // Legacy nulls become documented sentinels; a *present* but invalid value
    // (empty, negative, fractional, non-finite) is left alone and fails the
    // contract rather than being quietly replaced.
    mimeType: legacyText(row.mimeType, LEGACY_MEDIA_MIME_TYPE),
    sizeBytes: row.sizeBytes ?? LEGACY_MEDIA_SIZE_BYTES,
    createdAt: toIso(row.createdAt),
  };
}

function mapTemplate(row: TemplateRow): ExportedTemplate {
  return {
    id: row.id,
    name: row.name,
    content: row.content,
    // Copy the PostgreSQL array: order is author-defined data, so it is
    // preserved rather than sorted.
    platforms: [...row.platforms],
    contentType: row.contentType,
  };
}

function mapHashtagSet(row: HashtagSetRow): ExportedHashtagSet {
  return {
    id: row.id,
    name: row.name,
    hashtags: [...row.hashtags],
  };
}

function mapRssSource(row: RssSourceRow): ExportedRssSource {
  return {
    id: row.id,
    url: row.url,
    name: legacyText(row.name, legacyRssSourceName(row.id)),
    autoPost: row.autoPost,
    platforms: [...row.platforms],
    lastFetched: toIsoOrNull(row.lastFetched),
    isActive: row.isActive,
  };
}

function mapAnalytics(row: AnalyticsRow): ExportedAnalytics {
  return {
    scheduleId: row.scheduleId,
    reach: row.reach,
    impressions: row.impressions,
    engagement: row.engagement,
    views: row.views,
    watchTime: row.watchTime,
    clicks: row.clicks,
    shares: row.shares,
    comments: row.comments,
    likes: row.likes,
    saves: row.saves,
  };
}

// ------------------------------------------------------------
// Contract guard
// ------------------------------------------------------------

function violation(message: string): MigrationExportError {
  return new MigrationExportError('manifest_contract_violation', message);
}

/** Exact key list, in order — not a subset check. */
function assertExactKeys(label: string, value: object, expected: readonly string[]): void {
  const actual = Object.keys(value);
  const matches =
    actual.length === expected.length && actual.every((key, index) => key === expected[index]);

  if (!matches) {
    throw violation(
      `${label} keys must be exactly [${expected.join(', ')}], got [${actual.join(', ')}]`,
    );
  }
}

function assertProjection(label: string, record: object, select: ExactSelect): void {
  const actual = Object.keys(record);
  const expected = Object.keys(select);
  const matches =
    actual.length === expected.length && actual.every((key, index) => key === expected[index]);

  if (!matches) {
    throw violation(
      `${label} does not match its exact select projection ` +
        `(expected [${expected.join(', ')}], got [${actual.join(', ')}])`,
    );
  }
}

/**
 * Redundant with the projection check, and deliberately so: it states the
 * credential and tenant bans directly, so widening a projection by mistake
 * fails with a message that names the leak rather than a key-list diff.
 */
function assertNoForbiddenFields(label: string, record: object, collection: string): void {
  const banned = new Set<string>([
    ...GLOBALLY_FORBIDDEN_RECORD_FIELDS,
    ...(FORBIDDEN_RECORD_FIELDS_BY_COLLECTION[collection] ?? []),
  ]);

  for (const key of Object.keys(record)) {
    if (banned.has(key)) {
      throw violation(`${label} carries forbidden field "${key}"`);
    }
  }
}

// ------------------------------------------------------------
// Value contract
//
// The projection checks above prove the manifest has the right *keys*. These
// prove it carries values beta.56 will accept, so invalid source data fails here
// — inside exportWorkspace(), before the CLI opens the destination — instead of
// at import time on the other side of a hand-off.
//
// No validator interpolates the value it rejected. Messages carry the field
// path, the expected rule and, at most, a type name or a length, so a contract
// failure never turns a post body or a feed URL into a log line.
// ------------------------------------------------------------

/** Names a value's type without revealing it. `null` and arrays are distinct. */
function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function assertUuid(label: string, value: unknown): void {
  if (typeof value !== 'string') {
    throw violation(`${label} must be a UUID string (got ${describeType(value)})`);
  }
  if (!BETA56_UUID_PATTERN.test(value)) {
    throw violation(
      `${label} must be a canonical 8-4-4-4-12 UUID with version nibble 1-5 and ` +
        `variant nibble 8/9/a/b (got a ${value.length}-character string)`,
    );
  }
}

function assertNullableUuid(label: string, value: unknown): void {
  if (value === null) {
    return;
  }
  assertUuid(label, value);
}

function assertString(label: string, value: unknown, maxLength: number): void {
  if (typeof value !== 'string') {
    throw violation(`${label} must be a string (got ${describeType(value)})`);
  }
  if (value.length > maxLength) {
    throw violation(`${label} must be at most ${maxLength} characters (got ${value.length})`);
  }
}

/**
 * Required and `length > 0` — measured on the raw string.
 *
 * beta.56 does not trim, so `""` is the only rejected blank: `"   "` is a
 * perfectly valid three-character value on the importer's side, and rejecting
 * it here would fail an export the importer would have accepted.
 */
function assertNonEmptyString(label: string, value: unknown, maxLength: number): void {
  assertString(label, value, maxLength);
  if ((value as string).length === 0) {
    throw violation(`${label} must be a non-empty string`);
  }
}

/**
 * `null` is accepted; `undefined` is not — it would vanish from the JSON.
 *
 * When a value *is* present it is held to the same rule as a required string:
 * the parser's nullable readers return `null` for null and otherwise demand a
 * non-empty string, so `""` fails here rather than crossing the hand-off.
 */
function assertNullableString(label: string, value: unknown, maxLength: number): void {
  if (value === null) {
    return;
  }
  assertNonEmptyString(label, value, maxLength);
}

/**
 * A canonical `Date#toISOString()` string.
 *
 * The NaN check is load-bearing: a value such as `2026-13-45T99:99:99.999Z`
 * satisfies the regex but parses to an Invalid Date, and calling
 * `toISOString()` on it throws a bare `RangeError` that would escape the
 * contract guard uncaught. Round-tripping afterwards additionally rejects
 * values the parser silently rolls over, e.g. `2026-02-30T00:00:00.000Z`.
 */
function assertCanonicalIso(label: string, value: unknown): void {
  if (typeof value !== 'string') {
    throw violation(
      `${label} must be a canonical ISO-8601 UTC timestamp (got ${describeType(value)})`,
    );
  }
  if (!CANONICAL_ISO_PATTERN.test(value)) {
    throw violation(`${label} must be a canonical ISO-8601 UTC timestamp`);
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw violation(`${label} is shaped like a timestamp but is not a real UTC instant`);
  }
  if (parsed.toISOString() !== value) {
    throw violation(`${label} must be a canonical ISO-8601 UTC timestamp`);
  }
}

function assertNullableCanonicalIso(label: string, value: unknown): void {
  if (value === null) {
    return;
  }
  assertCanonicalIso(label, value);
}

/**
 * The parser's `isSafeNumber` rule: finite and not negative. That is all.
 *
 * Deliberately *no* `MAX_SAFE_INTEGER` ceiling and no integrality requirement —
 * beta.56 accepts any finite non-negative number for the analytics metrics,
 * fractions included, and imposing a tighter rule here would fail exports the
 * importer would have taken.
 */
function assertFiniteNonNegativeNumber(label: string, value: unknown): void {
  if (typeof value !== 'number') {
    throw violation(`${label} must be a number (got ${describeType(value)})`);
  }
  if (!Number.isFinite(value)) {
    throw violation(`${label} must be a finite number`);
  }
  if (value < 0) {
    throw violation(`${label} must not be negative`);
  }
}

/**
 * The stricter rule beta.56 applies to the two counters it stores as integers,
 * `schedules.retryCount` and `mediaAssets.sizeBytes`: a non-negative *safe*
 * integer, so it round-trips through JSON without losing precision.
 */
function assertSafeNonNegativeInteger(label: string, value: unknown): void {
  if (typeof value !== 'number') {
    throw violation(`${label} must be a number (got ${describeType(value)})`);
  }
  if (!Number.isFinite(value)) {
    throw violation(`${label} must be a finite number`);
  }
  if (value < 0) {
    throw violation(`${label} must not be negative`);
  }
  if (!Number.isInteger(value)) {
    throw violation(`${label} must be a whole number`);
  }
  if (!Number.isSafeInteger(value)) {
    throw violation(`${label} must be within the safe-integer range`);
  }
}

function assertBoolean(label: string, value: unknown): void {
  if (typeof value !== 'boolean') {
    throw violation(`${label} must be a boolean (got ${describeType(value)})`);
  }
}

/**
 * A bounded array of non-empty short strings, e.g. `platforms` or `hashtags`.
 *
 * `maxItems` is a parameter because the parser caps the two array kinds
 * differently: ordinary string arrays at `MAX_STRING_ARRAY_ITEMS`, hashtag
 * arrays at `MAX_HASHTAG_ARRAY_ITEMS`. Each item is held to the same untrimmed
 * `length > 0` / `MAX_SHORT_STRING` rule as any other required string.
 */
function assertStringArray(label: string, value: unknown, maxItems: number): void {
  if (!Array.isArray(value)) {
    throw violation(`${label} must be an array (got ${describeType(value)})`);
  }
  if (value.length > maxItems) {
    throw violation(`${label} must hold at most ${maxItems} items (got ${value.length})`);
  }
  value.forEach((item, index) => {
    assertNonEmptyString(`${label}[${index}]`, item, BETA56_VALUE_LIMITS.MAX_SHORT_STRING);
  });
}

type RecordValues = Readonly<Record<string, unknown>>;

// Local aliases: the contract table below is a dense field-by-field
// transcription of the parser, and spelling out BETA56_VALUE_LIMITS.* on every
// line buries the one thing worth reading there — which limit each field gets.
const {
  MAX_SHORT_STRING: SHORT,
  MAX_CONTENT_STRING: CONTENT,
  MAX_URL_STRING: URL_MAX,
  MAX_STRING_ARRAY_ITEMS: ARRAY_ITEMS,
  MAX_HASHTAG_ARRAY_ITEMS: HASHTAG_ITEMS,
} = BETA56_VALUE_LIMITS;

/**
 * Per-collection value rules, in manifest field order.
 *
 * Each entry is the beta.56 contract for one record restated as executable
 * checks; the field lists here and in the `*_SELECT` projections are kept in
 * lockstep by the projection assertion that runs immediately before them.
 */
const RECORD_VALUE_CONTRACTS: Readonly<Record<string, (label: string, row: RecordValues) => void>> =
  {
    socialAccounts: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNonEmptyString(`${label}.platform`, row.platform, SHORT);
      assertNonEmptyString(`${label}.platformAccountId`, row.platformAccountId, SHORT);
      assertNonEmptyString(`${label}.displayName`, row.displayName, SHORT);
      assertNonEmptyString(`${label}.username`, row.username, SHORT);
      assertNonEmptyString(`${label}.status`, row.status, SHORT);
      assertNullableCanonicalIso(`${label}.tokenExpiresAt`, row.tokenExpiresAt);
    },
    campaigns: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNonEmptyString(`${label}.name`, row.name, SHORT);
      assertNullableString(`${label}.description`, row.description, CONTENT);
      assertNullableString(`${label}.kpiTarget`, row.kpiTarget, CONTENT);
      assertCanonicalIso(`${label}.createdAt`, row.createdAt);
      assertCanonicalIso(`${label}.updatedAt`, row.updatedAt);
    },
    posts: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNullableUuid(`${label}.campaignId`, row.campaignId);
      // A title is a label, not a body: nullable, but capped at MAX_SHORT_STRING.
      assertNullableString(`${label}.title`, row.title, SHORT);
      // beta.56 parses a post body with the required-string reader, so an empty
      // body is rejected on import — and therefore here.
      assertNonEmptyString(`${label}.content`, row.content, CONTENT);
      assertNonEmptyString(`${label}.contentType`, row.contentType, SHORT);
      assertNonEmptyString(`${label}.status`, row.status, SHORT);
      assertNullableCanonicalIso(`${label}.scheduledAt`, row.scheduledAt);
      assertCanonicalIso(`${label}.createdAt`, row.createdAt);
      assertCanonicalIso(`${label}.updatedAt`, row.updatedAt);
    },
    schedules: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertUuid(`${label}.postId`, row.postId);
      assertUuid(`${label}.socialAccountId`, row.socialAccountId);
      assertNonEmptyString(`${label}.platform`, row.platform, SHORT);
      assertCanonicalIso(`${label}.scheduledAt`, row.scheduledAt);
      assertNonEmptyString(`${label}.status`, row.status, SHORT);
      // Issued by the platform, not by us: any non-empty token shape is valid.
      assertNullableString(`${label}.publishedPostId`, row.publishedPostId, SHORT);
      assertNullableString(`${label}.publishedUrl`, row.publishedUrl, URL_MAX);
      assertSafeNonNegativeInteger(`${label}.retryCount`, row.retryCount);
      assertCanonicalIso(`${label}.createdAt`, row.createdAt);
      assertCanonicalIso(`${label}.updatedAt`, row.updatedAt);
    },
    mediaAssets: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertUuid(`${label}.postId`, row.postId);
      assertNonEmptyString(`${label}.type`, row.type, SHORT);
      // Backfilled from LEGACY_MEDIA_MIME_TYPE / LEGACY_MEDIA_SIZE_BYTES when
      // the legacy column was null; still checked, because the backfill covers
      // nulls only — a present `""` fails closed right here.
      assertNonEmptyString(`${label}.mimeType`, row.mimeType, SHORT);
      assertSafeNonNegativeInteger(`${label}.sizeBytes`, row.sizeBytes);
      assertCanonicalIso(`${label}.createdAt`, row.createdAt);
    },
    templates: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNonEmptyString(`${label}.name`, row.name, SHORT);
      assertNonEmptyString(`${label}.content`, row.content, CONTENT);
      assertStringArray(`${label}.platforms`, row.platforms, ARRAY_ITEMS);
      assertNonEmptyString(`${label}.contentType`, row.contentType, SHORT);
    },
    hashtagSets: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNonEmptyString(`${label}.name`, row.name, SHORT);
      assertStringArray(`${label}.hashtags`, row.hashtags, HASHTAG_ITEMS);
    },
    rssSources: (label, row) => {
      assertUuid(`${label}.id`, row.id);
      assertNonEmptyString(`${label}.url`, row.url, URL_MAX);
      // Backfilled from legacyRssSourceName() when the legacy column was null.
      assertNonEmptyString(`${label}.name`, row.name, SHORT);
      assertBoolean(`${label}.autoPost`, row.autoPost);
      assertStringArray(`${label}.platforms`, row.platforms, ARRAY_ITEMS);
      assertNullableCanonicalIso(`${label}.lastFetched`, row.lastFetched);
      assertBoolean(`${label}.isActive`, row.isActive);
    },
    // Every metric goes through the parser's isSafeNumber reader: finite and
    // non-negative, fractions allowed, no safe-integer ceiling. `watchTime` is
    // the one that is fractional in practice, but none of them is an integer
    // field as far as beta.56 is concerned.
    analytics: (label, row) => {
      assertUuid(`${label}.scheduleId`, row.scheduleId);
      assertFiniteNonNegativeNumber(`${label}.reach`, row.reach);
      assertFiniteNonNegativeNumber(`${label}.impressions`, row.impressions);
      assertFiniteNonNegativeNumber(`${label}.engagement`, row.engagement);
      assertFiniteNonNegativeNumber(`${label}.views`, row.views);
      assertFiniteNonNegativeNumber(`${label}.watchTime`, row.watchTime);
      assertFiniteNonNegativeNumber(`${label}.clicks`, row.clicks);
      assertFiniteNonNegativeNumber(`${label}.shares`, row.shares);
      assertFiniteNonNegativeNumber(`${label}.comments`, row.comments);
      assertFiniteNonNegativeNumber(`${label}.likes`, row.likes);
      assertFiniteNonNegativeNumber(`${label}.saves`, row.saves);
    },
  };

/**
 * Last line of defence before anything is written to disk.
 *
 * Checks the whole beta.56 contract, not just the leaf records: the root key
 * list (no `workspace` key), `source` as an *object* with its four exact keys
 * and a canonical `exportedAt`, the nine record collections in order, every
 * emitted record against its exact select projection, and finally every value
 * against the beta.56 value rules. A stray column added to a select — or a
 * stray field added to a mapper — fails here instead of leaking into an export
 * that the importer would then reject.
 *
 * Per record the order is deliberate: forbidden fields, then the projection,
 * then values. A leak is reported as a leak rather than as whatever value check
 * happened to trip over it first.
 */
export function assertManifestContract(manifest: MigrationManifestV1): void {
  assertExactKeys('manifest', manifest, MIGRATION_ROOT_KEYS);

  if (manifest.schema !== MIGRATION_SCHEMA) {
    throw violation(`schema must be "${MIGRATION_SCHEMA}"`);
  }
  if (manifest.version !== MIGRATION_VERSION) {
    throw violation(`version must be ${MIGRATION_VERSION}`);
  }

  const { source } = manifest;
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw violation('source must be an object (beta.56 no longer accepts a string)');
  }
  assertExactKeys('source', source, MIGRATION_SOURCE_KEYS);
  if (source.application !== MIGRATION_SOURCE_APPLICATION) {
    throw violation(`source.application must be "${MIGRATION_SOURCE_APPLICATION}"`);
  }
  if (source.appVersion !== MIGRATION_SOURCE_APP_VERSION) {
    throw violation(`source.appVersion must be "${MIGRATION_SOURCE_APP_VERSION}"`);
  }
  assertCanonicalIso('source.exportedAt', source.exportedAt);
  assertExactKeys('source.workspace', source.workspace, MIGRATION_SOURCE_WORKSPACE_KEYS);
  assertProjection('source.workspace', source.workspace, WORKSPACE_SELECT);
  assertUuid('source.workspace.id', source.workspace.id);
  assertNonEmptyString('source.workspace.name', source.workspace.name, SHORT);

  assertExactKeys('records', manifest.records, MIGRATION_RECORD_KEYS);

  const projections: ReadonlyArray<[string, object[], ExactSelect]> = [
    ['socialAccounts', manifest.records.socialAccounts, SOCIAL_ACCOUNT_SELECT],
    ['campaigns', manifest.records.campaigns, CAMPAIGN_SELECT],
    ['posts', manifest.records.posts, POST_SELECT],
    ['schedules', manifest.records.schedules, SCHEDULE_SELECT],
    ['mediaAssets', manifest.records.mediaAssets, MEDIA_ASSET_SELECT],
    ['templates', manifest.records.templates, TEMPLATE_SELECT],
    ['hashtagSets', manifest.records.hashtagSets, HASHTAG_SET_SELECT],
    ['rssSources', manifest.records.rssSources, RSS_SOURCE_SELECT],
    ['analytics', manifest.records.analytics, ANALYTICS_SELECT],
  ];

  for (const [collection, rows, select] of projections) {
    if (rows.length > BETA56_VALUE_LIMITS.MAX_RECORDS_PER_COLLECTION) {
      throw violation(
        `records.${collection} must hold at most ` +
          `${BETA56_VALUE_LIMITS.MAX_RECORDS_PER_COLLECTION} records (got ${rows.length})`,
      );
    }

    const assertValues = RECORD_VALUE_CONTRACTS[collection];
    if (!assertValues) {
      throw violation(`records.${collection} has no beta.56 value contract`);
    }

    rows.forEach((row, index) => {
      const label = `${collection}[${index}]`;
      assertNoForbiddenFields(label, row, collection);
      assertProjection(label, row, select);
      assertValues(label, row as RecordValues);
    });
  }
}

// ------------------------------------------------------------
// Export
// ------------------------------------------------------------

/**
 * Read one workspace into an izzi-auto-post-migration v1 manifest.
 *
 * Every collection is tenant-scoped to `workspaceId`, either directly or
 * through its owning post. `schedules` and `analytics` additionally require the
 * referenced social account to belong to the same workspace, so every id in the
 * manifest resolves inside the manifest — no dangling cross-tenant references.
 *
 * Queries run sequentially inside a single interactive transaction: one
 * connection, one consistent snapshot, and a stable call order.
 *
 * `clock` is read exactly once, before the transaction opens, and is the only
 * non-deterministic input to the document: for the same rows and the same
 * clock, the output is byte-for-byte identical.
 */
export async function exportWorkspace(
  prisma: MigrationPrismaClient,
  workspaceId: string,
  clock: ExportClock = SYSTEM_CLOCK,
): Promise<MigrationManifestV1> {
  const exportedAt = readExportClock(clock);

  const manifest = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(READ_ONLY_TRANSACTION_STATEMENT);

    const workspace = await tx.workspace.findFirst({
      where: { id: workspaceId },
      select: WORKSPACE_SELECT,
    });

    if (!workspace) {
      throw new MigrationExportError(
        'workspace_not_found',
        `workspace ${workspaceId} does not exist`,
      );
    }

    const tenant = { workspaceId };
    // A schedule belongs to the tenant only when BOTH of its parents do.
    const scheduleTenant = { post: tenant, socialAccount: tenant };

    const socialAccounts = await tx.socialAccount.findMany({
      where: tenant,
      select: SOCIAL_ACCOUNT_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const campaigns = await tx.campaign.findMany({
      where: tenant,
      select: CAMPAIGN_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const posts = await tx.post.findMany({
      where: tenant,
      select: POST_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const schedules = await tx.schedule.findMany({
      where: scheduleTenant,
      select: SCHEDULE_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const mediaAssets = await tx.mediaAsset.findMany({
      where: { post: tenant },
      select: MEDIA_ASSET_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const templates = await tx.template.findMany({
      where: tenant,
      select: TEMPLATE_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const hashtagSets = await tx.hashtagSet.findMany({
      where: tenant,
      select: HASHTAG_SET_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const rssSources = await tx.rssSource.findMany({
      where: tenant,
      select: RSS_SOURCE_SELECT,
      orderBy: CREATED_AT_ORDER,
    });
    const analytics = await tx.analytics.findMany({
      where: { schedule: scheduleTenant },
      select: ANALYTICS_SELECT,
      orderBy: ID_ORDER,
    });

    return {
      schema: MIGRATION_SCHEMA,
      version: MIGRATION_VERSION,
      source: {
        application: MIGRATION_SOURCE_APPLICATION,
        appVersion: MIGRATION_SOURCE_APP_VERSION,
        exportedAt,
        workspace: mapSourceWorkspace(workspace),
      },
      records: {
        socialAccounts: socialAccounts.map(mapSocialAccount),
        campaigns: campaigns.map(mapCampaign),
        posts: posts.map(mapPost),
        schedules: schedules.map(mapSchedule),
        mediaAssets: mediaAssets.map(mapMediaAsset),
        templates: templates.map(mapTemplate),
        hashtagSets: hashtagSets.map(mapHashtagSet),
        rssSources: rssSources.map(mapRssSource),
        analytics: analytics.map(mapAnalytics),
      },
    } satisfies MigrationManifestV1;
  });

  assertManifestContract(manifest);
  return manifest;
}

/**
 * Deterministic serialization: key order comes from the mappers above, dates are
 * already canonical ISO strings, and no value is `undefined`.
 *
 * Two exports of an unchanged workspace are byte-identical *only when the clock
 * agrees* — `source.exportedAt` stamps the moment of export, so back-to-back
 * runs against identical data differ in exactly that one field.
 */
export function serializeManifest(manifest: MigrationManifestV1): string {
  return `${JSON.stringify(manifest, null, JSON_INDENT)}\n`;
}
