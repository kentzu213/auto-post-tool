import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { MediaAsset, Platform } from '@prisma/client';
import { UnrecoverableError } from 'bullmq';

/** Above this TikTok requires a chunked upload, which is not implemented. */
const TIKTOK_MAX_VIDEO_BYTES = 64 * 1024 * 1024;

/**
 * Where the bytes of an attachment come from.
 *
 * - `file`: uploaded through Auto Post and read from object storage by its key.
 * - `link`: a public address. It is only handed to platforms that fetch links themselves; this
 *   server never opens an address that a customer typed.
 */
export type MediaSource =
  | { kind: 'file'; key: string; name: string; isVideo: boolean; mimeType: string; sizeBytes: number | null }
  | { kind: 'link'; url: string; isVideo: boolean };

export type MediaFile = Extract<MediaSource, { kind: 'file' }>;

export function toMediaSources(
  assets: Array<Pick<MediaAsset, 'key' | 'url' | 'type' | 'mimeType' | 'sizeBytes'>>,
  workspaceId: string,
): MediaSource[] {
  return assets.map((asset) => {
    const isVideo = asset.type === 'video';
    // Only links have an address. Older rows also carry a made-up key, so the address decides.
    if (asset.url) {
      if (!asset.url.startsWith('https://')) {
        throw new UnrecoverableError('Link đính kèm phải là địa chỉ https công khai');
      }
      return { kind: 'link', url: asset.url, isVideo };
    }
    if (!asset.key.startsWith(`${workspaceId}/`) || asset.key.includes('..')) {
      throw new UnrecoverableError('Tệp đính kèm không thuộc workspace của bài viết');
    }
    return {
      kind: 'file',
      key: asset.key,
      name: asset.key.slice(asset.key.lastIndexOf('/') + 1),
      isVideo,
      mimeType: asset.mimeType || (isVideo ? 'video/mp4' : 'image/jpeg'),
      sizeBytes: asset.sizeBytes,
    };
  });
}

/**
 * The uploaded video YouTube and TikTok need. Only the author can fix a wrong attachment, so the
 * error ends the job instead of being retried.
 */
export function requireVideoFile(sources: MediaSource[], platform: Platform): MediaFile {
  const [source] = sources;
  const name = platform === 'tiktok' ? 'TikTok' : 'YouTube';
  if (!source || source.kind !== 'file' || !source.isVideo) {
    throw new UnrecoverableError(`${name} cần một tệp video được tải lên từ máy`);
  }
  if (platform === 'tiktok' && (source.sizeBytes ?? 0) > TIKTOK_MAX_VIDEO_BYTES) {
    throw new UnrecoverableError('TikTok chỉ nhận video tối đa 64MB; hãy nén video rồi thử lại');
  }
  return source;
}

let client: S3Client | undefined;

function storage(): S3Client {
  client ??= new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'us-east-1',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') !== 'false',
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? '',
      secretAccessKey: process.env.S3_SECRET_KEY ?? '',
    },
  });
  return client;
}

/**
 * Puts the file on local disk while `use` runs. Several 100 MB videos can be publishing at once on
 * a server with little memory, so uploads stream from disk instead of holding the bytes.
 */
export async function withLocalCopy<T>(
  file: MediaFile,
  use: (copy: { path: string; size: number }) => Promise<T>,
): Promise<T> {
  const { Body } = await storage().send(
    new GetObjectCommand({ Bucket: process.env.S3_BUCKET_NAME, Key: file.key }),
  );
  if (!Body) throw new Error('Không đọc được tệp đính kèm từ kho lưu trữ');

  const directory = await mkdtemp(join(tmpdir(), 'auto-post-'));
  try {
    const path = join(directory, 'media');
    await pipeline(Body as Readable, createWriteStream(path));
    return await use({ path, size: (await stat(path)).size });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
