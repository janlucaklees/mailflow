import { describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));

const { getMailAiSchedule, nextRunAt } = await import('./mailAiSchedule.js');

const berlin = { time: '05:00', timeZone: 'Europe/Berlin' };

describe('nextRunAt', () => {
  it('is today when the time has not come yet', () => {
    expect(nextRunAt(berlin, new Date('2026-12-25T02:30:00Z')).toISOString()).toBe('2026-12-25T04:00:00.000Z');
  });

  it('is tomorrow once the time has passed, or is now', () => {
    expect(nextRunAt(berlin, new Date('2026-12-25T04:00:00Z')).toISOString()).toBe('2026-12-26T04:00:00.000Z');
    expect(nextRunAt(berlin, new Date('2026-12-25T21:00:00Z')).toISOString()).toBe('2026-12-26T04:00:00.000Z');
  });

  it('keeps the wall-clock time in summer, and over the nights the clocks change', () => {
    expect(nextRunAt(berlin, new Date('2026-07-01T12:00:00Z')).toISOString()).toBe('2026-07-02T03:00:00.000Z');
    expect(nextRunAt(berlin, new Date('2026-03-28T12:00:00Z')).toISOString()).toBe('2026-03-29T03:00:00.000Z');
    expect(nextRunAt(berlin, new Date('2026-10-24T12:00:00Z')).toISOString()).toBe('2026-10-25T04:00:00.000Z');
  });

  it('counts the day in the zone, not in UTC', () => {
    // 23:30 in Berlin on the 24th is already the 25th in Tokyo.
    const tokyo = { time: '05:00', timeZone: 'Asia/Tokyo' };
    expect(nextRunAt(tokyo, new Date('2026-12-24T22:30:00Z')).toISOString()).toBe('2026-12-25T20:00:00.000Z');
  });

  it('crosses the end of a month and a year', () => {
    expect(nextRunAt({ time: '00:10', timeZone: 'UTC' }, new Date('2026-12-31T23:00:00Z')).toISOString()).toBe('2027-01-01T00:10:00.000Z');
  });
});

it('runs at five in the morning until an admin picks another time', async () => {
  expect((await getMailAiSchedule()).time).toBe('05:00');
});
