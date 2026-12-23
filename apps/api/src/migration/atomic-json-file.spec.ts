import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  EXPORT_FILE_MODE,
  assertOutputPathAvailable,
  writeJsonFileExclusive,
} from './atomic-json-file';
import { MigrationExportError } from './migration.errors';

describe('atomic json file', () => {
  let directory: string;
  let target: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'izzi-migration-'));
    target = path.join(directory, 'export.json');
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  const listDirectory = () => fs.readdir(directory);

  describe('writeJsonFileExclusive', () => {
    it('writes the complete document as UTF-8', async () => {
      // Non-ASCII on purpose: the encoding has to be explicit, not the default.
      const contents = '{\n  "name": "Chiến dịch — ☂"\n}\n';

      await writeJsonFileExclusive(target, contents);

      expect(await fs.readFile(target, 'utf8')).toBe(contents);
      expect((await fs.readFile(target)).equals(Buffer.from(contents, 'utf8'))).toBe(true);
    });

    it('leaves no temporary file behind on success', async () => {
      await writeJsonFileExclusive(target, '{}\n');

      expect(await listDirectory()).toEqual(['export.json']);
    });

    it('refuses to overwrite an existing target and leaves it untouched', async () => {
      await fs.writeFile(target, 'ORIGINAL', 'utf8');

      await expect(writeJsonFileExclusive(target, '{"new":true}\n')).rejects.toMatchObject({
        code: 'output_exists',
      });
      expect(await fs.readFile(target, 'utf8')).toBe('ORIGINAL');
    });

    it('cleans up its temporary file when publishing fails', async () => {
      await fs.writeFile(target, 'ORIGINAL', 'utf8');

      await expect(writeJsonFileExclusive(target, '{"new":true}\n')).rejects.toThrow(
        MigrationExportError,
      );

      // Only the pre-existing target survives — no orphaned *.tmp scratch file.
      expect(await listDirectory()).toEqual(['export.json']);
    });

    it('cleans up its temporary file when the write itself fails', async () => {
      const unserializable = {
        toString() {
          throw new Error('boom');
        },
      };

      await expect(
        writeJsonFileExclusive(target, unserializable as unknown as string),
      ).rejects.toThrow();

      expect(await listDirectory()).toEqual([]);
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('fails instead of writing when the destination directory does not exist', async () => {
      const missing = path.join(directory, 'nested', 'export.json');

      await expect(writeJsonFileExclusive(missing, '{}\n')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await listDirectory()).toEqual([]);
    });

    it('never exposes a partially written document under the target name', async () => {
      // The bytes are written to a scratch file and only then linked into place,
      // so at no point does the target name refer to an incomplete document.
      const contents = `${'x'.repeat(512 * 1024)}`;

      await writeJsonFileExclusive(target, contents);

      const stat = await fs.stat(target);
      expect(stat.size).toBe(Buffer.byteLength(contents, 'utf8'));
      expect(await listDirectory()).toEqual(['export.json']);
    });

    const posixOnly = process.platform === 'win32' ? it.skip : it;
    posixOnly('creates the file with a restrictive mode', async () => {
      await writeJsonFileExclusive(target, '{}\n');

      const stat = await fs.stat(target);
      // eslint-disable-next-line no-bitwise
      expect(stat.mode & 0o777).toBe(EXPORT_FILE_MODE);
    });
  });

  describe('assertOutputPathAvailable', () => {
    it('resolves when nothing occupies the path', async () => {
      await expect(assertOutputPathAvailable(target)).resolves.toBeUndefined();
    });

    it('rejects with output_exists when a file is already there', async () => {
      await fs.writeFile(target, '{}', 'utf8');

      await expect(assertOutputPathAvailable(target)).rejects.toBeInstanceOf(MigrationExportError);
      await expect(assertOutputPathAvailable(target)).rejects.toMatchObject({
        code: 'output_exists',
      });
    });

    it('rejects when a directory occupies the path', async () => {
      await fs.mkdir(target);

      await expect(assertOutputPathAvailable(target)).rejects.toMatchObject({
        code: 'output_exists',
      });
    });
  });
});
