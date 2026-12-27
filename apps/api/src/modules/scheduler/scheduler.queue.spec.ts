import { SchedulerService } from './scheduler.service';

const HOUR = 3_600_000;

describe('SchedulerService publish jobs', () => {
  let jobs: Map<string, { data: any; opts: any }>;
  let queue: { add: jest.Mock; remove: jest.Mock };
  let service: SchedulerService;

  beforeEach(() => {
    jobs = new Map();
    // Like BullMQ: adding an id that already exists, in any state, does nothing.
    queue = {
      add: jest.fn(async (_name, data, opts) => {
        if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, { data, opts });
      }),
      remove: jest.fn(async (id) => (jobs.delete(id) ? 1 : 0)),
    };
    service = new SchedulerService(queue as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  });

  const at = (ms: number) => new Date(Date.now() + ms);

  it('replaces the job when a post moves', async () => {
    const from = at(HOUR);
    const to = at(30 * HOUR);
    await service.addDelayedPublishJob('s1', from);
    await service.movePublishJob('s1', from, to);
    const [job] = [...jobs.values()];
    expect(jobs.size).toBe(1);
    expect(job.data).toEqual({ scheduleId: 's1', scheduledAt: to.toISOString() });
    expect(Math.abs(job.opts.delay - 30 * HOUR)).toBeLessThan(2000);
  });

  it('still queues the new time when the old job cannot be removed', async () => {
    const from = at(HOUR);
    await service.addDelayedPublishJob('s1', from);
    queue.remove.mockRejectedValue(new Error('locked'));
    await service.movePublishJob('s1', from, at(2 * HOUR));
    expect(jobs.size).toBe(2);
  });

  it('does not queue the same time twice', async () => {
    const when = at(HOUR);
    await service.addDelayedPublishJob('s1', when);
    await service.addDelayedPublishJob('s1', new Date(when));
    expect(jobs.size).toBe(1);
  });
});
