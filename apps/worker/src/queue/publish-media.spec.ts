process.env.ENCRYPTION_KEY = '0'.repeat(64);

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

import axios from 'axios';

import * as media from './media-source';
import { publishToFacebook, publishToTikTok, publishToYouTube } from './publish.worker';

jest.mock('axios');
jest.mock('./media-source', () => ({ ...jest.requireActual('./media-source'), withLocalCopy: jest.fn() }));

const post = axios.post as jest.Mock;
const put = axios.put as jest.Mock;
const withLocalCopy = media.withLocalCopy as jest.Mock;

const video: media.MediaSource = { kind: 'file', key: 'ws/a.mp4', name: 'a.mp4', isVideo: true, mimeType: 'video/mp4', sizeBytes: 10 };
const image: media.MediaSource = { kind: 'file', key: 'ws/a.png', name: 'a.png', isVideo: false, mimeType: 'image/png', sizeBytes: 10 };
const link: media.MediaSource = { kind: 'link', url: 'https://cdn.example.com/a.png', isVideo: false };

describe('publishing attached files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'publish-media-'));
  const path = join(directory, 'media');
  let uploaded: string;

  beforeAll(() => writeFileSync(path, 'file-bytes'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    withLocalCopy.mockImplementation((_file, use) => use({ path, size: 10 }));
    post.mockResolvedValue({ data: { id: 'fb-1', data: { upload_url: 'https://up', publish_id: 'tt-1' } }, headers: { location: 'https://yt-up' } });
    put.mockImplementation(async (_url, stream) => {
      uploaded = await text(stream);
      return { data: { id: 'yt-1' } };
    });
  });

  const sentForm = async () => {
    const [url, form] = post.mock.calls[0];
    const source = form.get('source');
    return { url, form, name: source?.name, type: source?.type, bytes: source && (await source.text()) };
  };

  it('sends an uploaded video to Facebook as a video, with its bytes', async () => {
    await publishToFacebook('caption', [video], 'tok', 'page');
    const sent = await sentForm();
    expect(sent).toMatchObject({ name: 'a.mp4', type: 'video/mp4', bytes: 'file-bytes' });
    expect(sent.url).toMatch(/\/page\/videos$/);
    expect(sent.form.get('description')).toBe('caption');
  });

  it('sends an uploaded image to Facebook as a photo, with its bytes', async () => {
    await publishToFacebook('caption', [image], 'tok', 'page');
    const sent = await sentForm();
    expect(sent).toMatchObject({ name: 'a.png', type: 'image/png', bytes: 'file-bytes' });
    expect(sent.url).toMatch(/\/page\/photos$/);
  });

  it('lets Facebook fetch a public link itself', async () => {
    await publishToFacebook('caption', [link], 'tok', 'page');
    const { form } = await sentForm();
    expect(form.get('url')).toBe('https://cdn.example.com/a.png');
    expect(withLocalCopy).not.toHaveBeenCalled();
  });

  it('uploads the stored video to YouTube with its real type and size', async () => {
    await publishToYouTube('t', 'd', [{ ...video, mimeType: 'video/quicktime' } as media.MediaSource], 'tok');
    expect(post.mock.calls[0][2].headers).toMatchObject({
      'X-Upload-Content-Type': 'video/quicktime',
      'X-Upload-Content-Length': '10',
    });
    expect(uploaded).toBe('file-bytes');
    expect(put.mock.calls[0][2].headers['Content-Length']).toBe('10');
  });

  it('tells TikTok the real size of the video', async () => {
    await publishToTikTok('c', [video], 'tok');
    expect(post.mock.calls[0][1].source_info).toEqual({
      source: 'FILE_UPLOAD',
      video_size: 10,
      chunk_size: 10,
      total_chunk_count: 1,
    });
    expect(uploaded).toBe('file-bytes');
  });

  it.each([
    ['YouTube', () => publishToYouTube('t', 'd', [image], 'tok')],
    ['YouTube without a file', () => publishToYouTube('t', 'd', [], 'tok')],
    ['TikTok', () => publishToTikTok('c', [link], 'tok')],
    ['TikTok without a file', () => publishToTikTok('c', [], 'tok')],
  ])('explains that %s needs an uploaded video instead of calling it', async (_label, publish) => {
    await expect(publish()).rejects.toThrow('video');
    expect(post).not.toHaveBeenCalled();
  });
});
