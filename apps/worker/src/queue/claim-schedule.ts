import type { PrismaClient } from '@prisma/client';

/** How early a job may run compared with the database clock before it counts as a leftover. */
const CLOCK_TOLERANCE_MS = 30_000;

/**
 * Takes a schedule for publishing, or returns false when this job must do nothing: the post was
 * moved to another time, another job already has it, or it is already published.
 *
 * One UPDATE decides, so moving a post and publishing it cannot both succeed: whichever reaches the
 * row first wins, and the API refuses to move a schedule that is `publishing`.
 *
 * `plannedFor` is the time this job was queued for. Comparing it with the schedule, rather than
 * with the clock, recognises a leftover job however small the move was. Jobs queued before this
 * field existed have none, so those are compared with the clock.
 *
 * `isOwnRetry` is for a job BullMQ hands out again after its earlier attempt failed or its worker
 * died. That attempt may have been unable to record its failure, leaving the row `publishing`.
 */
export async function claimSchedule(
  prisma: PrismaClient,
  scheduleId: string,
  plannedFor: Date | undefined,
  isOwnRetry: boolean,
): Promise<boolean> {
  const { count } = await prisma.schedule.updateMany({
    where: {
      id: scheduleId,
      status: { in: ['scheduled', 'failed', ...(isOwnRetry ? ['publishing' as const] : [])] },
      scheduledAt: plannedFor ?? { lte: new Date(Date.now() + CLOCK_TOLERANCE_MS) },
    },
    data: { status: 'publishing' },
  });
  return count === 1;
}
