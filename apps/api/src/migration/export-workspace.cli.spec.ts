import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import { assertOutputPathAvailable, writeJsonFileExclusive } from './atomic-json-file';
import {
  CliDependencies,
  EXIT_FAILURE,
  EXIT_SUCCESS,
  KNOWN_FLAGS,
  WORKSPACE_ID_PATTERN,
  parseCliArgs,
  redactSecrets,
  runCli,
} from './export-workspace.cli';
import { MigrationExportError } from './migration.errors';
import {
  ExportClock,
  MIGRATION_RECORD_KEYS,
  MIGRATION_SCHEMA,
  MIGRATION_SOURCE_APPLICATION,
  MIGRATION_SOURCE_APP_VERSION,
  MIGRATION_VERSION,
  MigrationManifestV1,
  MigrationPrismaClient,
} from './migration.types';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

const SECRET_CONTENT = 'CONFIDENTIAL-post-body-that-must-not-be-logged';

const EXPORTED_AT = '2026-08-24T09:15:00.000Z';
const FIXED_CLOCK: ExportClock = () => new Date(EXPORTED_AT);

function buildManifest(): MigrationManifestV1 {
  return {
    schema: MIGRATION_SCHEMA,
    version: MIGRATION_VERSION,
    source: {
      application: MIGRATION_SOURCE_APPLICATION,
      appVersion: MIGRATION_SOURCE_APP_VERSION,
      exportedAt: EXPORTED_AT,
      workspace: { id: WORKSPACE_ID, name: 'Legacy Workspace' },
    },
    records: {
      socialAccounts: [],
      campaigns: [],
      posts: [
        {
          id: 'post-1',
          campaignId: null,
          title: null,
          content: SECRET_CONTENT,
          contentType: 'feed',
          status: 'draft',
          scheduledAt: null,
          createdAt: '2026-01-05T00:00:00.000Z',
          updatedAt: '2026-01-05T00:00:00.000Z',
        },
      ],
      schedules: [],
      mediaAssets: [],
      templates: [],
      hashtagSets: [],
      rssSources: [],
      analytics: [],
    },
  };
}

interface TestRig {
  overrides: Partial<CliDependencies>;
  out: string[];
  err: string[];
  disconnects: number;
  clientsCreated: number;
  exportCalls: Array<{ workspaceId: string; clock: ExportClock }>;
  writes: Array<{ targetPath: string; contents: string }>;
}

function createRig(
  options: {
    manifest?: MigrationManifestV1;
    exportError?: Error;
    writeError?: Error;
    availabilityError?: Error;
    realFilesystem?: boolean;
  } = {},
): TestRig {
  const out: string[] = [];
  const err: string[] = [];
  const state = { disconnects: 0, clientsCreated: 0 };
  const exportCalls: Array<{ workspaceId: string; clock: ExportClock }> = [];
  const writes: Array<{ targetPath: string; contents: string }> = [];

  const prisma: MigrationPrismaClient = {
    $transaction: async () => {
      throw new Error('the CLI must delegate all database work to exportWorkspace');
    },
    $disconnect: async () => {
      state.disconnects += 1;
    },
  } as unknown as MigrationPrismaClient;

  const overrides: Partial<CliDependencies> = {
    io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    clock: FIXED_CLOCK,
    createPrismaClient: () => {
      state.clientsCreated += 1;
      return prisma;
    },
    exportWorkspace: async (_client, workspaceId, clock) => {
      exportCalls.push({ workspaceId, clock });
      if (options.exportError) throw options.exportError;
      return options.manifest ?? buildManifest();
    },
    assertOutputPathAvailable: options.realFilesystem
      ? assertOutputPathAvailable
      : async (targetPath) => {
          if (options.availabilityError) throw options.availabilityError;
          void targetPath;
        },
    writeJsonFileExclusive: options.realFilesystem
      ? writeJsonFileExclusive
      : async (targetPath, contents) => {
          if (options.writeError) throw options.writeError;
          writes.push({ targetPath, contents });
        },
  };

  return {
    overrides,
    out,
    err,
    exportCalls,
    writes,
    get disconnects() {
      return state.disconnects;
    },
    get clientsCreated() {
      return state.clientsCreated;
    },
  };
}

const absolute = (...segments: string[]) =>
  path.resolve(path.join(os.tmpdir(), 'izzi-cli-spec', ...segments));

describe('parseCliArgs', () => {
  const validArgv = ['--workspace', WORKSPACE_ID, '--out', absolute('export.json')];

  it('accepts an exact UUID and an absolute .json path', () => {
    expect(parseCliArgs(validArgv)).toEqual({
      workspaceId: WORKSPACE_ID,
      outputPath: path.normalize(absolute('export.json')),
    });
  });

  it('accepts --flag=value form and either argument order', () => {
    const out = absolute('export.json');

    expect(parseCliArgs([`--out=${out}`, `--workspace=${WORKSPACE_ID}`])).toEqual({
      workspaceId: WORKSPACE_ID,
      outputPath: path.normalize(out),
    });
  });

  it('knows exactly two flags', () => {
    expect([...KNOWN_FLAGS]).toEqual(['workspace', 'out']);
  });

  const rejects = (argv: string[], code: string) => {
    let caught: any;
    try {
      parseCliArgs(argv);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationExportError);
    expect(caught.code).toBe(code);
  };

  it('rejects unknown arguments', () => {
    rejects([...validArgv, '--force'], 'unknown_argument');
    rejects([...validArgv, '--out-file', absolute('x.json')], 'unknown_argument');
    rejects(['--Workspace', WORKSPACE_ID, '--out', absolute('x.json')], 'unknown_argument');
  });

  it('rejects duplicate arguments', () => {
    rejects([...validArgv, '--workspace', WORKSPACE_ID], 'duplicate_argument');
    rejects([...validArgv, `--out=${absolute('other.json')}`], 'duplicate_argument');
  });

  it('rejects positional arguments', () => {
    rejects([WORKSPACE_ID, ...validArgv], 'unexpected_argument');
    rejects([...validArgv, 'extra'], 'unexpected_argument');
    rejects(['--'], 'unexpected_argument');
  });

  it('rejects flags without a value', () => {
    rejects(['--workspace'], 'missing_value');
    rejects(['--workspace', '--out', absolute('x.json')], 'missing_value');
    rejects(['--workspace=', '--out', absolute('x.json')], 'missing_value');
  });

  it('rejects a missing required argument', () => {
    rejects(['--workspace', WORKSPACE_ID], 'missing_argument');
    rejects(['--out', absolute('x.json')], 'missing_argument');
    rejects([], 'missing_argument');
  });

  it('rejects anything that is not an exact UUID', () => {
    for (const value of [
      'not-a-uuid',
      '11111111-1111-4111-8111-11111111111', // one digit short
      '11111111-1111-4111-8111-1111111111111', // one digit long
      `  ${WORKSPACE_ID}  `,
      `${WORKSPACE_ID}\n`,
      '11111111111141118111111111111111',
      "11111111-1111-4111-8111-111111111111' OR 1=1--",
      'zzzzzzzz-1111-4111-8111-111111111111',
    ]) {
      rejects(['--workspace', value, '--out', absolute('x.json')], 'invalid_workspace_id');
    }

    expect(WORKSPACE_ID_PATTERN.test(WORKSPACE_ID)).toBe(true);
  });

  it('rejects an output path that is not absolute or not .json', () => {
    rejects(['--workspace', WORKSPACE_ID, '--out', 'export.json'], 'invalid_output_path');
    rejects(['--workspace', WORKSPACE_ID, '--out', './export.json'], 'invalid_output_path');
    rejects(['--workspace', WORKSPACE_ID, '--out', absolute('export.txt')], 'invalid_output_path');
    rejects(['--workspace', WORKSPACE_ID, '--out', absolute('export')], 'invalid_output_path');
    rejects(['--workspace', WORKSPACE_ID, '--out', absolute('.json')], 'invalid_output_path');
    rejects(
      ['--workspace', WORKSPACE_ID, '--out', `${absolute('export.json')}\0.txt`],
      'invalid_output_path',
    );
  });
});

describe('redactSecrets', () => {
  it('strips credentials from connection strings', () => {
    expect(redactSecrets('cannot reach postgresql://admin:hunter2@db.internal:5432/app')).toBe(
      'cannot reach postgresql://***:***@db.internal:5432/app',
    );
    expect(redactSecrets('redis://user:swordfish@cache:6379')).toBe('redis://***:***@cache:6379');
  });

  it('leaves messages without credentials alone', () => {
    expect(redactSecrets('workspace 11111111-1111-4111-8111-111111111111 does not exist')).toBe(
      'workspace 11111111-1111-4111-8111-111111111111 does not exist',
    );
  });

  it('strips a verbatim DATABASE_URL', () => {
    const original = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://svc:topsecret@10.0.0.5:5432/legacy?schema=public';
    try {
      const message = `P1001: could not connect using ${process.env.DATABASE_URL}`;
      expect(redactSecrets(message)).not.toContain('topsecret');
    } finally {
      process.env.DATABASE_URL = original;
    }
  });
});

describe('runCli', () => {
  const outputPath = () => absolute('export.json');

  it('exports, writes and reports success', async () => {
    const rig = createRig();

    const code = await runCli(
      ['--workspace', WORKSPACE_ID, '--out', outputPath()],
      rig.overrides,
    );

    expect(code).toBe(EXIT_SUCCESS);
    expect(rig.exportCalls.map((call) => call.workspaceId)).toEqual([WORKSPACE_ID]);
    // The clock is the CLI's, not the exporter's default.
    expect(rig.exportCalls[0].clock).toBe(FIXED_CLOCK);
    expect(rig.writes).toHaveLength(1);
    expect(rig.writes[0].targetPath).toBe(path.normalize(outputPath()));
    expect(JSON.parse(rig.writes[0].contents).schema).toBe(MIGRATION_SCHEMA);
    expect(rig.err).toEqual([]);
    expect(rig.disconnects).toBe(1);
  });

  it('reports only counts on stdout, never manifest content', async () => {
    const rig = createRig();

    await runCli(['--workspace', WORKSPACE_ID, '--out', outputPath()], rig.overrides);

    expect(rig.out).toHaveLength(1);
    const [summary] = rig.out;
    expect(summary).toContain(WORKSPACE_ID);
    expect(summary).toContain(`exportedAt=${EXPORTED_AT}`);
    expect(summary).toContain('posts=1');
    for (const key of MIGRATION_RECORD_KEYS) {
      expect(summary).toContain(`${key}=`);
    }
    expect(summary).not.toContain(SECRET_CONTENT);
    expect(summary).not.toContain('"records"');
    expect(summary).not.toContain('Legacy Workspace');
  });

  it('keeps manifest content out of stderr when writing fails', async () => {
    const rig = createRig({ writeError: new Error('disk full') });

    const code = await runCli(['--workspace', WORKSPACE_ID, '--out', outputPath()], rig.overrides);

    expect(code).toBe(EXIT_FAILURE);
    expect(rig.out).toEqual([]);
    expect(rig.err.join('\n')).not.toContain(SECRET_CONTENT);
    expect(rig.err.join('\n')).toContain('unexpected_error');
    expect(rig.disconnects).toBe(1);
  });

  it('redacts connection credentials that bubble up from the driver', async () => {
    const rig = createRig({
      exportError: new Error('P1001: server at postgresql://svc:hunter2@10.0.0.5:5432 unreachable'),
    });

    await runCli(['--workspace', WORKSPACE_ID, '--out', outputPath()], rig.overrides);

    const stderr = rig.err.join('\n');
    expect(stderr).not.toContain('hunter2');
    expect(stderr).toContain('***:***@');
  });

  describe('malformed input', () => {
    const cases: Array<[string, string[]]> = [
      ['unknown argument', ['--workspace', WORKSPACE_ID, '--out', absolute('a.json'), '--force']],
      ['duplicate argument', ['--workspace', WORKSPACE_ID, '--workspace', WORKSPACE_ID, '--out', absolute('a.json')]],
      ['positional argument', ['export', '--workspace', WORKSPACE_ID, '--out', absolute('a.json')]],
      ['missing value', ['--workspace', '--out', absolute('a.json')]],
      ['missing argument', ['--workspace', WORKSPACE_ID]],
      ['bad uuid', ['--workspace', 'nope', '--out', absolute('a.json')]],
      ['relative path', ['--workspace', WORKSPACE_ID, '--out', 'a.json']],
      ['wrong extension', ['--workspace', WORKSPACE_ID, '--out', absolute('a.txt')]],
    ];

    it.each(cases)('rejects %s without touching the database', async (_label, argv) => {
      const rig = createRig();

      const code = await runCli(argv, rig.overrides);

      expect(code).toBe(EXIT_FAILURE);
      expect(rig.out).toEqual([]);
      expect(rig.err.length).toBeGreaterThan(0);
      expect(rig.err.join('\n')).toContain('usage:');
      expect(rig.exportCalls).toEqual([]);
      expect(rig.writes).toEqual([]);
      // Nothing was opened, so there is nothing to disconnect.
      expect(rig.clientsCreated).toBe(0);
    });
  });

  describe('database lifecycle', () => {
    it('disconnects after a failed export', async () => {
      const rig = createRig({ exportError: new MigrationExportError('workspace_not_found', 'gone') });

      const code = await runCli(['--workspace', WORKSPACE_ID, '--out', outputPath()], rig.overrides);

      expect(code).toBe(EXIT_FAILURE);
      expect(rig.err.join('\n')).toContain('workspace_not_found');
      expect(rig.writes).toEqual([]);
      expect(rig.disconnects).toBe(1);
    });

    it('disconnects when the destination is refused', async () => {
      const rig = createRig({
        availabilityError: new MigrationExportError('output_exists', 'already there'),
      });

      const code = await runCli(['--workspace', WORKSPACE_ID, '--out', outputPath()], rig.overrides);

      expect(code).toBe(EXIT_FAILURE);
      expect(rig.err.join('\n')).toContain('output_exists');
      // Refused before any query ran.
      expect(rig.exportCalls).toEqual([]);
      expect(rig.disconnects).toBe(1);
    });
  });

  describe('against the real filesystem', () => {
    let directory: string;

    beforeEach(async () => {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), 'izzi-cli-'));
    });

    afterEach(async () => {
      await fs.rm(directory, { recursive: true, force: true });
    });

    it('writes a parseable manifest and nothing else', async () => {
      const target = path.join(directory, 'export.json');
      const rig = createRig({ realFilesystem: true });

      const code = await runCli(['--workspace', WORKSPACE_ID, '--out', target], rig.overrides);

      expect(code).toBe(EXIT_SUCCESS);
      expect(await fs.readdir(directory)).toEqual(['export.json']);

      const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
      expect(Object.keys(parsed)).toEqual(['schema', 'version', 'source', 'records']);
      expect(parsed.schema).toBe('izzi-auto-post-migration');
      expect(parsed.version).toBe(1);
      expect(parsed.source).toEqual({
        application: '@auto-post/api',
        appVersion: MIGRATION_SOURCE_APP_VERSION,
        exportedAt: EXPORTED_AT,
        workspace: { id: WORKSPACE_ID, name: 'Legacy Workspace' },
      });
      expect(parsed).not.toHaveProperty('workspace');
      expect(Object.keys(parsed.records)).toEqual([...MIGRATION_RECORD_KEYS]);
    });

    it('refuses an existing target, leaves it intact and writes no temporary file', async () => {
      const target = path.join(directory, 'export.json');
      await fs.writeFile(target, 'ORIGINAL', 'utf8');
      const rig = createRig({ realFilesystem: true });

      const code = await runCli(['--workspace', WORKSPACE_ID, '--out', target], rig.overrides);

      expect(code).toBe(EXIT_FAILURE);
      expect(rig.err.join('\n')).toContain('output_exists');
      expect(await fs.readFile(target, 'utf8')).toBe('ORIGINAL');
      expect(await fs.readdir(directory)).toEqual(['export.json']);
      expect(rig.disconnects).toBe(1);
    });
  });
});
