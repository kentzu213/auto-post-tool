import { claimSchedule } from './claim-schedule';

const DUE = new Date('2027-01-05T01:00:00.000Z');

/** Applies the same conditions the database would. */
function makePrisma(status: string, scheduledAt = DUE) {
  const row = { status, scheduledAt };
  return {
    row,
    schedule: {
      updateMany: async ({ where, data }: any) => {
        const isTimeMatch =
          where.scheduledAt instanceof Date
            ? where.scheduledAt.getTime() === row.scheduledAt.getTime()
            : row.scheduledAt <= where.scheduledAt.lte;
        const isMatch = where.status.in.includes(row.status) && isTimeMatch;
        if (isMatch) Object.assign(row, data);
        return { count: isMatch ? 1 : 0 };
      },
    },
  } as any;
}

describe('claimSchedule', () => {
  it.each(['scheduled', 'failed'])('claims a schedule that is %s', async (status) => {
    const prisma = makePrisma(status);
    expect(await claimSchedule(prisma, 's', DUE, false)).toBe(true);
    expect(prisma.row.status).toBe('publishing');
  });

  it.each([
    ['a second later', 1_000],
    ['a day later', 86_400_000],
    ['earlier', -3_600_000],
  ])('skips the leftover job of a post that was moved %s', async (_label, by) => {
    const prisma = makePrisma('scheduled', new Date(DUE.getTime() + by));
    expect(await claimSchedule(prisma, 's', DUE, false)).toBe(false);
    expect(prisma.row.status).toBe('scheduled');
  });

  it('checks a job queued before jobs carried their time against the clock', async () => {
    const inOneMinute = new Date(Date.now() + 60_000);
    expect(await claimSchedule(makePrisma('scheduled', new Date()), 's', undefined, false)).toBe(true);
    expect(await claimSchedule(makePrisma('scheduled', inOneMinute), 's', undefined, false)).toBe(false);
  });

  it('never publishes twice', async () => {
    expect(await claimSchedule(makePrisma('published'), 's', DUE, false)).toBe(false);
    expect(await claimSchedule(makePrisma('publishing'), 's', DUE, false)).toBe(false);
    const prisma = makePrisma('scheduled');
    const both = await Promise.all([1, 2].map(() => claimSchedule(prisma, 's', DUE, false)));
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('lets a job continue after its earlier attempt ended without recording it', async () => {
    expect(await claimSchedule(makePrisma('publishing'), 's', DUE, true)).toBe(true);
  });
});
