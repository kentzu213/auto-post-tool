import { MediaSource, requireVideoFile, toMediaSources } from './media-source';

const WS = 'ws-1';
const asset = (over: Record<string, unknown>) => ({ url: '', key: '', type: 'image', mimeType: null, sizeBytes: null, ...over }) as any;

describe('toMediaSources', () => {
  it('reads an uploaded file by its key', () => {
    expect(toMediaSources([asset({ key: 'ws-1/a-clip.mp4', type: 'video', mimeType: 'video/mp4', sizeBytes: 7 })], WS)).toEqual([
      { kind: 'file', key: 'ws-1/a-clip.mp4', name: 'a-clip.mp4', isVideo: true, mimeType: 'video/mp4', sizeBytes: 7 },
    ]);
  });

  it('passes a public link on without fetching it', () => {
    expect(toMediaSources([asset({ url: 'https://cdn.example.com/a.png' })], WS)).toEqual([
      { kind: 'link', url: 'https://cdn.example.com/a.png', isVideo: false },
    ]);
  });

  it('still reads a link stored by the previous version, which also had a made-up key', () => {
    const old = asset({ key: 'uploads/ws-1/post-1/media_0', url: 'https://cdn.example.com/a.png' });
    expect(toMediaSources([old], WS)).toEqual([
      { kind: 'link', url: 'https://cdn.example.com/a.png', isVideo: false },
    ]);
  });

  it.each([
    ['a file of another workspace', { key: 'ws-2/a.png' }],
    ['a key that climbs out', { key: 'ws-1/../ws-2/a.png' }],
    ['a local path', { url: '/uploads/../../proc/self/environ' }],
    ['an internal address', { url: 'http://minio:9000/bucket/a.png' }],
  ])('refuses %s', (_label, over) => {
    expect(() => toMediaSources([asset(over)], WS)).toThrow();
  });
});

describe('requireVideoFile', () => {
  const MB = 1024 * 1024;
  const video = (sizeBytes: number | null): MediaSource => ({
    kind: 'file', key: 'ws/a.mp4', name: 'a.mp4', isVideo: true, mimeType: 'video/mp4', sizeBytes,
  });

  it('refuses for good a video too large for TikTok, but not for YouTube', () => {
    expect(() => requireVideoFile([video(65 * MB)], 'tiktok')).toThrow(
      expect.objectContaining({ name: 'UnrecoverableError', message: expect.stringContaining('64MB') }),
    );
    expect(requireVideoFile([video(65 * MB)], 'youtube')).toBeTruthy();
    expect(requireVideoFile([video(64 * MB)], 'tiktok')).toBeTruthy();
  });
});
