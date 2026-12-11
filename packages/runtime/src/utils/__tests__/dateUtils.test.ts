// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { formatMessageTime, formatTurnFinishedAt } from '../dateUtils';

describe('formatMessageTime', () => {
  it('shows a message from today to the minute, without seconds', () => {
    const now = new Date();
    now.setSeconds(42);
    // Hours and minutes only: one separator, where the seconds form had two.
    expect(formatMessageTime(now).split(':')).toHaveLength(2);
  });

  it('returns nothing for a missing timestamp', () => {
    expect(formatMessageTime(null)).toBe('');
  });
});

describe('formatTurnFinishedAt', () => {
  it('shows only the time for turns that ended earlier today', () => {
    const turnEndedAt = new Date(2026, 4, 6, 10, 33, 0);
    const reference = new Date(2026, 4, 6, 16, 0, 0);

    expect(formatTurnFinishedAt(turnEndedAt, reference)).toBe('at 10:33 am');
  });

  it('still shows the time for a turn that just ended', () => {
    const turnEndedAt = new Date(2026, 4, 6, 10, 33, 0);
    const reference = new Date(2026, 4, 6, 10, 38, 0);

    expect(formatTurnFinishedAt(turnEndedAt, reference)).toBe('at 10:33 am');
  });

  it('returns nothing when the timestamp cannot be parsed', () => {
    expect(formatTurnFinishedAt(null, new Date(2026, 4, 6, 16, 0, 0))).toBe('');
    expect(formatTurnFinishedAt('not a date', new Date(2026, 4, 6, 16, 0, 0))).toBe('');
  });

  it('shows the full date for turns that ended on a prior day', () => {
    const turnEndedAt = new Date(2026, 4, 5, 10, 33, 0);
    const reference = new Date(2026, 4, 6, 16, 0, 0);

    expect(formatTurnFinishedAt(turnEndedAt, reference)).toBe('at 10:33 am, Tue May 5th, 2026');
  });

  it('formats ordinal suffixes correctly for teen dates', () => {
    const turnEndedAt = new Date(2026, 4, 13, 10, 33, 0);
    const reference = new Date(2026, 4, 14, 16, 0, 0);

    expect(formatTurnFinishedAt(turnEndedAt, reference)).toBe('at 10:33 am, Wed May 13th, 2026');
  });
});
