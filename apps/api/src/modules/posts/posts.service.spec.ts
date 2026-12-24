import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import { TenantScopeService } from '../auth/authorization/tenant-scope.service';
import { PostsService } from './posts.service';

const HOUR = 3_600_000;
const WS = 'ws-1';

/** In-memory posts/schedules/media with a transaction that rolls back when the callback throws. */
function makePrisma() {
  const db = { posts: [] as any[], schedules: [] as any[], media: [] as any[] };
  let seq = 0;
  const inList = (v: any, cond: any) => (cond && cond.in ? cond.in.includes(v) : v === cond);
  const prisma: any = {
    db,
    post: {
      findFirst: async ({ where }: any) => {
        const p = db.posts.find((x) => x.id === where.id && x.workspaceId === where.workspaceId);
        return p
          ? {
              ...p,
              schedules: db.schedules.filter((s) => s.postId === p.id),
              mediaAssets: db.media.filter((m) => m.postId === p.id),
            }
          : null;
      },
      findUnique: async ({ where }: any) => db.posts.find((x) => x.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = { id: `post-${++seq}`, ...data };
        db.posts.push(row);
        return row;
      },
      update: async ({ where, data }: any) =>
        Object.assign(db.posts.find((x) => x.id === where.id), data),
    },
    schedule: {
      findMany: async ({ where }: any) => db.schedules.filter((s) => s.postId === where.postId),
      create: async ({ data }: any) => {
        const row = { id: `sch-${++seq}`, ...data };
        db.schedules.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const hit = db.schedules.filter((s) => s.postId === where.postId && inList(s.status, where.status));
        hit.forEach((s) => Object.assign(s, data));
        return { count: hit.length };
      },
    },
    mediaAsset: {
      deleteMany: async ({ where }: any) => {
        db.media = db.media.filter((m) => m.postId !== where.postId);
      },
      createMany: async ({ data }: any) => {
        db.media.push(...data);
      },
    },
    socialAccount: {
      findMany: async ({ where }: any) => where.id.in.map((id: string) => ({ id, platform: id.split('-')[0] })),
    },
    $transaction: async (fn: any) => {
      const copy = JSON.stringify(db);
      try {
        return await fn(prisma);
      } catch (err) {
        const old = JSON.parse(copy, (k, v) => (k === 'scheduledAt' && v ? new Date(v) : v));
        Object.assign(db, old);
        throw err;
      }
    },
  };
  return prisma;
}

describe('PostsService', () => {
  let prisma: any;
  let scheduler: { addDelayedPublishJob: jest.Mock; movePublishJob: jest.Mock };
  let storage: { headObject: jest.Mock };
  let service: PostsService;
  const oldTime = new Date(Date.now() + 5 * HOUR);
  const newTime = new Date(Date.now() + 48 * HOUR);

  beforeEach(() => {
    prisma = makePrisma();
    scheduler = {
      addDelayedPublishJob: jest.fn().mockResolvedValue(undefined),
      movePublishJob: jest.fn().mockResolvedValue(undefined),
    };
    storage = { headObject: jest.fn() };
    const scope = new TenantScopeService({ record: jest.fn() } as any);
    service = new PostsService(prisma, scheduler as any, scope, storage as any);
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
  });

  const seed = (status: string, scheduleStatuses: string[]) => {
    prisma.db.posts.push({ id: 'p', workspaceId: WS, content: 'x', status, scheduledAt: oldTime });
    scheduleStatuses.forEach((s, i) =>
      prisma.db.schedules.push({ id: `s${i}`, postId: 'p', status: s, scheduledAt: oldTime, errorLog: 'old' }),
    );
  };
  const move = (to: Date = newTime) => service.update(WS, 'p', { scheduledAt: to.toISOString() } as any);

  describe('moving a post to another time', () => {
    it('moves every channel and its publish job, not only the date on the calendar', async () => {
      seed('scheduled', ['scheduled', 'scheduled']);
      await move();
      expect(prisma.db.posts[0].scheduledAt).toEqual(newTime);
      expect(prisma.db.schedules.map((s: any) => s.scheduledAt)).toEqual([newTime, newTime]);
      expect(scheduler.movePublishJob.mock.calls).toEqual([
        ['s0', oldTime, newTime],
        ['s1', oldTime, newTime],
      ]);
    });

    it('schedules a failed post again', async () => {
      seed('failed', ['failed']);
      await move();
      expect(prisma.db.posts[0].status).toBe('scheduled');
      expect(prisma.db.schedules[0]).toMatchObject({ status: 'scheduled', errorLog: null });
      expect(scheduler.movePublishJob).toHaveBeenCalledTimes(1);
    });

    it.each([['publishing'], ['published']])(
      'refuses and changes nothing when one channel is already %s',
      async (busy) => {
        seed('scheduled', ['scheduled', busy]);
        await expect(move()).rejects.toBeInstanceOf(ConflictException);
        expect(prisma.db.posts[0].scheduledAt).toEqual(oldTime);
        expect(prisma.db.schedules.map((s: any) => s.scheduledAt)).toEqual([oldTime, oldTime]);
        expect(scheduler.movePublishJob).not.toHaveBeenCalled();
      },
    );

    it('refuses a time in the past', async () => {
      seed('scheduled', ['scheduled']);
      await expect(move(new Date(Date.now() - 1000))).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.db.posts[0].scheduledAt).toEqual(oldTime);
    });

    it('keeps the move when the queue is unreachable, because the sweeper reads the database', async () => {
      seed('scheduled', ['scheduled']);
      scheduler.movePublishJob.mockRejectedValue(new Error('redis down'));
      await expect(move()).resolves.toBeTruthy();
      expect(prisma.db.schedules[0].scheduledAt).toEqual(newTime);
    });

    it('only changes the date of a draft', async () => {
      seed('draft', []);
      await move();
      expect(prisma.db.posts[0]).toMatchObject({ status: 'draft', scheduledAt: newTime });
      expect(scheduler.movePublishJob).not.toHaveBeenCalled();
    });

    it('leaves the queue alone when the time does not change or is not sent', async () => {
      seed('scheduled', ['scheduled']);
      await move(oldTime);
      await service.update(WS, 'p', { title: 'New' } as any);
      await service.update(WS, 'p', { scheduledAt: null } as any);
      expect(prisma.db.posts[0]).toMatchObject({ title: 'New', scheduledAt: oldTime });
      expect(scheduler.movePublishJob).not.toHaveBeenCalled();
    });

    it('moves a channel that an earlier version left at the old time', async () => {
      seed('scheduled', ['scheduled']);
      prisma.db.posts[0].scheduledAt = newTime;
      await move();
      expect(prisma.db.schedules[0].scheduledAt).toEqual(newTime);
      expect(scheduler.movePublishJob).toHaveBeenCalledWith('s0', oldTime, newTime);
    });

    it('does not move a post of another workspace', async () => {
      seed('scheduled', ['scheduled']);
      await expect(
        service.update('ws-2', 'p', { scheduledAt: newTime.toISOString() } as any),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.db.schedules[0].scheduledAt).toEqual(oldTime);
    });
  });

  describe('creating a post', () => {
    it('keeps a draft with a planned date a draft', async () => {
      const post = await service.create(WS, { content: 'x', scheduledAt: newTime.toISOString() } as any);
      expect(post.status).toBe('draft');
    });

    it('is scheduled when it has a channel and a time', async () => {
      const post = await service.create(WS, {
        content: 'x',
        scheduledAt: newTime.toISOString(),
        socialAccountIds: ['facebook-1'],
      } as any);
      expect(post.status).toBe('scheduled');
      expect(scheduler.addDelayedPublishJob).toHaveBeenCalledTimes(1);
    });
  });

  describe('attached files', () => {
    const create = (mediaKeys: string[]) =>
      service.create(WS, { content: 'x', mediaKeys } as any);

    it('stores the durable key, type and size of an uploaded file', async () => {
      storage.headObject.mockResolvedValue({ contentType: 'video/mp4', size: 42 });
      const post = await create([`${WS}/abc-clip.mp4`]);
      expect(post.mediaAssets).toEqual([
        expect.objectContaining({
          key: `${WS}/abc-clip.mp4`,
          type: 'video',
          mimeType: 'video/mp4',
          sizeBytes: 42,
        }),
      ]);
      expect(JSON.stringify(post.mediaAssets)).not.toContain('http');
    });

    it.each([
      ['another workspace', 'ws-2/abc.png'],
      ['path traversal', `${WS}/../ws-2/abc.png`],
      ['a local path', '/uploads/../../proc/self/environ'],
    ])('refuses a key of %s without asking storage', async (_label, key) => {
      await expect(create([key])).rejects.toBeInstanceOf(BadRequestException);
      expect(storage.headObject).not.toHaveBeenCalled();
      expect(prisma.db.posts).toHaveLength(0);
    });

    it('leaves out a type the browser could not name', async () => {
      storage.headObject.mockResolvedValue({ contentType: 'application/octet-stream', size: 42 });
      const post = await create([`${WS}/abc-clip.mov`]);
      expect(post.mediaAssets[0]).toMatchObject({ type: 'video', mimeType: null });
    });

    const MB = 1024 * 1024;
    it.each([
      ['YouTube without a file', ['youtube-1'], null, 0, false],
      ['YouTube with an image', ['facebook-1', 'youtube-1'], 'image/png', 1, false],
      ['TikTok with a 65 MB video', ['tiktok-1'], 'video/mp4', 65 * MB, false],
      ['TikTok with a 64 MB video', ['tiktok-1'], 'video/mp4', 64 * MB, true],
      ['YouTube with a 100 MB video', ['youtube-1'], 'video/mp4', 100 * MB, true],
      ['Facebook without a file', ['facebook-1'], null, 0, true],
    ])('checks the file against the channels: %s', async (_label, socialAccountIds, contentType, size, isAccepted) => {
      storage.headObject.mockResolvedValue({ contentType, size });
      const mediaKeys = contentType ? [`${WS}/a`] : [];
      const result = service.create(WS, { content: 'x', mediaKeys, socialAccountIds } as any);
      if (isAccepted) await expect(result).resolves.toBeTruthy();
      else await expect(result).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.db.posts).toHaveLength(isAccepted ? 1 : 0);
    });

    it('refuses a file that is not in storage', async () => {
      storage.headObject.mockResolvedValue(null);
      await expect(create([`${WS}/gone.png`])).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.db.posts).toHaveLength(0);
    });
  });
});
