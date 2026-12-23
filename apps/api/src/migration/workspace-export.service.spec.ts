import { readFileSync } from 'fs';
import * as path from 'path';

import { MigrationExportError } from './migration.errors';
import {
  ANALYTICS_SELECT,
  CAMPAIGN_SELECT,
  CREATED_AT_ORDER,
  HASHTAG_SET_SELECT,
  ID_ORDER,
  MEDIA_ASSET_SELECT,
  PERMANENTLY_EXCLUDED_FIELDS,
  POST_SELECT,
  RSS_SOURCE_SELECT,
  SCHEDULE_SELECT,
  SOCIAL_ACCOUNT_SELECT,
  TEMPLATE_SELECT,
  WORKSPACE_SELECT,
} from './migration.selects';
import {
  ExportClock,
  MIGRATION_RECORD_KEYS,
  MIGRATION_ROOT_KEYS,
  MIGRATION_SCHEMA,
  MIGRATION_SOURCE_APPLICATION,
  MIGRATION_SOURCE_APP_VERSION,
  MIGRATION_VERSION,
  MigrationManifestV1,
  MigrationPrismaClient,
  MigrationPrismaTransaction,
} from './migration.types';
import {
  BETA56_UUID_PATTERN,
  BETA56_VALUE_LIMITS,
  CANONICAL_ISO_PATTERN,
  LEGACY_MEDIA_MIME_TYPE,
  LEGACY_MEDIA_SIZE_BYTES,
  LEGACY_RSS_SOURCE_NAME_PREFIX,
  READ_ONLY_TRANSACTION_STATEMENT,
  SYSTEM_CLOCK,
  assertManifestContract,
  exportWorkspace,
  legacyRssSourceName,
  serializeManifest,
} from './workspace-export.service';

// ============================================================
// Fixtures
// ============================================================

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const FOREIGN_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const ACCESS_TOKEN = 'SECRET-ACCESS-TOKEN-must-never-be-exported';
const REFRESH_TOKEN = 'SECRET-REFRESH-TOKEN-must-never-be-exported';
const AVATAR_URL = 'https://cdn.example.test/SECRET-avatar.png';
const MEDIA_URL = 'https://bucket.example.test/SECRET-signed-object.mp4';
const MEDIA_KEY = 'workspaces/SECRET-s3-object-key.mp4';
const ERROR_LOG = 'SECRET provider rejection payload';

/** Values that must never appear anywhere in a serialized export. */
const SECRET_VALUES = [ACCESS_TOKEN, REFRESH_TOKEN, AVATAR_URL, MEDIA_URL, MEDIA_KEY, ERROR_LOG];

/**
 * The pinned export instant. `source.exportedAt` is the only part of the
 * document that is not a pure function of the rows, so fixing the clock is what
 * makes the byte-identity assertions below meaningful.
 */
const EXPORTED_AT = '2026-08-24T09:15:00.000Z';
const FIXED_CLOCK: ExportClock = () => new Date(EXPORTED_AT);
const LATER_CLOCK: ExportClock = () => new Date('2026-08-24T09:15:00.001Z');

const at = (iso: string): Date => new Date(iso);

type Row = Record<string, unknown>;

interface FakeDatabase {
  workspace: Row[];
  socialAccount: Row[];
  campaign: Row[];
  post: Row[];
  schedule: Row[];
  mediaAsset: Row[];
  template: Row[];
  hashtagSet: Row[];
  rssSource: Row[];
  analytics: Row[];
}

// Every id in the fixture is UUID-shaped, because beta.56 validates the shape
// of `id` and of every id-shaped reference. Placeholder ids such as `camp-1`
// would make the compatibility suite below pass against data the real parser
// rejects.
const POST_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const POST_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const POST_C = 'cccccccc-0000-4000-8000-000000000003';
const FOREIGN_POST = 'ffffffff-0000-4000-8000-00000000000f';
const ACCOUNT = '55555555-0000-4000-8000-000000000005';
const FOREIGN_ACCOUNT = '66666666-0000-4000-8000-000000000006';
const SCHEDULE_OK = '77777777-0000-4000-8000-000000000007';
const SCHEDULE_FOREIGN_ACCOUNT = '88888888-0000-4000-8000-000000000008';
const SCHEDULE_FOREIGN_POST = '99999999-0000-4000-8000-000000000009';
const CAMPAIGN = '1a1a1a1a-0000-4000-8000-00000000000a';
const FOREIGN_CAMPAIGN = '1b1b1b1b-0000-4000-8000-00000000000b';
/** Fully populated media asset. */
const MEDIA_TYPED = '2a2a2a2a-0000-4000-8000-00000000000c';
/** Legacy media asset: `mimeType` and `sizeBytes` were never written. */
const MEDIA_LEGACY = '2b2b2b2b-0000-4000-8000-00000000000d';
const MEDIA_FOREIGN = '2c2c2c2c-0000-4000-8000-00000000000e';
const TEMPLATE = '3a3a3a3a-0000-4000-8000-000000000010';
const FOREIGN_TEMPLATE = '3b3b3b3b-0000-4000-8000-000000000011';
const HASHTAG_SET = '4a4a4a4a-0000-4000-8000-000000000012';
/** Legacy RSS source: `name` was never written. */
const RSS_SOURCE = '5a5a5a5a-0000-4000-8000-000000000013';
const ANALYTICS_ROW = '6a6a6a6a-0000-4000-8000-000000000014';
const FOREIGN_ANALYTICS_ROW = '6b6b6b6b-0000-4000-8000-000000000015';

function buildDatabase(): FakeDatabase {
  return {
    workspace: [
      {
        id: WORKSPACE_ID,
        name: 'Legacy Workspace',
        ownerId: 'owner-1',
        createdAt: at('2026-01-01T00:00:00.000Z'),
        updatedAt: at('2026-02-01T00:00:00.000Z'),
      },
      {
        id: FOREIGN_WORKSPACE_ID,
        name: 'Other Tenant',
        ownerId: 'owner-2',
        createdAt: at('2026-01-01T00:00:00.000Z'),
        updatedAt: at('2026-02-01T00:00:00.000Z'),
      },
    ],
    socialAccount: [
      {
        id: ACCOUNT,
        workspaceId: WORKSPACE_ID,
        platform: 'facebook',
        platformAccountId: 'fb-123',
        displayName: 'Brand Page',
        username: 'brand',
        avatarUrl: AVATAR_URL,
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        tokenExpiresAt: at('2026-06-01T00:00:00.000Z'),
        status: 'active',
        createdAt: at('2026-01-02T00:00:00.000Z'),
        updatedAt: at('2026-01-02T00:00:00.000Z'),
      },
      {
        id: FOREIGN_ACCOUNT,
        workspaceId: FOREIGN_WORKSPACE_ID,
        platform: 'tiktok',
        platformAccountId: 'tt-999',
        displayName: 'Foreign Page',
        username: 'foreign',
        avatarUrl: AVATAR_URL,
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        tokenExpiresAt: null,
        status: 'active',
        createdAt: at('2026-01-02T00:00:00.000Z'),
        updatedAt: at('2026-01-02T00:00:00.000Z'),
      },
    ],
    campaign: [
      {
        id: CAMPAIGN,
        workspaceId: WORKSPACE_ID,
        name: 'Launch',
        description: null,
        kpiTarget: '{"reach":1000}',
        createdAt: at('2026-01-04T00:00:00.000Z'),
        updatedAt: at('2026-01-04T00:00:00.000Z'),
      },
      {
        id: FOREIGN_CAMPAIGN,
        workspaceId: FOREIGN_WORKSPACE_ID,
        name: 'Foreign Campaign',
        description: 'nope',
        kpiTarget: null,
        createdAt: at('2026-01-04T00:00:00.000Z'),
        updatedAt: at('2026-01-04T00:00:00.000Z'),
      },
    ],
    // Deliberately out of order, and with a createdAt tie between A and B, so
    // the exporter has to apply both orderBy clauses to produce A, B, C.
    post: [
      {
        id: POST_C,
        workspaceId: WORKSPACE_ID,
        campaignId: CAMPAIGN,
        title: 'Third',
        content: 'third body',
        contentType: 'reels',
        status: 'published',
        scheduledAt: at('2026-03-01T09:00:00.000Z'),
        createdAt: at('2026-01-09T00:00:00.000Z'),
        updatedAt: at('2026-01-09T00:00:00.000Z'),
      },
      {
        id: POST_B,
        workspaceId: WORKSPACE_ID,
        campaignId: null,
        title: 'Second',
        content: 'second body',
        contentType: 'feed',
        status: 'draft',
        scheduledAt: null,
        createdAt: at('2026-01-05T00:00:00.000Z'),
        updatedAt: at('2026-01-05T00:00:00.000Z'),
      },
      {
        id: POST_A,
        workspaceId: WORKSPACE_ID,
        campaignId: null,
        title: null,
        content: 'first body',
        contentType: 'feed',
        status: 'draft',
        scheduledAt: null,
        createdAt: at('2026-01-05T00:00:00.000Z'),
        updatedAt: at('2026-01-05T00:00:00.000Z'),
      },
      {
        id: FOREIGN_POST,
        workspaceId: FOREIGN_WORKSPACE_ID,
        campaignId: null,
        title: 'Foreign',
        content: 'foreign body',
        contentType: 'feed',
        status: 'draft',
        scheduledAt: null,
        createdAt: at('2026-01-05T00:00:00.000Z'),
        updatedAt: at('2026-01-05T00:00:00.000Z'),
      },
    ],
    schedule: [
      {
        id: SCHEDULE_OK,
        postId: POST_C,
        socialAccountId: ACCOUNT,
        platform: 'facebook',
        scheduledAt: at('2026-03-01T09:00:00.000Z'),
        status: 'published',
        errorLog: ERROR_LOG,
        publishedPostId: 'fb-post-1',
        publishedUrl: 'https://facebook.test/fb-post-1',
        retryCount: 0,
        createdAt: at('2026-01-10T00:00:00.000Z'),
        updatedAt: at('2026-01-10T00:00:00.000Z'),
      },
      {
        // Tenant post, foreign social account — excluded: exporting it would
        // leave a socialAccountId that is not in the manifest.
        id: SCHEDULE_FOREIGN_ACCOUNT,
        postId: POST_C,
        socialAccountId: FOREIGN_ACCOUNT,
        platform: 'tiktok',
        scheduledAt: at('2026-03-02T09:00:00.000Z'),
        status: 'scheduled',
        errorLog: ERROR_LOG,
        publishedPostId: null,
        publishedUrl: null,
        retryCount: 1,
        createdAt: at('2026-01-11T00:00:00.000Z'),
        updatedAt: at('2026-01-11T00:00:00.000Z'),
      },
      {
        id: SCHEDULE_FOREIGN_POST,
        postId: FOREIGN_POST,
        socialAccountId: ACCOUNT,
        platform: 'facebook',
        scheduledAt: at('2026-03-03T09:00:00.000Z'),
        status: 'scheduled',
        errorLog: null,
        publishedPostId: null,
        publishedUrl: null,
        retryCount: 0,
        createdAt: at('2026-01-12T00:00:00.000Z'),
        updatedAt: at('2026-01-12T00:00:00.000Z'),
      },
    ],
    mediaAsset: [
      {
        id: MEDIA_TYPED,
        postId: POST_C,
        url: MEDIA_URL,
        type: 'video',
        key: MEDIA_KEY,
        mimeType: 'video/mp4',
        sizeBytes: 4096,
        createdAt: at('2026-01-09T00:00:00.000Z'),
      },
      {
        // Predates the mimeType/sizeBytes columns being populated. beta.56
        // requires both, so the exporter backfills rather than drops the row.
        id: MEDIA_LEGACY,
        postId: POST_A,
        url: MEDIA_URL,
        type: 'image',
        key: MEDIA_KEY,
        mimeType: null,
        sizeBytes: null,
        createdAt: at('2026-01-06T00:00:00.000Z'),
      },
      {
        id: MEDIA_FOREIGN,
        postId: FOREIGN_POST,
        url: MEDIA_URL,
        type: 'image',
        key: MEDIA_KEY,
        mimeType: 'image/png',
        sizeBytes: 10,
        createdAt: at('2026-01-06T00:00:00.000Z'),
      },
    ],
    template: [
      {
        id: TEMPLATE,
        workspaceId: WORKSPACE_ID,
        name: 'Promo',
        content: 'Hello {{name}}',
        platforms: ['facebook', 'tiktok'],
        contentType: 'feed',
        createdAt: at('2026-01-07T00:00:00.000Z'),
        updatedAt: at('2026-01-07T00:00:00.000Z'),
      },
      {
        id: FOREIGN_TEMPLATE,
        workspaceId: FOREIGN_WORKSPACE_ID,
        name: 'Foreign Promo',
        content: 'nope',
        platforms: [],
        contentType: 'feed',
        createdAt: at('2026-01-07T00:00:00.000Z'),
        updatedAt: at('2026-01-07T00:00:00.000Z'),
      },
    ],
    hashtagSet: [
      {
        id: HASHTAG_SET,
        workspaceId: WORKSPACE_ID,
        name: 'Core',
        hashtags: ['#zebra', '#alpha'],
        createdAt: at('2026-01-08T00:00:00.000Z'),
        updatedAt: at('2026-01-08T00:00:00.000Z'),
      },
    ],
    rssSource: [
      {
        // Added by URL before the feed title was captured; beta.56 requires a
        // non-empty name, so the exporter synthesises one.
        id: RSS_SOURCE,
        workspaceId: WORKSPACE_ID,
        url: 'https://blog.example.test/feed.xml',
        name: null,
        autoPost: true,
        platforms: ['youtube'],
        lastFetched: null,
        isActive: true,
        createdAt: at('2026-01-03T00:00:00.000Z'),
        updatedAt: at('2026-01-03T00:00:00.000Z'),
      },
    ],
    analytics: [
      {
        id: ANALYTICS_ROW,
        scheduleId: SCHEDULE_OK,
        reach: 10,
        impressions: 20,
        engagement: 3,
        views: 40,
        watchTime: 1.5,
        clicks: 2,
        shares: 1,
        comments: 4,
        likes: 5,
        saves: 6,
        updatedAt: at('2026-03-02T00:00:00.000Z'),
      },
      {
        id: FOREIGN_ANALYTICS_ROW,
        scheduleId: SCHEDULE_FOREIGN_ACCOUNT,
        reach: 99,
        impressions: 99,
        engagement: 99,
        views: 99,
        watchTime: 9.5,
        clicks: 9,
        shares: 9,
        comments: 9,
        likes: 9,
        saves: 9,
        updatedAt: at('2026-03-02T00:00:00.000Z'),
      },
    ],
  };
}

// ============================================================
// Prisma test double
//
// Mimics the parts of PostgreSQL + Prisma the exporter relies on: relation
// filtering, orderBy and — crucially — `select` projection, so a column that is
// not selected is genuinely absent from the row the mappers receive.
//
// Any property other than findFirst/findMany (or $executeRawUnsafe on the
// transaction) throws, which makes "no mutation API is used" an enforced
// property of these tests rather than an assertion after the fact.
// ============================================================

interface RecordedCall {
  model: string;
  method: string;
  args: any;
}

const READ_METHODS = new Set(['findFirst', 'findMany']);

function workspaceOfPost(db: FakeDatabase, postId: unknown): unknown {
  return db.post.find((row) => row.id === postId)?.workspaceId;
}

function workspaceOfAccount(db: FakeDatabase, accountId: unknown): unknown {
  return db.socialAccount.find((row) => row.id === accountId)?.workspaceId;
}

function matchesWhere(db: FakeDatabase, row: Row, where: any): boolean {
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.workspaceId !== undefined && row.workspaceId !== where.workspaceId) return false;
  if (where.post !== undefined && workspaceOfPost(db, row.postId) !== where.post.workspaceId) {
    return false;
  }
  if (
    where.socialAccount !== undefined &&
    workspaceOfAccount(db, row.socialAccountId) !== where.socialAccount.workspaceId
  ) {
    return false;
  }
  if (where.schedule !== undefined) {
    const schedule = db.schedule.find((candidate) => candidate.id === row.scheduleId);
    if (!schedule || !matchesWhere(db, schedule, where.schedule)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: ReadonlyArray<Record<string, 'asc'>>): Row[] {
  return [...rows].sort((left, right) => {
    for (const clause of orderBy ?? []) {
      const field = Object.keys(clause)[0];
      const a = left[field] instanceof Date ? (left[field] as Date).getTime() : left[field];
      const b = right[field] instanceof Date ? (right[field] as Date).getTime() : right[field];
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  });
}

function project(row: Row, select: Record<string, true>): Row {
  const projected: Row = {};
  for (const key of Object.keys(select)) {
    projected[key] = row[key];
  }
  return projected;
}

interface Harness {
  prisma: MigrationPrismaClient;
  tx: MigrationPrismaTransaction;
  calls: RecordedCall[];
  disconnects: number;
}

function createHarness(db: FakeDatabase = buildDatabase()): Harness {
  const calls: RecordedCall[] = [];
  const state = { disconnects: 0 };

  const delegateFor = (model: keyof FakeDatabase) =>
    new Proxy({} as any, {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (!READ_METHODS.has(property)) {
          throw new Error(`forbidden Prisma API used: ${model}.${property}`);
        }
        return (args: any) => {
          calls.push({ model, method: property, args });
          const matched = db[model].filter((row) => matchesWhere(db, row, args.where));
          if (property === 'findFirst') {
            return Promise.resolve(matched.length ? project(matched[0], args.select) : null);
          }
          return Promise.resolve(
            sortRows(matched, args.orderBy).map((row) => project(row, args.select)),
          );
        };
      },
    });

  const delegates: Record<string, unknown> = {};
  for (const model of Object.keys(db) as Array<keyof FakeDatabase>) {
    delegates[model] = delegateFor(model);
  }

  const tx = new Proxy({} as any, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined;
      if (property === '$executeRawUnsafe') {
        return (statement: string) => {
          calls.push({ model: '$tx', method: '$executeRawUnsafe', args: statement });
          return Promise.resolve(0);
        };
      }
      if (property in delegates) return delegates[property];
      throw new Error(`forbidden Prisma API used: tx.${property}`);
    },
  }) as MigrationPrismaTransaction;

  const prisma = {
    $transaction: (handler: (client: MigrationPrismaTransaction) => Promise<unknown>) => {
      calls.push({ model: '$client', method: '$transaction', args: undefined });
      return handler(tx);
    },
    $disconnect: async () => {
      state.disconnects += 1;
    },
  } as unknown as MigrationPrismaClient;

  return {
    prisma,
    tx,
    calls,
    get disconnects() {
      return state.disconnects;
    },
  };
}

const findManyArgs = (harness: Harness, model: string): any =>
  harness.calls.find((call) => call.model === model && call.method === 'findMany')?.args;

/**
 * A minimal manifest that the contract guard accepts, used as the starting
 * point for the rejection tests below. Typed `any` on purpose: the point is to
 * build documents the type system would refuse.
 */
function buildEmptyManifest(): any {
  return {
    schema: MIGRATION_SCHEMA,
    version: MIGRATION_VERSION,
    source: {
      application: MIGRATION_SOURCE_APPLICATION,
      appVersion: MIGRATION_SOURCE_APP_VERSION,
      exportedAt: EXPORTED_AT,
      workspace: { id: WORKSPACE_ID, name: 'Legacy Workspace' },
    },
    records: Object.fromEntries(
      MIGRATION_RECORD_KEYS.map((key) => [key, []] as [string, unknown[]]),
    ),
  };
}

/**
 * One record per collection that satisfies every beta.56 value constraint,
 * written in projection order. The value-contract tests below start from these
 * and break exactly one field, so a failure names the rule under test rather
 * than an unrelated one.
 */
const VALID_RECORDS: Readonly<Record<string, () => Row>> = {
  socialAccounts: () => ({
    id: ACCOUNT,
    platform: 'facebook',
    platformAccountId: 'fb-123',
    displayName: 'Brand Page',
    username: 'brand',
    status: 'active',
    tokenExpiresAt: EXPORTED_AT,
  }),
  campaigns: () => ({
    id: CAMPAIGN,
    name: 'Launch',
    description: null,
    kpiTarget: '{"reach":1000}',
    createdAt: EXPORTED_AT,
    updatedAt: EXPORTED_AT,
  }),
  posts: () => ({
    id: POST_A,
    campaignId: CAMPAIGN,
    title: 'First',
    content: 'first body',
    contentType: 'feed',
    status: 'draft',
    scheduledAt: EXPORTED_AT,
    createdAt: EXPORTED_AT,
    updatedAt: EXPORTED_AT,
  }),
  schedules: () => ({
    id: SCHEDULE_OK,
    postId: POST_A,
    socialAccountId: ACCOUNT,
    platform: 'facebook',
    scheduledAt: EXPORTED_AT,
    status: 'published',
    publishedPostId: 'fb-post-1',
    publishedUrl: 'https://facebook.test/fb-post-1',
    retryCount: 0,
    createdAt: EXPORTED_AT,
    updatedAt: EXPORTED_AT,
  }),
  mediaAssets: () => ({
    id: MEDIA_TYPED,
    postId: POST_A,
    type: 'video',
    mimeType: 'video/mp4',
    sizeBytes: 4096,
    createdAt: EXPORTED_AT,
  }),
  templates: () => ({
    id: TEMPLATE,
    name: 'Promo',
    content: 'Hello {{name}}',
    platforms: ['facebook', 'tiktok'],
    contentType: 'feed',
  }),
  hashtagSets: () => ({
    id: HASHTAG_SET,
    name: 'Core',
    hashtags: ['#alpha', '#zebra'],
  }),
  rssSources: () => ({
    id: RSS_SOURCE,
    url: 'https://blog.example.test/feed.xml',
    name: 'Blog',
    autoPost: true,
    platforms: ['youtube'],
    lastFetched: EXPORTED_AT,
    isActive: true,
  }),
  analytics: () => ({
    scheduleId: SCHEDULE_OK,
    reach: 10,
    impressions: 20,
    engagement: 3,
    views: 40,
    watchTime: 1.5,
    clicks: 2,
    shares: 1,
    comments: 4,
    likes: 5,
    saves: 6,
  }),
};

/**
 * A manifest holding a single record in `collection`, valid except for the
 * given overrides. Overriding an existing key keeps its position, so the
 * key-order check still sees the contract order and the *value* rule is what
 * the assertion exercises.
 */
function manifestWith(collection: string, overrides: Row): any {
  const manifest = buildEmptyManifest();
  manifest.records[collection].push({ ...VALID_RECORDS[collection](), ...overrides });
  return manifest;
}

function catchContractError(run: () => void): MigrationExportError {
  try {
    run();
  } catch (caught) {
    return caught as MigrationExportError;
  }
  throw new Error('expected assertManifestContract to throw, but it returned');
}

// ============================================================
// Tests
// ============================================================

describe('exportWorkspace', () => {
  describe('read-only transaction', () => {
    it('opens an interactive transaction and makes it READ ONLY before any query', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      expect(harness.calls[0]).toEqual({
        model: '$client',
        method: '$transaction',
        args: undefined,
      });
      expect(harness.calls[1]).toEqual({
        model: '$tx',
        method: '$executeRawUnsafe',
        args: READ_ONLY_TRANSACTION_STATEMENT,
      });
      expect(READ_ONLY_TRANSACTION_STATEMENT).toBe('SET TRANSACTION READ ONLY');

      // Nothing else runs raw SQL.
      const rawCalls = harness.calls.filter((call) => call.method === '$executeRawUnsafe');
      expect(rawCalls).toHaveLength(1);
    });

    it('reads every collection inside the same transaction', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      const transactionCalls = harness.calls.filter((call) => call.method === '$transaction');
      expect(transactionCalls).toHaveLength(1);
      expect(harness.calls.filter((call) => READ_METHODS.has(call.method))).toHaveLength(10);
    });
  });

  describe('no mutation APIs', () => {
    it('never reaches for a write method on the transaction client', async () => {
      const harness = createHarness();

      // The harness throws on any non-read property, so a clean run proves it.
      await expect(exportWorkspace(harness.prisma, WORKSPACE_ID)).resolves.toBeDefined();
      expect(harness.calls.every((call) => call.model === '$client' || call.model === '$tx' || READ_METHODS.has(call.method))).toBe(true);
    });

    it('the harness really does trap write access (guard against a vacuous test)', () => {
      const harness = createHarness();

      expect(() => (harness.tx as any).post.update).toThrow(/forbidden Prisma API used/);
      expect(() => (harness.tx as any).post.deleteMany).toThrow(/forbidden Prisma API used/);
      expect(() => (harness.tx as any).$executeRaw).toThrow(/forbidden Prisma API used/);
    });

    it('contains no mutation or unbounded raw-query call in its source', () => {
      const source = readFileSync(path.join(__dirname, 'workspace-export.service.ts'), 'utf8');

      expect(source).not.toMatch(
        /\.(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\s*\(/,
      );
      expect(source).not.toMatch(/\$queryRaw/);
      expect(source).not.toMatch(/\$executeRaw\b(?!Unsafe)/);
    });
  });

  describe('tenant scoping', () => {
    it('scopes every query to the requested workspace', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      const tenant = { workspaceId: WORKSPACE_ID };
      const scheduleTenant = { post: tenant, socialAccount: tenant };

      expect(harness.calls.find((call) => call.method === 'findFirst').args.where).toEqual({
        id: WORKSPACE_ID,
      });
      expect(findManyArgs(harness, 'socialAccount').where).toEqual(tenant);
      expect(findManyArgs(harness, 'campaign').where).toEqual(tenant);
      expect(findManyArgs(harness, 'post').where).toEqual(tenant);
      expect(findManyArgs(harness, 'template').where).toEqual(tenant);
      expect(findManyArgs(harness, 'hashtagSet').where).toEqual(tenant);
      expect(findManyArgs(harness, 'rssSource').where).toEqual(tenant);
      expect(findManyArgs(harness, 'schedule').where).toEqual(scheduleTenant);
      expect(findManyArgs(harness, 'mediaAsset').where).toEqual({ post: tenant });
      expect(findManyArgs(harness, 'analytics').where).toEqual({ schedule: scheduleTenant });
    });

    it('excludes rows owned by another workspace', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);

      expect(manifest.records.socialAccounts.map((row) => row.id)).toEqual([ACCOUNT]);
      expect(manifest.records.campaigns.map((row) => row.id)).toEqual([CAMPAIGN]);
      expect(manifest.records.posts.map((row) => row.id)).toEqual([POST_A, POST_B, POST_C]);
      expect(manifest.records.mediaAssets.map((row) => row.id)).toEqual([
        MEDIA_LEGACY,
        MEDIA_TYPED,
      ]);
      expect(manifest.records.templates.map((row) => row.id)).toEqual([TEMPLATE]);

      const serialized = serializeManifest(manifest);
      expect(serialized).not.toContain(FOREIGN_WORKSPACE_ID);
      expect(serialized).not.toContain('Foreign');
    });

    it('drops schedules and analytics whose social account belongs to another workspace', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);

      expect(manifest.records.schedules.map((row) => row.id)).toEqual([SCHEDULE_OK]);
      // Analytics rows are keyed by their schedule; the row's own id is not part
      // of the beta.56 contract, so the surviving row is named by scheduleId.
      expect(manifest.records.analytics.map((row) => row.scheduleId)).toEqual([SCHEDULE_OK]);
    });

    it('leaves no reference dangling outside the manifest', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);
      const { records } = manifest;

      const postIds = new Set(records.posts.map((row) => row.id));
      const accountIds = new Set(records.socialAccounts.map((row) => row.id));
      const campaignIds = new Set(records.campaigns.map((row) => row.id));
      const scheduleIds = new Set(records.schedules.map((row) => row.id));

      for (const schedule of records.schedules) {
        expect(postIds.has(schedule.postId)).toBe(true);
        expect(accountIds.has(schedule.socialAccountId)).toBe(true);
      }
      for (const asset of records.mediaAssets) {
        expect(postIds.has(asset.postId)).toBe(true);
      }
      for (const row of records.analytics) {
        expect(scheduleIds.has(row.scheduleId)).toBe(true);
      }
      for (const post of records.posts) {
        if (post.campaignId !== null) {
          expect(campaignIds.has(post.campaignId)).toBe(true);
        }
      }
      // The tenant is named once, in `source.workspace`. Records that repeated
      // it would be rejected by beta.56, so scoping is proved by the `where`
      // clauses and the exclusion assertions above, not by a per-row column.
      expect(manifest.source.workspace.id).toBe(WORKSPACE_ID);
      const everyRecord = MIGRATION_RECORD_KEYS.flatMap(
        (key) => records[key] as unknown as Array<Record<string, unknown>>,
      );
      expect(everyRecord.length).toBeGreaterThan(0);
      for (const row of everyRecord) {
        expect(row).not.toHaveProperty('workspaceId');
      }
    });
  });

  describe('deterministic ordering', () => {
    it('orders each collection by createdAt with an id tiebreak', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      for (const model of [
        'socialAccount',
        'campaign',
        'post',
        'schedule',
        'mediaAsset',
        'template',
        'hashtagSet',
        'rssSource',
      ]) {
        expect(findManyArgs(harness, model).orderBy).toEqual([
          { createdAt: 'asc' },
          { id: 'asc' },
        ]);
      }

      // `analytics` has no createdAt column; its primary key is already total.
      expect(findManyArgs(harness, 'analytics').orderBy).toEqual([{ id: 'asc' }]);
      expect(CREATED_AT_ORDER).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
      expect(ID_ORDER).toEqual([{ id: 'asc' }]);
    });

    it('sorts equal timestamps by id rather than by physical row order', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);

      // POST_A and POST_B share a createdAt and were stored newest-first.
      expect(manifest.records.posts.map((row) => row.id)).toEqual([POST_A, POST_B, POST_C]);
    });

    it('produces byte-identical output for the same data and the same clock', async () => {
      const first = serializeManifest(
        await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK),
      );
      const second = serializeManifest(
        await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK),
      );

      expect(second).toBe(first);
    });

    it('differs in exactly one field when the clock advances', async () => {
      const first = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK);
      const second = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, LATER_CLOCK);

      // Exports taken at different times are NOT byte-identical...
      expect(serializeManifest(second)).not.toBe(serializeManifest(first));
      expect(second.source.exportedAt).toBe('2026-08-24T09:15:00.001Z');

      // ...and `source.exportedAt` is the only reason why.
      const stripped = (manifest: typeof first) => ({
        ...manifest,
        source: { ...manifest.source, exportedAt: EXPORTED_AT },
      });
      expect(JSON.stringify(stripped(second))).toBe(JSON.stringify(stripped(first)));
    });
  });

  describe('export clock', () => {
    it('stamps the injected instant as a canonical ISO string', async () => {
      const manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK);

      expect(manifest.source.exportedAt).toBe(EXPORTED_AT);
      expect(manifest.source.exportedAt).toMatch(CANONICAL_ISO_PATTERN);
    });

    it('reads the clock exactly once per export', async () => {
      const clock = jest.fn(() => new Date(EXPORTED_AT));

      await exportWorkspace(createHarness().prisma, WORKSPACE_ID, clock);

      expect(clock).toHaveBeenCalledTimes(1);
    });

    it('defaults to the system clock', async () => {
      const before = Date.now();
      const manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID);
      const after = Date.now();

      expect(SYSTEM_CLOCK()).toBeInstanceOf(Date);
      expect(manifest.source.exportedAt).toMatch(CANONICAL_ISO_PATTERN);
      const stamped = Date.parse(manifest.source.exportedAt);
      expect(stamped).toBeGreaterThanOrEqual(before);
      expect(stamped).toBeLessThanOrEqual(after);
    });

    it('refuses an invalid clock before opening a transaction', async () => {
      const harness = createHarness();

      const error = await exportWorkspace(
        harness.prisma,
        WORKSPACE_ID,
        () => new Date('not a date'),
      ).catch((caught) => caught);

      expect(error).toBeInstanceOf(MigrationExportError);
      expect(error.code).toBe('invalid_export_clock');
      expect(harness.calls).toHaveLength(0);
    });
  });

  describe('manifest contract', () => {
    it('declares the exact beta.56 root: schema, version, source, records', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID, FIXED_CLOCK);

      expect(Object.keys(manifest)).toEqual(['schema', 'version', 'source', 'records']);
      expect(Object.keys(manifest)).toEqual([...MIGRATION_ROOT_KEYS]);
      // The workspace moved inside `source`; a root key would be rejected.
      expect(manifest).not.toHaveProperty('workspace');
      expect(manifest.schema).toBe(MIGRATION_SCHEMA);
      expect(manifest.schema).toBe('izzi-auto-post-migration');
      expect(manifest.version).toBe(MIGRATION_VERSION);
      expect(manifest.version).toBe(1);
    });

    it('emits source as an object, not a string', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID, FIXED_CLOCK);

      expect(typeof manifest.source).toBe('object');
      expect(Object.keys(manifest.source)).toEqual([
        'application',
        'appVersion',
        'exportedAt',
        'workspace',
      ]);
      expect(manifest.source).toEqual({
        application: '@auto-post/api',
        appVersion: '1.1.1',
        exportedAt: EXPORTED_AT,
        workspace: { id: WORKSPACE_ID, name: 'Legacy Workspace' },
      });
      expect(manifest.source.application).toBe(MIGRATION_SOURCE_APPLICATION);
      expect(manifest.source.appVersion).toBe(MIGRATION_SOURCE_APP_VERSION);
      // `source.workspace` carries the identity only — no timestamps, no owner.
      expect(Object.keys(manifest.source.workspace)).toEqual(['id', 'name']);
    });

    it('uses exactly the record keys the Izzi AI parser expects', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);

      expect(Object.keys(manifest.records)).toEqual([
        'socialAccounts',
        'campaigns',
        'posts',
        'schedules',
        'mediaAssets',
        'templates',
        'hashtagSets',
        'rssSources',
        'analytics',
      ]);
      expect(Object.keys(manifest.records)).toEqual([...MIGRATION_RECORD_KEYS]);
    });

    it('serializes dates as canonical ISO strings and keeps nullable fields null', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);
      const [firstPost, , thirdPost] = manifest.records.posts;

      expect(thirdPost.scheduledAt).toBe('2026-03-01T09:00:00.000Z');
      expect(manifest.records.socialAccounts[0].tokenExpiresAt).toBe('2026-06-01T00:00:00.000Z');

      expect(firstPost.title).toBeNull();
      expect(firstPost.campaignId).toBeNull();
      expect(firstPost.scheduledAt).toBeNull();
      expect(manifest.records.campaigns[0].description).toBeNull();
      expect(manifest.records.rssSources[0].lastFetched).toBeNull();

      // The three columns beta.56 refuses to accept as null are backfilled
      // instead — see the "legacy nullable columns" block below.
      expect(manifest.records.rssSources[0].name).not.toBeNull();
      expect(manifest.records.mediaAssets[0].mimeType).not.toBeNull();
      expect(manifest.records.mediaAssets[0].sizeBytes).not.toBeNull();

      // Null must survive serialization; `undefined` would silently vanish.
      const reparsed = JSON.parse(serializeManifest(manifest));
      expect(reparsed.records.posts[0]).toHaveProperty('title', null);
      expect(reparsed.records.rssSources[0]).toHaveProperty('lastFetched', null);

      for (const value of JSON.stringify(manifest).matchAll(/"(\d{4}-\d{2}-\d{2}T[^"]*)"/g)) {
        expect(value[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
    });

    it('preserves author-defined array order', async () => {
      const harness = createHarness();

      const manifest = await exportWorkspace(harness.prisma, WORKSPACE_ID);

      expect(manifest.records.hashtagSets[0].hashtags).toEqual(['#zebra', '#alpha']);
      expect(manifest.records.templates[0].platforms).toEqual(['facebook', 'tiktok']);
    });

    it('ends the serialized document with a single trailing newline', async () => {
      const manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID);

      const serialized = serializeManifest(manifest);
      expect(serialized.endsWith('}\n')).toBe(true);
      expect(serialized.endsWith('}\n\n')).toBe(false);
      expect(JSON.parse(serialized)).toEqual(JSON.parse(JSON.stringify(manifest)));
    });

    it('accepts the minimal well-formed manifest (guard against vacuous rejections)', () => {
      expect(() => assertManifestContract(buildEmptyManifest())).not.toThrow();
    });

    it('rejects a manifest whose records carry a field outside the projection', () => {
      const manifest = buildEmptyManifest();
      manifest.records.socialAccounts.push({
        ...Object.fromEntries(Object.keys(SOCIAL_ACCOUNT_SELECT).map((key) => [key, 'v'])),
        accessToken: ACCESS_TOKEN,
      });

      expect(() => assertManifestContract(manifest)).toThrow(MigrationExportError);
      expect(() => assertManifestContract(manifest)).toThrow(/socialAccounts\[0\]/);
      expect(() => assertManifestContract(manifest)).toThrow(/accessToken/);
    });

    it('rejects a record that repeats the tenant id', () => {
      const manifest = buildEmptyManifest();
      manifest.records.campaigns.push({
        ...Object.fromEntries(Object.keys(CAMPAIGN_SELECT).map((key) => [key, 'v'])),
        workspaceId: WORKSPACE_ID,
      });

      expect(() => assertManifestContract(manifest)).toThrow(/campaigns\[0\].*workspaceId/);
    });

    it('rejects a media asset that carries a bucket locator', () => {
      const manifest = buildEmptyManifest();
      manifest.records.mediaAssets.push({
        ...Object.fromEntries(Object.keys(MEDIA_ASSET_SELECT).map((key) => [key, 'v'])),
        url: MEDIA_URL,
      });

      expect(() => assertManifestContract(manifest)).toThrow(/mediaAssets\[0\].*"url"/);
    });

    it('rejects a root workspace key and a stringified source', () => {
      const withRootWorkspace = buildEmptyManifest();
      withRootWorkspace.workspace = { id: WORKSPACE_ID, name: 'Legacy Workspace' };
      expect(() => assertManifestContract(withRootWorkspace)).toThrow(/manifest keys/);

      const stringSource = buildEmptyManifest();
      stringSource.source = '@auto-post/api@1.1.1';
      expect(() => assertManifestContract(stringSource)).toThrow(/source must be an object/);
    });

    it('rejects a non-canonical exportedAt', () => {
      for (const exportedAt of [
        '2026-08-24T09:15:00Z',
        '2026-08-24 09:15:00.000Z',
        // Matches the canonical regex, but there is no month 13 and no hour 99:
        // `new Date(...)` yields an Invalid Date here.
        '2026-13-45T99:99:99.999Z',
        // Regex-shaped and parseable, but rolls over to 2026-03-02.
        '2026-02-30T00:00:00.000Z',
        '',
        null,
      ]) {
        const manifest = buildEmptyManifest();
        manifest.source.exportedAt = exportedAt;
        expect(() => assertManifestContract(manifest)).toThrow(/source.exportedAt/);
      }
    });

    it('raises a contract violation, never a RangeError, for an impossible date', () => {
      const manifest = buildEmptyManifest();
      manifest.source.exportedAt = '2026-13-45T99:99:99.999Z';

      const error = catchContractError(() => assertManifestContract(manifest));

      expect(error).toBeInstanceOf(MigrationExportError);
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.code).toBe('manifest_contract_violation');
      expect(error.message).toContain('source.exportedAt');
    });

    it('rejects a workspace identity beta.56 would refuse', () => {
      const badId = buildEmptyManifest();
      badId.source.workspace.id = 'workspace-1';
      expect(() => assertManifestContract(badId)).toThrow(/source.workspace.id.*UUID/);

      const emptyName = buildEmptyManifest();
      emptyName.source.workspace.name = '';
      expect(() => assertManifestContract(emptyName)).toThrow(/source.workspace.name.*non-empty/);

      // Whitespace is a value as far as the parser is concerned: it does not
      // trim, so a name of three spaces is three characters and is accepted.
      const spacedName = buildEmptyManifest();
      spacedName.source.workspace.name = '   ';
      expect(() => assertManifestContract(spacedName)).not.toThrow();
    });
  });

  // ------------------------------------------------------------
  // Value contract
  //
  // The tests above prove the manifest has the right keys. These prove it
  // carries values the beta.56 fail-closed parser accepts, and that source data
  // it would reject stops here — inside exportWorkspace(), before the CLI ever
  // touches the destination path.
  // ------------------------------------------------------------

  describe('beta.56 value contract', () => {
    it('accepts a fully populated record in every collection', () => {
      for (const collection of MIGRATION_RECORD_KEYS) {
        expect(() => assertManifestContract(manifestWith(collection, {}))).not.toThrow();
      }
    });

    it('requires a UUID for every id and every id-shaped reference', () => {
      const references: Array<[string, string]> = [
        ['socialAccounts', 'id'],
        ['campaigns', 'id'],
        ['posts', 'id'],
        ['posts', 'campaignId'],
        ['schedules', 'id'],
        ['schedules', 'postId'],
        ['schedules', 'socialAccountId'],
        ['mediaAssets', 'id'],
        ['mediaAssets', 'postId'],
        ['templates', 'id'],
        ['hashtagSets', 'id'],
        ['rssSources', 'id'],
        ['analytics', 'scheduleId'],
      ];

      for (const [collection, field] of references) {
        const manifest = manifestWith(collection, { [field]: 'legacy-sequential-7' });
        expect(() => assertManifestContract(manifest)).toThrow(
          new RegExp(`${collection}\\[0\\]\\.${field}.*UUID`),
        );
      }
    });

    it('rejects a UUID whose version nibble is outside 1-5', () => {
      // Correct 8-4-4-4-12 shape, correct variant nibble, all hex — the third
      // group is the only thing wrong, so a shape-only check would let it pass.
      for (const version of ['0', '6', '7', 'f']) {
        const id = `aaaaaaaa-0000-${version}000-8000-000000000001`;
        expect(BETA56_UUID_PATTERN.test(id)).toBe(false);
        expect(() => assertManifestContract(manifestWith('posts', { id }))).toThrow(
          /posts\[0\]\.id.*UUID/,
        );
      }
    });

    it('rejects a UUID whose variant nibble is outside 8/9/a/b', () => {
      // Same again, one group along: the RFC 4122 variant nibble.
      for (const variant of ['0', '7', 'c', 'f']) {
        const id = `aaaaaaaa-0000-4000-${variant}000-000000000001`;
        expect(BETA56_UUID_PATTERN.test(id)).toBe(false);
        expect(() => assertManifestContract(manifestWith('posts', { id }))).toThrow(
          /posts\[0\]\.id.*UUID/,
        );
      }
    });

    it('accepts every version and variant the parser allows, in either case', () => {
      for (const version of ['1', '2', '3', '4', '5']) {
        for (const variant of ['8', '9', 'a', 'b', 'A', 'B']) {
          const id = `AAAAaaaa-0000-${version}0Ff-${variant}00c-000000000001`;
          expect(BETA56_UUID_PATTERN.test(id)).toBe(true);
          expect(() => assertManifestContract(manifestWith('posts', { id }))).not.toThrow();
        }
      }
    });

    it('accepts a null campaignId but not a malformed one', () => {
      expect(() => assertManifestContract(manifestWith('posts', { campaignId: null }))).not.toThrow();
      expect(() => assertManifestContract(manifestWith('posts', { campaignId: 'camp-1' }))).toThrow(
        /posts\[0\]\.campaignId/,
      );
    });

    /** Every column beta.56 parses with its required-string reader. */
    const requiredStrings: Array<[string, string]> = [
      ['socialAccounts', 'platform'],
      ['socialAccounts', 'displayName'],
      ['campaigns', 'name'],
      ['posts', 'content'],
      ['posts', 'contentType'],
      ['posts', 'status'],
      ['schedules', 'platform'],
      ['mediaAssets', 'type'],
      ['mediaAssets', 'mimeType'],
      ['templates', 'name'],
      ['templates', 'content'],
      ['hashtagSets', 'name'],
      ['rssSources', 'url'],
      ['rssSources', 'name'],
    ];

    it('rejects an empty or null value in a column beta.56 requires to be non-empty', () => {
      for (const [collection, field] of requiredStrings) {
        for (const empty of ['', null]) {
          const manifest = manifestWith(collection, { [field]: empty });
          expect(() => assertManifestContract(manifest)).toThrow(
            new RegExp(`${collection}\\[0\\]\\.${field}`),
          );
        }
      }
    });

    it('accepts a whitespace-only value, because the parser does not trim', () => {
      // beta.56 tests `value.length > 0` on the raw string. Rejecting "   "
      // here would fail an export the importer would have happily taken, and
      // trimming it would rewrite the operator's data on the way out.
      for (const [collection, field] of requiredStrings) {
        expect(() =>
          assertManifestContract(manifestWith(collection, { [field]: '   ' })),
        ).not.toThrow();
      }
    });

    it('requires a post and a template to carry a body', () => {
      // beta.56 parses both with the required-string reader, so an empty body
      // is rejected on import — and therefore here, before the hand-off.
      expect(() => assertManifestContract(manifestWith('posts', { content: '' }))).toThrow(
        /posts\[0\]\.content.*non-empty/,
      );
      expect(() => assertManifestContract(manifestWith('templates', { content: '' }))).toThrow(
        /templates\[0\]\.content.*non-empty/,
      );
    });

    it('accepts null in a nullable column but never undefined or empty', () => {
      const nullable: Array<[string, string]> = [
        ['campaigns', 'description'],
        ['campaigns', 'kpiTarget'],
        ['posts', 'title'],
        ['schedules', 'publishedPostId'],
        ['schedules', 'publishedUrl'],
      ];

      for (const [collection, field] of nullable) {
        expect(() =>
          assertManifestContract(manifestWith(collection, { [field]: null })),
        ).not.toThrow();
        // `undefined` survives the key check but vanishes from the JSON, which
        // beta.56 reads as "field absent".
        expect(() =>
          assertManifestContract(manifestWith(collection, { [field]: undefined })),
        ).toThrow(new RegExp(`${collection}\\[0\\]\\.${field}`));
        // Present means present: the parser's nullable readers return null for
        // null and otherwise demand a non-empty string.
        expect(() => assertManifestContract(manifestWith(collection, { [field]: '' }))).toThrow(
          new RegExp(`${collection}\\[0\\]\\.${field}.*non-empty`),
        );
      }
    });

    it('rejects a timestamp that is not a canonical UTC instant', () => {
      const timestamps: Array<[string, string]> = [
        ['campaigns', 'createdAt'],
        ['campaigns', 'updatedAt'],
        ['posts', 'scheduledAt'],
        ['schedules', 'scheduledAt'],
        ['mediaAssets', 'createdAt'],
        ['socialAccounts', 'tokenExpiresAt'],
        ['rssSources', 'lastFetched'],
      ];

      for (const [collection, field] of timestamps) {
        for (const value of ['2026-08-24T09:15:00Z', '2026-13-45T99:99:99.999Z', 0]) {
          const manifest = manifestWith(collection, { [field]: value });
          expect(() => assertManifestContract(manifest)).toThrow(MigrationExportError);
          expect(() => assertManifestContract(manifest)).toThrow(
            new RegExp(`${collection}\\[0\\]\\.${field}`),
          );
        }
      }
    });

    it('requires retryCount and sizeBytes to be safe, non-negative integers', () => {
      // These two are the only fields beta.56 reads with its integer parser.
      const counters: Array<[string, string]> = [
        ['schedules', 'retryCount'],
        ['mediaAssets', 'sizeBytes'],
      ];

      for (const [collection, field] of counters) {
        expect(() => assertManifestContract(manifestWith(collection, { [field]: 0 }))).not.toThrow();

        for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null]) {
          const manifest = manifestWith(collection, { [field]: value });
          expect(() => assertManifestContract(manifest)).toThrow(
            new RegExp(`${collection}\\[0\\]\\.${field}`),
          );
        }

        // Beyond 2^53-1 a JSON round-trip silently changes the number.
        expect(() =>
          assertManifestContract(
            manifestWith(collection, { [field]: Number.MAX_SAFE_INTEGER + 2 }),
          ),
        ).toThrow(new RegExp(`${collection}\\[0\\]\\.${field}`));
      }
    });

    /** Every analytics metric, all of which beta.56 reads with `isSafeNumber`. */
    const analyticsMetrics = [
      'reach',
      'impressions',
      'engagement',
      'views',
      'clicks',
      'shares',
      'comments',
      'likes',
      'saves',
      'watchTime',
    ];

    it('accepts any finite, non-negative analytics number, fractions included', () => {
      // `isSafeNumber` is `typeof value === 'number' && Number.isFinite(value) && value >= 0`.
      // Nothing there rounds, and nothing there caps at MAX_SAFE_INTEGER — a
      // watch-time of 12.75 seconds and a huge view count are both importable,
      // so refusing either here would fail a perfectly good export.
      for (const field of analyticsMetrics) {
        for (const value of [0, 1, 12.75, 0.5, Number.MAX_SAFE_INTEGER + 2, Number.MAX_VALUE]) {
          expect(() =>
            assertManifestContract(manifestWith('analytics', { [field]: value })),
          ).not.toThrow();
        }
      }
    });

    it('rejects an analytics number that is negative, non-finite or not a number', () => {
      for (const field of analyticsMetrics) {
        expect(() =>
          assertManifestContract(manifestWith('analytics', { [field]: -0.5 })),
        ).toThrow(new RegExp(`analytics\\[0\\]\\.${field}.*negative`));

        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, '7', null]) {
          expect(() =>
            assertManifestContract(manifestWith('analytics', { [field]: value })),
          ).toThrow(new RegExp(`analytics\\[0\\]\\.${field}`));
        }
      }
    });

    it('requires booleans to be booleans', () => {
      for (const field of ['autoPost', 'isActive']) {
        expect(() => assertManifestContract(manifestWith('rssSources', { [field]: 'true' }))).toThrow(
          new RegExp(`rssSources\\[0\\]\\.${field}.*boolean`),
        );
      }
    });

    it('enforces the parser string-length limits', () => {
      const overLong = (limit: number) => 'x'.repeat(limit + 1);

      expect(() =>
        assertManifestContract(
          manifestWith('campaigns', { name: overLong(BETA56_VALUE_LIMITS.MAX_SHORT_STRING) }),
        ),
      ).toThrow(/campaigns\[0\]\.name.*at most 512 characters/);

      expect(() =>
        assertManifestContract(
          manifestWith('posts', { content: overLong(BETA56_VALUE_LIMITS.MAX_CONTENT_STRING) }),
        ),
      ).toThrow(/posts\[0\]\.content.*at most 100000 characters/);

      expect(() =>
        assertManifestContract(
          manifestWith('rssSources', { url: overLong(BETA56_VALUE_LIMITS.MAX_URL_STRING) }),
        ),
      ).toThrow(/rssSources\[0\]\.url.*at most 2048 characters/);

      // `posts.title` is a label, not a body: it takes the short limit even
      // though it sits next to `content` on the same record.
      expect(() =>
        assertManifestContract(
          manifestWith('posts', { title: overLong(BETA56_VALUE_LIMITS.MAX_SHORT_STRING) }),
        ),
      ).toThrow(/posts\[0\]\.title.*at most 512 characters/);

      // Exactly at the limit is still accepted.
      expect(() =>
        assertManifestContract(
          manifestWith('campaigns', { name: 'x'.repeat(BETA56_VALUE_LIMITS.MAX_SHORT_STRING) }),
        ),
      ).not.toThrow();
      expect(() =>
        assertManifestContract(
          manifestWith('posts', { title: 'x'.repeat(BETA56_VALUE_LIMITS.MAX_SHORT_STRING) }),
        ),
      ).not.toThrow();
    });

    it('caps ordinary string arrays and hashtag arrays at their own limits', () => {
      const items = (count: number) => Array.from({ length: count }, (_, i) => `p${i}`);
      const { MAX_STRING_ARRAY_ITEMS, MAX_HASHTAG_ARRAY_ITEMS } = BETA56_VALUE_LIMITS;

      // Ordinary string arrays: 64.
      for (const collection of ['templates', 'rssSources']) {
        expect(() =>
          assertManifestContract(
            manifestWith(collection, { platforms: items(MAX_STRING_ARRAY_ITEMS + 1) }),
          ),
        ).toThrow(new RegExp(`${collection}\\[0\\]\\.platforms.*at most 64 items`));
        expect(() =>
          assertManifestContract(
            manifestWith(collection, { platforms: items(MAX_STRING_ARRAY_ITEMS) }),
          ),
        ).not.toThrow();
      }

      // Hashtags get their own, much larger cap: 256. A set of 100 tags is
      // ordinary and must not be rejected by the ordinary-array limit.
      expect(() =>
        assertManifestContract(
          manifestWith('hashtagSets', { hashtags: items(MAX_HASHTAG_ARRAY_ITEMS + 1) }),
        ),
      ).toThrow(/hashtagSets\[0\]\.hashtags.*at most 256 items/);
      expect(() =>
        assertManifestContract(
          manifestWith('hashtagSets', { hashtags: items(MAX_HASHTAG_ARRAY_ITEMS) }),
        ),
      ).not.toThrow();
    });

    it('holds each array item to the same string rule as any other value', () => {
      // An empty array is legitimate; an empty member and a non-array are not.
      expect(() =>
        assertManifestContract(manifestWith('templates', { platforms: [] })),
      ).not.toThrow();
      expect(() =>
        assertManifestContract(manifestWith('templates', { platforms: ['facebook', ''] })),
      ).toThrow(/templates\[0\]\.platforms\[1\].*non-empty/);
      expect(() =>
        assertManifestContract(
          manifestWith('templates', {
            platforms: ['facebook', 'x'.repeat(BETA56_VALUE_LIMITS.MAX_SHORT_STRING + 1)],
          }),
        ),
      ).toThrow(/templates\[0\]\.platforms\[1\].*at most 512 characters/);
      expect(() =>
        assertManifestContract(manifestWith('templates', { platforms: ['facebook', 7] })),
      ).toThrow(/templates\[0\]\.platforms\[1\].*string/);
      expect(() =>
        assertManifestContract(manifestWith('templates', { platforms: 'facebook' })),
      ).toThrow(/templates\[0\]\.platforms.*array/);

      // Untrimmed here too: a single space is a one-character item.
      expect(() =>
        assertManifestContract(manifestWith('templates', { platforms: ['facebook', ' '] })),
      ).not.toThrow();
    });

    it('caps the number of records in a single collection', () => {
      const manifest = buildEmptyManifest();
      // Length without materialising 10_001 objects: the guard reads `.length`
      // before it iterates.
      manifest.records.posts.length = BETA56_VALUE_LIMITS.MAX_RECORDS_PER_COLLECTION + 1;

      expect(() => assertManifestContract(manifest)).toThrow(
        /records\.posts must hold at most 10000 records/,
      );
    });

    it('never echoes the rejected value into the error message', () => {
      const secretish = 'SECRET-value-that-must-not-reach-a-log-line';

      const badId = catchContractError(() =>
        assertManifestContract(manifestWith('posts', { id: secretish })),
      );
      expect(badId.message).toContain('posts[0].id');
      expect(badId.message).not.toContain(secretish);

      const oversized = secretish.repeat(
        Math.ceil((BETA56_VALUE_LIMITS.MAX_CONTENT_STRING + 1) / secretish.length),
      );

      const badBody = catchContractError(() =>
        assertManifestContract(manifestWith('posts', { content: oversized })),
      );
      expect(badBody.message).toContain('posts[0].content');
      expect(badBody.message).not.toContain('SECRET');

      const badUrl = catchContractError(() =>
        assertManifestContract(manifestWith('rssSources', { url: `https://${oversized}.test` })),
      );
      expect(badUrl.message).toContain('rssSources[0].url');
      expect(badUrl.message).not.toContain('SECRET');
    });

    it('fails the export itself, so nothing reaches a caller to write', async () => {
      const db = buildDatabase();
      db.campaign[0].name = '';

      const error = await exportWorkspace(createHarness(db).prisma, WORKSPACE_ID, FIXED_CLOCK).catch(
        (caught) => caught,
      );

      expect(error).toBeInstanceOf(MigrationExportError);
      expect(error.code).toBe('manifest_contract_violation');
      expect(error.message).toContain('campaigns[0].name');
    });
  });

  // ------------------------------------------------------------
  // Legacy nullable columns
  // ------------------------------------------------------------

  describe('legacy nullable columns', () => {
    it('backfills a media asset that predates mimeType/sizeBytes', async () => {
      const manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK);
      const [legacy, typed] = manifest.records.mediaAssets;

      expect(legacy.id).toBe(MEDIA_LEGACY);
      expect(legacy.mimeType).toBe(LEGACY_MEDIA_MIME_TYPE);
      expect(legacy.mimeType).toBe('application/octet-stream');
      expect(legacy.sizeBytes).toBe(LEGACY_MEDIA_SIZE_BYTES);
      expect(legacy.sizeBytes).toBe(0);
      // The `type` discriminator is untouched, so nothing is actually lost.
      expect(legacy.type).toBe('image');

      // A populated row is passed through verbatim.
      expect(typed.mimeType).toBe('video/mp4');
      expect(typed.sizeBytes).toBe(4096);
    });

    it('synthesises a name for an RSS source that never had one', async () => {
      const manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK);
      const [feed] = manifest.records.rssSources;

      expect(feed.name).toBe(legacyRssSourceName(RSS_SOURCE));
      expect(feed.name).toBe(`${LEGACY_RSS_SOURCE_NAME_PREFIX}${RSS_SOURCE}`);
      expect(feed.name.startsWith(LEGACY_RSS_SOURCE_NAME_PREFIX)).toBe(true);
      // The feed URL stays in `url`; it is never folded into the label.
      expect(feed.name).not.toContain('blog.example.test');
      expect(feed.url).toBe('https://blog.example.test/feed.xml');
    });

    it('leaves a whitespace-only legacy string exactly as it found it', async () => {
      // Only NULL is missing. beta.56 does not trim, so "   " is a value the
      // importer accepts; replacing it with a sentinel would rewrite the
      // operator's data on the way out, which a backup must never do.
      const db = buildDatabase();
      db.mediaAsset[1].mimeType = '   ';
      db.rssSource[0].name = ' ';

      const manifest = await exportWorkspace(createHarness(db).prisma, WORKSPACE_ID, FIXED_CLOCK);

      expect(manifest.records.mediaAssets[0].mimeType).toBe('   ');
      expect(manifest.records.mediaAssets[0].mimeType).not.toBe(LEGACY_MEDIA_MIME_TYPE);
      expect(manifest.records.rssSources[0].name).toBe(' ');
      expect(manifest.records.rssSources[0].name).not.toBe(legacyRssSourceName(RSS_SOURCE));
    });

    it('fails closed on an empty legacy string rather than backfilling it', async () => {
      // An empty string is present-but-invalid, not missing: the backfill does
      // not cover it, and the contract rejects it without echoing anything.
      const cases: Array<[string, (db: ReturnType<typeof buildDatabase>) => void]> = [
        ['mediaAssets[0].mimeType', (db) => void (db.mediaAsset[1].mimeType = '')],
        ['rssSources[0].name', (db) => void (db.rssSource[0].name = '')],
      ];

      for (const [path, corrupt] of cases) {
        const db = buildDatabase();
        corrupt(db);

        const error = await exportWorkspace(
          createHarness(db).prisma,
          WORKSPACE_ID,
          FIXED_CLOCK,
        ).catch((caught) => caught);

        expect(error).toBeInstanceOf(MigrationExportError);
        expect(error.code).toBe('manifest_contract_violation');
        expect(error.message).toContain(path);
        expect(error.message).toMatch(/non-empty/);
      }
    });

    it('preserves every record rather than dropping the legacy ones', async () => {
      const allNull = buildDatabase();
      for (const asset of allNull.mediaAsset) {
        asset.mimeType = null;
        asset.sizeBytes = null;
      }
      for (const feed of allNull.rssSource) {
        feed.name = null;
      }

      const manifest = await exportWorkspace(
        createHarness(allNull).prisma,
        WORKSPACE_ID,
        FIXED_CLOCK,
      );

      expect(manifest.records.mediaAssets.map((row) => row.id)).toEqual([
        MEDIA_LEGACY,
        MEDIA_TYPED,
      ]);
      expect(manifest.records.rssSources.map((row) => row.id)).toEqual([RSS_SOURCE]);
    });

    it('backfills deterministically', async () => {
      const first = serializeManifest(
        await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK),
      );
      const second = serializeManifest(
        await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK),
      );

      expect(second).toBe(first);
    });

    it('fails closed on a present-but-invalid value instead of backfilling it', async () => {
      for (const sizeBytes of [-1, 2.5, Number.MAX_SAFE_INTEGER + 2]) {
        const db = buildDatabase();
        db.mediaAsset[1].sizeBytes = sizeBytes;

        const error = await exportWorkspace(
          createHarness(db).prisma,
          WORKSPACE_ID,
          FIXED_CLOCK,
        ).catch((caught) => caught);

        expect(error).toBeInstanceOf(MigrationExportError);
        expect(error.code).toBe('manifest_contract_violation');
        expect(error.message).toContain('mediaAssets[0].sizeBytes');
      }
    });

    it('never reads the media locator columns while backfilling', async () => {
      const harness = createHarness();

      const serialized = serializeManifest(
        await exportWorkspace(harness.prisma, WORKSPACE_ID, FIXED_CLOCK),
      );

      const select = Object.keys(findManyArgs(harness, 'mediaAsset').select);
      expect(select).not.toContain('url');
      expect(select).not.toContain('key');
      expect(serialized).not.toContain(MEDIA_URL);
      expect(serialized).not.toContain(MEDIA_KEY);
      // The sentinel is generic: nothing is inferred from the `.mp4` suffix of
      // the locator columns the exporter never reads.
      expect(LEGACY_MEDIA_MIME_TYPE).not.toContain('mp4');
    });
  });

  describe('credential and excluded-field handling', () => {
    const selects: Array<[string, Record<string, true>]> = [
      ['workspace', WORKSPACE_SELECT],
      ['socialAccount', SOCIAL_ACCOUNT_SELECT],
      ['campaign', CAMPAIGN_SELECT],
      ['post', POST_SELECT],
      ['schedule', SCHEDULE_SELECT],
      ['mediaAsset', MEDIA_ASSET_SELECT],
      ['template', TEMPLATE_SELECT],
      ['hashtagSet', HASHTAG_SET_SELECT],
      ['rssSource', RSS_SOURCE_SELECT],
      ['analytics', ANALYTICS_SELECT],
    ];

    it('never selects a permanently excluded column', () => {
      const forbidden = new Set(Object.values(PERMANENTLY_EXCLUDED_FIELDS).flat());

      expect(Object.keys(SOCIAL_ACCOUNT_SELECT)).not.toContain('accessToken');
      expect(Object.keys(SOCIAL_ACCOUNT_SELECT)).not.toContain('refreshToken');
      expect(Object.keys(SOCIAL_ACCOUNT_SELECT)).not.toContain('avatarUrl');
      expect(Object.keys(MEDIA_ASSET_SELECT)).not.toContain('url');
      expect(Object.keys(MEDIA_ASSET_SELECT)).not.toContain('key');
      expect(Object.keys(SCHEDULE_SELECT)).not.toContain('errorLog');

      // `rssSources.url` is legitimate feed configuration; the exclusion is
      // per-model, so check each projection against its own forbidden list.
      expect(Object.keys(RSS_SOURCE_SELECT)).toContain('url');
      expect(forbidden.has('accessToken')).toBe(true);
    });

    it('uses exact select projections everywhere (no include, no implicit select *)', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      const expected = new Map(selects);
      for (const call of harness.calls.filter((entry) => READ_METHODS.has(entry.method))) {
        expect(call.args.select).toEqual(expected.get(call.model));
        expect(call.args).not.toHaveProperty('include');
        expect(Object.values(call.args.select).every((value) => value === true)).toBe(true);
      }
    });

    it('emits no credential or excluded-field value in the serialized export', async () => {
      const harness = createHarness();

      const serialized = serializeManifest(await exportWorkspace(harness.prisma, WORKSPACE_ID));

      for (const secret of SECRET_VALUES) {
        expect(serialized).not.toContain(secret);
      }
      for (const field of ['workspaceId', 'accessToken', 'refreshToken', 'avatarUrl', 'errorLog', 'password', 'twoFactorSecret', 'clientSecret']) {
        expect(serialized).not.toContain(`"${field}"`);
      }
      // MediaAsset url/key are gone, but rssSources keeps its own url field.
      expect(serialized).not.toContain(`"key"`);
      expect(serialized).toContain('"url": "https://blog.example.test/feed.xml"');
    });

    it('never reads an excluded model', async () => {
      const harness = createHarness();

      await exportWorkspace(harness.prisma, WORKSPACE_ID);

      const touched = new Set(harness.calls.map((call) => call.model));
      for (const model of [
        'providerCredential',
        'inboxMessage',
        'notification',
        'auditLog',
        'user',
        'teamMember',
        'postVersion',
        'approvalRequest',
        'quotaAssignment',
      ]) {
        expect(touched.has(model)).toBe(false);
      }
    });
  });

  describe('missing workspace', () => {
    it('fails with workspace_not_found and reads nothing else', async () => {
      const harness = createHarness();
      const missingId = '00000000-0000-4000-8000-000000000000';

      await expect(exportWorkspace(harness.prisma, missingId)).rejects.toBeInstanceOf(
        MigrationExportError,
      );

      const retry = createHarness();
      const error = await exportWorkspace(retry.prisma, missingId).catch((caught) => caught);
      expect(error.code).toBe('workspace_not_found');
      expect(error.message).toContain(missingId);
      expect(retry.calls.filter((call) => call.method === 'findMany')).toHaveLength(0);
    });
  });
});

// ============================================================
// Izzi AI beta.56 fixture-level compatibility
//
// Everything below is asserted against the produced *document*, with the
// expected shape spelled out literally rather than derived from the exporter's
// own constants. If someone edits a select and its type together, these tests
// still fail — which is the point: they encode what the beta.56 fail-closed
// parser accepts, not what this codebase happens to emit.
// ============================================================

describe('Izzi AI beta.56 compatibility', () => {
  let manifest: MigrationManifestV1;
  let document: any;
  let serialized: string;

  beforeAll(async () => {
    manifest = await exportWorkspace(createHarness().prisma, WORKSPACE_ID, FIXED_CLOCK);
    serialized = serializeManifest(manifest);
    document = JSON.parse(serialized);
  });

  it('has exactly the four root keys, in order', () => {
    expect(Object.keys(document)).toEqual(['schema', 'version', 'source', 'records']);
    expect(document.schema).toBe('izzi-auto-post-migration');
    expect(document.version).toBe(1);
  });

  it('has an object `source` with exactly application, appVersion, exportedAt, workspace', () => {
    expect(Object.keys(document.source)).toEqual([
      'application',
      'appVersion',
      'exportedAt',
      'workspace',
    ]);
    expect(document.source.application).toBe('@auto-post/api');
    expect(document.source.exportedAt).toBe(EXPORTED_AT);
    expect(Object.keys(document.source.workspace)).toEqual(['id', 'name']);
    expect(document.source.workspace).toEqual({ id: WORKSPACE_ID, name: 'Legacy Workspace' });
  });

  it('reports the real application version', () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'),
    );

    expect(document.source.application).toBe(packageJson.name);
    expect(document.source.appVersion).toBe(packageJson.version);
  });

  it('has exactly the nine record collections, in order', () => {
    expect(Object.keys(document.records)).toEqual([
      'socialAccounts',
      'campaigns',
      'posts',
      'schedules',
      'mediaAssets',
      'templates',
      'hashtagSets',
      'rssSources',
      'analytics',
    ]);
  });

  const expectedFields: Array<[string, string[]]> = [
    [
      'socialAccounts',
      ['id', 'platform', 'platformAccountId', 'displayName', 'username', 'status', 'tokenExpiresAt'],
    ],
    ['campaigns', ['id', 'name', 'description', 'kpiTarget', 'createdAt', 'updatedAt']],
    [
      'posts',
      [
        'id',
        'campaignId',
        'title',
        'content',
        'contentType',
        'status',
        'scheduledAt',
        'createdAt',
        'updatedAt',
      ],
    ],
    [
      'schedules',
      [
        'id',
        'postId',
        'socialAccountId',
        'platform',
        'scheduledAt',
        'status',
        'publishedPostId',
        'publishedUrl',
        'retryCount',
        'createdAt',
        'updatedAt',
      ],
    ],
    ['mediaAssets', ['id', 'postId', 'type', 'mimeType', 'sizeBytes', 'createdAt']],
    ['templates', ['id', 'name', 'content', 'platforms', 'contentType']],
    ['hashtagSets', ['id', 'name', 'hashtags']],
    ['rssSources', ['id', 'url', 'name', 'autoPost', 'platforms', 'lastFetched', 'isActive']],
    [
      'analytics',
      [
        'scheduleId',
        'reach',
        'impressions',
        'engagement',
        'views',
        'watchTime',
        'clicks',
        'shares',
        'comments',
        'likes',
        'saves',
      ],
    ],
  ];

  it.each(expectedFields)('emits %s with exactly the beta.56 fields', (collection, fields) => {
    const rows: any[] = document.records[collection];

    // A representative fixture: an empty collection would prove nothing here.
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row)).toEqual(fields);
    }
  });

  it('carries no tenant id, credential, locator or error payload anywhere', () => {
    const seen = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(walk);
        return;
      }
      if (value !== null && typeof value === 'object') {
        for (const [key, nested] of Object.entries(value)) {
          seen.add(key);
          walk(nested);
        }
      }
    };
    walk(document);

    for (const key of [
      'workspaceId',
      'accessToken',
      'refreshToken',
      'clientId',
      'clientSecret',
      'password',
      'twoFactorSecret',
      'avatarUrl',
      'key',
      'errorLog',
    ]) {
      expect(Array.from(seen)).not.toContain(key);
    }

    // `url` is legitimate on an RSS source and forbidden on a media asset.
    for (const asset of document.records.mediaAssets) {
      expect(asset).not.toHaveProperty('url');
    }
    expect(document.records.rssSources[0].url).toBe('https://blog.example.test/feed.xml');

    for (const secret of SECRET_VALUES) {
      expect(serialized).not.toContain(secret);
    }
  });

  // ------------------------------------------------------------
  // Values, not just keys
  //
  // The block above proves the document has the shape beta.56 expects. These
  // assert the *values* pass its fail-closed checks — the part that key-level
  // compatibility alone silently misses.
  // ------------------------------------------------------------

  /** Every field beta.56 parses as a UUID, per collection. */
  const uuidFields: Array<[string, string[]]> = [
    ['socialAccounts', ['id']],
    ['campaigns', ['id']],
    ['posts', ['id']],
    ['schedules', ['id', 'postId', 'socialAccountId']],
    ['mediaAssets', ['id', 'postId']],
    ['templates', ['id']],
    ['hashtagSets', ['id']],
    ['rssSources', ['id']],
    ['analytics', ['scheduleId']],
  ];

  /** [collection, field, nullable] for every field beta.56 parses as a date. */
  const timestampFields: Array<[string, string, boolean]> = [
    ['socialAccounts', 'tokenExpiresAt', true],
    ['campaigns', 'createdAt', false],
    ['campaigns', 'updatedAt', false],
    ['posts', 'scheduledAt', true],
    ['posts', 'createdAt', false],
    ['posts', 'updatedAt', false],
    ['schedules', 'scheduledAt', false],
    ['schedules', 'createdAt', false],
    ['schedules', 'updatedAt', false],
    ['mediaAssets', 'createdAt', false],
    ['rssSources', 'lastFetched', true],
  ];

  it('gives every id a real UUID', () => {
    expect(BETA56_UUID_PATTERN.test(document.source.workspace.id)).toBe(true);

    for (const [collection, fields] of uuidFields) {
      for (const row of document.records[collection]) {
        for (const field of fields) {
          expect(typeof row[field]).toBe('string');
          expect(BETA56_UUID_PATTERN.test(row[field])).toBe(true);
        }
      }
    }

    // The one nullable reference: null is fine, a placeholder id is not.
    for (const post of document.records.posts) {
      if (post.campaignId !== null) {
        expect(BETA56_UUID_PATTERN.test(post.campaignId)).toBe(true);
      }
    }
  });

  it('gives every timestamp a canonical UTC instant that round-trips', () => {
    const assertInstant = (value: unknown): void => {
      expect(typeof value).toBe('string');
      expect(CANONICAL_ISO_PATTERN.test(value as string)).toBe(true);
      expect(new Date(value as string).toISOString()).toBe(value);
    };

    assertInstant(document.source.exportedAt);

    for (const [collection, field, nullable] of timestampFields) {
      for (const row of document.records[collection]) {
        expect(row).toHaveProperty(field);
        if (row[field] === null) {
          expect(nullable).toBe(true);
          continue;
        }
        assertInstant(row[field]);
      }
    }
  });

  it('never emits a value beta.56 requires to be non-empty as null or empty', () => {
    const required: Array<[string, string[]]> = [
      ['socialAccounts', ['platform', 'platformAccountId', 'displayName', 'username', 'status']],
      ['campaigns', ['name']],
      ['posts', ['content', 'contentType', 'status']],
      ['schedules', ['platform', 'status']],
      ['mediaAssets', ['type', 'mimeType']],
      ['templates', ['name', 'content', 'contentType']],
      ['hashtagSets', ['name']],
      ['rssSources', ['url', 'name']],
    ];

    for (const [collection, fields] of required) {
      for (const row of document.records[collection]) {
        for (const field of fields) {
          expect(typeof row[field]).toBe('string');
          // `length`, not `trim().length`: the parser's rule is raw length.
          expect(row[field].length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('backfills the legacy nullable columns rather than emitting null', () => {
    const legacy = document.records.mediaAssets.find((row: any) => row.id === MEDIA_LEGACY);
    expect(legacy.mimeType).toBe(LEGACY_MEDIA_MIME_TYPE);
    expect(legacy.sizeBytes).toBe(LEGACY_MEDIA_SIZE_BYTES);

    const feed = document.records.rssSources.find((row: any) => row.id === RSS_SOURCE);
    expect(feed.name).toBe(legacyRssSourceName(RSS_SOURCE));

    // The backfill is visible in the bytes, not just in the parsed object.
    expect(serialized).toContain(`"mimeType": "${LEGACY_MEDIA_MIME_TYPE}"`);
    expect(serialized).toContain(`"name": "${legacyRssSourceName(RSS_SOURCE)}"`);
    expect(serialized).not.toContain('"mimeType": null');
    expect(serialized).not.toContain('"sizeBytes": null');
  });

  it('emits the two integer counters as safe, non-negative integers', () => {
    const integers: Array<[string, string]> = [
      ['schedules', 'retryCount'],
      ['mediaAssets', 'sizeBytes'],
    ];

    for (const [collection, field] of integers) {
      for (const row of document.records[collection]) {
        expect(Number.isSafeInteger(row[field])).toBe(true);
        expect(row[field]).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('emits every analytics metric as a finite, non-negative number', () => {
    // beta.56 reads all ten with `isSafeNumber`, which asks only for finite and
    // non-negative — so this asserts exactly that and nothing stricter.
    const metrics = [
      'reach',
      'impressions',
      'engagement',
      'views',
      'watchTime',
      'clicks',
      'shares',
      'comments',
      'likes',
      'saves',
    ];

    for (const row of document.records.analytics) {
      for (const field of metrics) {
        expect(typeof row[field]).toBe('number');
        expect(Number.isFinite(row[field])).toBe(true);
        expect(row[field]).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('emits booleans as booleans', () => {
    for (const row of document.records.rssSources) {
      expect(typeof row.autoPost).toBe('boolean');
      expect(typeof row.isActive).toBe('boolean');
    }
  });

  it('stays inside the parser string and array limits', () => {
    // [collection, field, item cap] — hashtags get the larger of the two caps.
    const arrays: Array<[string, string, number]> = [
      ['templates', 'platforms', BETA56_VALUE_LIMITS.MAX_STRING_ARRAY_ITEMS],
      ['rssSources', 'platforms', BETA56_VALUE_LIMITS.MAX_STRING_ARRAY_ITEMS],
      ['hashtagSets', 'hashtags', BETA56_VALUE_LIMITS.MAX_HASHTAG_ARRAY_ITEMS],
    ];

    for (const collection of MIGRATION_RECORD_KEYS) {
      const rows: any[] = document.records[collection];
      expect(rows.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_RECORDS_PER_COLLECTION);

      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === 'string') {
            // The loosest per-string ceiling; the per-field ones below are tighter.
            expect(value.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_CONTENT_STRING);
          }
        }
      }
    }

    for (const [collection, field, maxItems] of arrays) {
      for (const row of document.records[collection]) {
        expect(Array.isArray(row[field])).toBe(true);
        expect(row[field].length).toBeLessThanOrEqual(maxItems);
        for (const item of row[field]) {
          expect(typeof item).toBe('string');
          expect(item.length).toBeGreaterThan(0);
          expect(item.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_SHORT_STRING);
        }
      }
    }

    for (const feed of document.records.rssSources) {
      expect(feed.url.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_URL_STRING);
      expect(feed.name.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_SHORT_STRING);
    }

    // The short-limit fields that are not arrays and not the feed name.
    for (const post of document.records.posts) {
      if (post.title !== null) {
        expect(post.title.length).toBeLessThanOrEqual(BETA56_VALUE_LIMITS.MAX_SHORT_STRING);
      }
    }
    for (const schedule of document.records.schedules) {
      if (schedule.publishedPostId !== null) {
        expect(schedule.publishedPostId.length).toBeLessThanOrEqual(
          BETA56_VALUE_LIMITS.MAX_SHORT_STRING,
        );
      }
      if (schedule.publishedUrl !== null) {
        expect(schedule.publishedUrl.length).toBeLessThanOrEqual(
          BETA56_VALUE_LIMITS.MAX_URL_STRING,
        );
      }
    }
  });

  it('spells an absent value as an explicit null, never as a missing key', () => {
    // `undefined` disappears during serialization, which beta.56 reads as a
    // missing field, so the parsed document is the honest place to check.
    for (const [collection, fields] of expectedFields) {
      for (const row of document.records[collection]) {
        for (const field of fields) {
          expect(Object.prototype.hasOwnProperty.call(row, field)).toBe(true);
          expect(row[field]).not.toBeUndefined();
        }
      }
    }

    expect(document.records.campaigns[0].description).toBeNull();
    expect(document.records.posts[0].title).toBeNull();
    expect(document.records.rssSources[0].lastFetched).toBeNull();
  });

  it('survives a JSON round-trip and is still accepted by the contract guard', () => {
    expect(() => assertManifestContract(document)).not.toThrow();
  });
});
