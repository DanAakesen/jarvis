import { describe, expect, it } from 'vitest';
import { quietHoursEnd } from './time.js';

describe('quietHoursEnd', () => {
  const end = (iso: string) => quietHoursEnd(new Date(iso)).toISOString();

  it('returns the same instant outside quiet hours', () => {
    expect(end('2026-11-17T10:00:00Z')).toBe('2026-11-17T10:00:00.000Z');
    expect(end('2026-11-17T06:00:00Z')).toBe('2026-11-17T06:00:00.000Z');
  });

  it('waits until 07:00 local the same morning when it is already past midnight', () => {
    expect(end('2026-11-17T23:30:00Z')).toBe('2026-11-18T06:00:00.000Z');
  });

  it('waits until 07:00 local the next morning when it is evening', () => {
    expect(end('2026-11-17T21:30:00Z')).toBe('2026-11-18T06:00:00.000Z');
    expect(end('2026-07-01T20:30:00Z')).toBe('2026-07-02T05:00:00.000Z');
  });

  it('follows the clock change, so 07:00 stays 07:00 local', () => {
    expect(end('2026-03-28T23:30:00Z')).toBe('2026-03-29T05:00:00.000Z');
  });
});
