import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';

import { MigrationExportError } from './migration.errors';

/**
 * Owner read/write only. Honoured on POSIX; Windows maps this onto its own ACL
 * model and effectively ignores the group/other bits, hence "where supported".
 */
export const EXPORT_FILE_MODE = 0o600;

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

/**
 * Filesystems and mount configurations where `link()` is unavailable rather
 * than merely refused. On these we fall back to `rename()`.
 */
const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EXDEV', 'ENOSYS', 'EOPNOTSUPP', 'EMLINK']);

/**
 * Fail fast when the destination is already taken.
 *
 * Uses `lstat` rather than `access`, so a dangling symlink still counts as an
 * existing target — following it would write outside the destination directory.
 */
export async function assertOutputPathAvailable(targetPath: string): Promise<void> {
  try {
    await fs.lstat(targetPath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }

  throw new MigrationExportError(
    'output_exists',
    `output path already exists and will not be overwritten: ${targetPath}`,
  );
}

function temporaryPathFor(targetPath: string): string {
  // Same directory as the target, so the publish step never crosses a
  // filesystem boundary. Dot-prefixed and `.tmp`-suffixed so a crashed run
  // leaves something obviously disposable behind.
  const unique = `${process.pid.toString(36)}.${randomBytes(8).toString('hex')}`;
  return path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${unique}.tmp`);
}

/**
 * Publish the finished temporary file under the target name.
 *
 * `link()` is both atomic and exclusive: it fails with EEXIST instead of
 * clobbering an existing file, which `rename()` cannot do. The rename fallback
 * only runs on filesystems without hard links, and is guarded by an explicit
 * existence check first.
 */
async function publishExclusively(temporaryPath: string, targetPath: string): Promise<void> {
  try {
    await fs.link(temporaryPath, targetPath);
    return;
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') {
      throw new MigrationExportError(
        'output_exists',
        `output path already exists and will not be overwritten: ${targetPath}`,
      );
    }
    if (!LINK_UNSUPPORTED_CODES.has(code ?? '')) {
      throw error;
    }
  }

  await assertOutputPathAvailable(targetPath);
  await fs.rename(temporaryPath, targetPath);
}

/** Best-effort directory flush; not available on every platform (e.g. Windows). */
async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch {
    // Durability nicety only — the file itself is already fsync'd.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Write `contents` to `targetPath` as UTF-8, atomically and without ever
 * overwriting an existing file.
 *
 * A reader can only ever observe the complete document: the bytes are written
 * and fsync'd to a temporary file in the destination directory first, and only
 * then linked into place under the final name. The temporary file is removed on
 * every path, success or failure.
 */
export async function writeJsonFileExclusive(
  targetPath: string,
  contents: string,
): Promise<void> {
  const temporaryPath = temporaryPathFor(targetPath);

  try {
    const handle = await fs.open(temporaryPath, 'wx', EXPORT_FILE_MODE);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await publishExclusively(temporaryPath, targetPath);
    await syncDirectory(path.dirname(targetPath));
  } finally {
    // After a successful `link()` this drops the temporary name and leaves the
    // published file untouched; after `rename()` or a failure it is a no-op or
    // a cleanup respectively.
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
