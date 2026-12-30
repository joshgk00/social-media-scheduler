import { describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../../__tests__/helpers/mock-db.js';
import {
  assertQueueScheduleConsistency,
  getQueues,
  parseQueueStartDate,
  QueueServiceError,
} from '../queue.service.js';

describe('parseQueueStartDate', () => {
  it('interprets date-only values as midnight in the user timezone', () => {
    const startDate = parseQueueStartDate('2026-05-21', 'America/New_York');

    expect(startDate?.toISOString()).toBe('2026-05-21T04:00:00.000Z');
  });

  it('preserves full ISO datetime instants', () => {
    const startDate = parseQueueStartDate(
      '2026-05-21T12:30:00.000Z',
      'America/New_York',
    );

    expect(startDate?.toISOString()).toBe('2026-05-21T12:30:00.000Z');
  });
});

describe('assertQueueScheduleConsistency', () => {
  it('accepts matching schedule mode and interval type pairs', () => {
    expect(() => assertQueueScheduleConsistency('specific', 'fixed')).not.toThrow();
    expect(() => assertQueueScheduleConsistency('fixed', 'fixed')).not.toThrow();
    expect(() => assertQueueScheduleConsistency('variable', 'variable')).not.toThrow();
  });

  it('rejects inconsistent effective update pairs before the database write', () => {
    expect(() => assertQueueScheduleConsistency('fixed', 'variable')).toThrow(QueueServiceError);
    expect(() => assertQueueScheduleConsistency('specific', 'variable')).toThrow(QueueServiceError);
    expect(() => assertQueueScheduleConsistency('variable', 'fixed')).toThrow(QueueServiceError);
  });
});

describe('getQueues', () => {
  const paused = { id: 'p', isPaused: true };
  const pausedWithPosts = { id: 'pp', isPaused: true };
  const active = { id: 'a', isPaused: false };
  const empty = { id: 'e', isPaused: false };

  function queueReads() {
    const db = createMockDb();
    const orderBy = vi.fn();
    const groupBy = vi.fn().mockResolvedValue([]);
    db.select.mockReturnValue({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy,
      groupBy,
    });
    return { db, orderBy, groupBy };
  }

  it.each([
    { status: 'all', rows: [] },
    { status: 'empty', rows: [] },
    { status: 'active', rows: [paused] },
    { status: 'paused', rows: [active, empty] },
  ] as const)('skips the count when no queue can match $status', async ({ status, rows }) => {
    const { db, orderBy } = queueReads();
    orderBy.mockResolvedValue(rows);

    await expect(getQueues(db, 'user', { status, network: 'all' })).resolves.toEqual([]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 'all', rows: [active], expected: [{ ...active, postCount: 2 }] },
    { status: 'active', rows: [paused, active], expected: [{ ...active, postCount: 2 }] },
    { status: 'active', rows: [empty], expected: [] },
    {
      status: 'paused',
      rows: [active, pausedWithPosts, paused],
      expected: [{ ...pausedWithPosts, postCount: 3 }, { ...paused, postCount: 0 }],
    },
    { status: 'empty', rows: [pausedWithPosts, paused], expected: [{ ...paused, postCount: 0 }] },
  ] as const)('counts posts for $status with $rows', async ({ status, rows, expected }) => {
    const { db, orderBy, groupBy } = queueReads();
    orderBy.mockResolvedValue(rows);
    groupBy.mockResolvedValue([
      { queueId: active.id, postCount: 2 },
      { queueId: pausedWithPosts.id, postCount: 3 },
    ].filter(({ queueId }) => rows.some((q) => q.id === queueId)));

    await expect(getQueues(db, 'user', { status, network: 'all' })).resolves.toEqual(expected);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('reports a failed queue read before counting posts', async () => {
    const { db, orderBy } = queueReads();
    orderBy.mockRejectedValue(new Error('queue read failed'));

    const result = getQueues(db, 'user', { status: 'all', network: 'all' });
    await expect(result).rejects.toBeInstanceOf(QueueServiceError);
    await expect(result).rejects.toMatchObject({
      statusCode: 500, message: 'Unable to load queues',
    });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('reports a failed count when a queue can match', async () => {
    const { db, orderBy, groupBy } = queueReads();
    orderBy.mockResolvedValue([empty]);
    groupBy.mockRejectedValue(new Error('count failed'));

    const result = getQueues(db, 'user', { status: 'active', network: 'all' });
    await expect(result).rejects.toBeInstanceOf(QueueServiceError);
    await expect(result).rejects.toMatchObject({
      statusCode: 500, message: 'Unable to load queue statistics',
    });
  });
});
