process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.NODE_ENV = 'production'; // 'test' replaces the platform call with a mock

import * as crypto from 'crypto';

import axios from 'axios';

let processJob: (job: any) => Promise<void>;
let mockDb: any;

jest.mock('axios');
jest.mock('ioredis', () => jest.fn());
jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  Worker: jest.fn((_queue, processor) => {
    processJob = processor;
    return { on: jest.fn() };
  }),
}));
jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => new Proxy({}, { get: (_target, model) => mockDb[model] })),
}));
jest.mock('./resolve-workspace', () => ({ resolveOwningWorkspace: async () => ({ ok: true }) }));

import { startPublishWorker } from './publish.worker';

const DUE = new Date('2027-01-05T01:00:00.000Z');
const post = axios.post as jest.Mock;

function encrypt(text: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32), iv);
  const body = cipher.update(text, 'utf8', 'hex') + cipher.final('hex');
  return `${iv.toString('hex')}:${body}:${cipher.getAuthTag().toString('hex')}`;
}

/** One schedule in a database whose writes can be made to fail. */
function makeDb(platform: string, mediaAssets: unknown[] = []) {
  const row: any = { id: 's', platform, status: 'scheduled', scheduledAt: DUE, errorLog: null };
  const account = { id: 'a', workspaceId: 'ws', platformAccountId: 'page', displayName: 'A', accessToken: encrypt('real') };
  const db: any = {
    row,
    isDown: false,
    schedule: {
      findUnique: async () => ({ ...row, post: { id: 'p', workspaceId: 'ws', content: 'c', mediaAssets }, socialAccount: account }),
      findMany: async () => [row],
      updateMany: async ({ where, data }: any) => {
        const isMatch = where.status.in.includes(row.status) && +where.scheduledAt === +row.scheduledAt;
        if (isMatch) Object.assign(row, data);
        return { count: isMatch ? 1 : 0 };
      },
      update: async ({ data }: any) => {
        if (db.isDown && data.status === 'published') throw new Error('database is down');
        Object.assign(row, data);
      },
    },
    socialAccount: { findUnique: async () => account },
    post: { update: async () => undefined },
    analytics: { upsert: async () => undefined },
    workspace: { findUnique: async () => null },
  };
  return db;
}

function makeJob() {
  const job: any = { id: 'j', data: { scheduleId: 's', scheduledAt: DUE.toISOString() }, attemptsMade: 0, stalledCounter: 0 };
  job.updateData = async (data: any) => void (job.data = data);
  return job;
}

describe('trying a publish job again', () => {
  beforeAll(() => {
    ['log', 'warn', 'error'].forEach((level) => jest.spyOn(console, level as 'log').mockImplementation(() => undefined));
    startPublishWorker();
  });
  beforeEach(() => post.mockReset().mockResolvedValue({ data: { id: 'fb-1' }, headers: {} }));

  it('records a post the platform already accepted instead of publishing it twice', async () => {
    mockDb = makeDb('facebook');
    const job = makeJob();
    mockDb.isDown = true;
    await expect(processJob(job)).rejects.toThrow('database is down');
    // Not 'failed': the API lets people move a failed post, which would publish it again.
    expect(mockDb.row.status).toBe('publishing');

    mockDb.isDown = false;
    mockDb.socialAccount.findUnique = async () => null; // the account may be gone by now
    await processJob({ ...job, attemptsMade: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(mockDb.row).toMatchObject({ status: 'published', publishedPostId: 'fb-1' });
  });

  it('publishes on the next attempt when the first could not even record its failure', async () => {
    mockDb = makeDb('facebook');
    mockDb.row.status = 'publishing';
    await processJob({ ...makeJob(), attemptsMade: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(mockDb.row.status).toBe('published');
  });

  it('gives up at once, without calling the platform, when the attachment does not fit', async () => {
    mockDb = makeDb('youtube', [{ url: 'https://cdn.example.com/a.png', key: '', type: 'image' }]);
    await expect(processJob(makeJob())).rejects.toMatchObject({ name: 'UnrecoverableError' });
    expect(post).not.toHaveBeenCalled();
    expect(mockDb.row).toMatchObject({ status: 'failed', errorLog: expect.stringContaining('YouTube') });
  });
});
