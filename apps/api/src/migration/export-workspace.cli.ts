import * as path from 'path';

import { assertOutputPathAvailable, writeJsonFileExclusive } from './atomic-json-file';
import { MigrationExportError } from './migration.errors';
import {
  ExportClock,
  MIGRATION_RECORD_KEYS,
  MigrationManifestV1,
  MigrationPrismaClient,
} from './migration.types';
import { SYSTEM_CLOCK, exportWorkspace, serializeManifest } from './workspace-export.service';

export const EXIT_SUCCESS = 0;
export const EXIT_FAILURE = 1;

const LOG_PREFIX = '[migration-export]';

export const USAGE =
  'usage: node dist/migration/export-workspace.cli.js ' +
  '--workspace <uuid> --out <absolute .json path>';

/** Exactly the two flags this CLI accepts. Anything else is an error. */
export const KNOWN_FLAGS = ['workspace', 'out'] as const;

/**
 * Canonical 8-4-4-4-12 hexadecimal shape only — deliberately looser than
 * `BETA56_UUID_PATTERN`, which also pins the RFC 4122 version and variant
 * nibbles. This one guards a lookup key, not a manifest value: an id that is
 * well-formed here but not a legal beta.56 UUID must fail in
 * `assertManifestContract` with `manifest_contract_violation`, not be rejected
 * as a typo. Hex case is preserved for the lookup.
 */
export const WORKSPACE_ID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Cap on borrowed error text, so a large driver error cannot flood the log. */
const MAX_ERROR_MESSAGE_LENGTH = 500;

export interface ParsedCliArgs {
  workspaceId: string;
  outputPath: string;
}

/**
 * Strict argument parsing: only `--workspace` and `--out`, each exactly once,
 * each with a value. Both `--flag value` and `--flag=value` are accepted.
 *
 * Unknown flags, repeats and positional arguments are rejected rather than
 * ignored — a typo must not silently produce an export of the wrong workspace.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const known = new Set<string>(KNOWN_FLAGS);
  const values = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--') || token === '--') {
      throw new MigrationExportError(
        'unexpected_argument',
        `unexpected positional argument at position ${index + 1}`,
      );
    }

    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);

    if (!known.has(name)) {
      throw new MigrationExportError('unknown_argument', `unknown argument --${name}`);
    }
    if (values.has(name)) {
      throw new MigrationExportError('duplicate_argument', `duplicate argument --${name}`);
    }

    let value: string;
    if (separator === -1) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new MigrationExportError('missing_value', `--${name} requires a value`);
      }
      value = next;
      index += 1;
    } else {
      value = token.slice(separator + 1);
    }

    if (value === '') {
      throw new MigrationExportError('missing_value', `--${name} requires a non-empty value`);
    }

    values.set(name, value);
  }

  for (const flag of KNOWN_FLAGS) {
    if (!values.has(flag)) {
      throw new MigrationExportError('missing_argument', `missing required argument --${flag}`);
    }
  }

  const workspaceId = values.get('workspace');
  const outputPath = values.get('out');

  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new MigrationExportError(
      'invalid_workspace_id',
      '--workspace must be an exact UUID (8-4-4-4-12 hexadecimal form)',
    );
  }

  if (outputPath.includes('\0')) {
    throw new MigrationExportError('invalid_output_path', '--out must not contain NUL bytes');
  }
  if (!path.isAbsolute(outputPath)) {
    throw new MigrationExportError('invalid_output_path', '--out must be an absolute path');
  }
  if (path.extname(outputPath) !== '.json') {
    throw new MigrationExportError('invalid_output_path', '--out must end in .json');
  }

  return { workspaceId, outputPath: path.normalize(outputPath) };
}

/**
 * Strip credentials from anything borrowed from a lower layer before it reaches
 * a terminal or a log file. Prisma connection errors, in particular, can quote
 * the datasource URL verbatim.
 */
export function redactSecrets(message: string): string {
  let redacted = message.replace(
    /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]*@/gi,
    '$1***:***@',
  );

  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl && redacted.includes(databaseUrl)) {
    redacted = redacted.split(databaseUrl).join('***');
  }

  return redacted;
}

function formatError(error: unknown): string {
  if (error instanceof MigrationExportError) {
    return `${LOG_PREFIX} ${error.code}: ${redactSecrets(error.message)}`;
  }

  const name = error instanceof Error ? error.name : 'Error';
  const raw = error instanceof Error ? error.message : String(error);
  const message = redactSecrets(raw.split('\n')[0]).slice(0, MAX_ERROR_MESSAGE_LENGTH);
  return `${LOG_PREFIX} unexpected_error: ${name}: ${message}`;
}

/**
 * Success line. Deliberately limited to the workspace id, the export instant,
 * the destination and per-collection counts — the manifest itself is never
 * echoed, and neither is the workspace name.
 */
function formatSummary(manifest: MigrationManifestV1, outputPath: string): string {
  const counts = MIGRATION_RECORD_KEYS.map(
    (key) => `${key}=${manifest.records[key].length}`,
  ).join(' ');
  const { workspace, exportedAt } = manifest.source;
  return (
    `${LOG_PREFIX} wrote ${outputPath} workspace=${workspace.id} ` +
    `exportedAt=${exportedAt} ${counts}`
  );
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface CliDependencies {
  io: CliIo;
  /** Injected so tests can pin `source.exportedAt` to a fixed instant. */
  clock: ExportClock;
  createPrismaClient(): MigrationPrismaClient;
  exportWorkspace(
    prisma: MigrationPrismaClient,
    workspaceId: string,
    clock: ExportClock,
  ): Promise<MigrationManifestV1>;
  assertOutputPathAvailable(targetPath: string): Promise<void>;
  writeJsonFileExclusive(targetPath: string, contents: string): Promise<void>;
}

function defaultDependencies(): CliDependencies {
  return {
    io: {
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
    },
    clock: SYSTEM_CLOCK,
    createPrismaClient: () => {
      // Required lazily so that argument-parsing tests — and any failure before
      // the database is touched — never load the generated client.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { PrismaClient } = require('@prisma/client');
      return new PrismaClient() as MigrationPrismaClient;
    },
    exportWorkspace,
    assertOutputPathAvailable,
    writeJsonFileExclusive,
  };
}

/**
 * Run the exporter and return the process exit code.
 *
 * Once a client exists it is disconnected on every outcome — success, export
 * failure, refused destination or write failure.
 */
export async function runCli(
  argv: readonly string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const deps: CliDependencies = { ...defaultDependencies(), ...overrides };

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    deps.io.stderr(formatError(error));
    deps.io.stderr(USAGE);
    return EXIT_FAILURE;
  }

  const prisma = deps.createPrismaClient();
  try {
    // Refuse a taken destination before doing any database work. The write path
    // re-checks atomically; this is the fast, friendly rejection.
    await deps.assertOutputPathAvailable(args.outputPath);

    const manifest = await deps.exportWorkspace(prisma, args.workspaceId, deps.clock);
    await deps.writeJsonFileExclusive(args.outputPath, serializeManifest(manifest));

    deps.io.stdout(formatSummary(manifest, args.outputPath));
    return EXIT_SUCCESS;
  } catch (error) {
    deps.io.stderr(formatError(error));
    return EXIT_FAILURE;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/* istanbul ignore next -- process entry point */
if (require.main === module) {
  void runCli(process.argv.slice(2)).then((code) => {
    // Set the code rather than calling process.exit(), so stdout/stderr flush.
    process.exitCode = code;
  });
}
