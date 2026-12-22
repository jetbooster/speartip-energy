import '../test/setup';
import { describe, expect, test } from 'bun:test';
import {
  buildSchedule, describeGroup, MAX_GROUPS, mergeIntervals, sameSchedule, subtractIntervals, toIntervals,
} from './schedule';

const slot = (start: string, end: string) => ({ start: new Date(start), end: new Date(end) });
const times = (dispatches: ReturnType<typeof slot>[], now: Date) =>
  buildSchedule(dispatches, now).groups.map(describeGroup);

// January, so UK time is UTC.
const EVENING = new Date('2027-01-15T20:00:00Z');

describe('buildSchedule', () => {
  test('with no car slots, just the overnight charge as set in the FoxESS app', () => {
    expect(buildSchedule([], EVENING).groups).toEqual([
      { enable: 1, startHour: 0, startMinute: 0, endHour: 5, endMinute: 25, workMode: 'ForceCharge',
        minSocOnGrid: 10, fdSoc: 95, fdPwr: 3200, maxSoc: 100 },
    ]);
  });

  test('carries the overnight charge on through a slot that runs past 05:30', () => {
    expect(times([slot('2027-01-16T05:30:00Z', '2027-01-16T08:00:00Z')], EVENING)).toEqual([
      '00:00-07:59 ForceCharge',
    ]);
  });

  test('splits a slot that crosses midnight, since a period can\'t', () => {
    expect(times([slot('2027-01-15T23:00:00Z', '2027-01-16T00:30:00Z')], EVENING)).toEqual([
      '00:00-05:25 ForceCharge',
      '23:00-23:59 ForceCharge',
    ]);
  });

  test('adds a separate period for a slot apart from the overnight one', () => {
    expect(times([slot('2027-01-15T21:00:00Z', '2027-01-15T22:30:00Z')], EVENING)).toEqual([
      '00:00-05:25 ForceCharge',
      '21:00-22:29 ForceCharge',
    ]);
  });

  test('works in UK time, not UTC', () => {
    // July, so UK time is UTC+1.
    const summer = new Date('2027-07-15T20:00:00Z');
    expect(times([slot('2027-07-15T20:30:00Z', '2027-07-15T21:00:00Z')], summer)[1]).toBe('21:30-21:59 ForceCharge');
  });

  test('keeps a slot that has started but not ended', () => {
    const during = new Date('2027-01-15T21:15:00Z');
    expect(times([slot('2027-01-15T21:00:00Z', '2027-01-15T22:00:00Z')], during)[1]).toBe('21:00-21:59 ForceCharge');
  });

  test('drops a slot once it has ended, so it doesn\'t come round again tomorrow', () => {
    const after = new Date('2027-01-15T22:00:00Z');
    expect(times([slot('2027-01-15T21:00:00Z', '2027-01-15T22:00:00Z')], after)).toEqual([
      '00:00-05:25 ForceCharge',
    ]);
  });

  test('leaves out a slot more than a day away, which would otherwise fire today', () => {
    const morning = new Date('2027-01-15T05:50:00Z');
    expect(times([slot('2027-01-16T06:00:00Z', '2027-01-16T07:00:00Z')], morning)).toEqual([
      '00:00-05:25 ForceCharge',
    ]);
  });

  test('drops the shortest periods when there are more than the inverter takes', () => {
    // Hour-long gaps between one-hour slots all through tomorrow, plus a two-hour slot tonight.
    const slots = Array.from({ length: 9 }, (_, i) =>
      slot(`2027-01-16T${String(6 + i * 2).padStart(2, '0')}:00:00Z`,
        `2027-01-16T${String(7 + i * 2).padStart(2, '0')}:00:00Z`));
    slots.push(slot('2027-01-15T21:00:00Z', '2027-01-15T23:00:00Z'));
    const { groups, dropped } = buildSchedule(slots, EVENING);
    expect(groups).toHaveLength(MAX_GROUPS);
    expect(groups.map(describeGroup)).toContain('00:00-05:25 ForceCharge');
    expect(groups.map(describeGroup)).toContain('21:00-22:59 ForceCharge');
    expect(dropped.every(i => i.end - i.start === 60)).toBe(true);
  });
});

describe('toIntervals', () => {
  test('rounds a part-minute end up', () => {
    expect(toIntervals(slot('2027-01-15T21:00:00Z', '2027-01-15T21:30:20Z'))).toEqual([{ start: 1260, end: 1291 }]);
  });

  test('a slot ending at midnight stays one period', () => {
    expect(toIntervals(slot('2027-01-15T23:00:00Z', '2027-01-16T00:00:00Z'))).toEqual([{ start: 1380, end: 1440 }]);
  });

  test('ignores an empty slot', () => {
    expect(toIntervals(slot('2027-01-15T23:00:00Z', '2027-01-15T23:00:00Z'))).toEqual([]);
  });
});

describe('mergeIntervals', () => {
  test('joins overlapping and touching intervals', () => {
    const intervals = [
      { start: 60, end: 120 }, { start: 0, end: 60 }, { start: 100, end: 150 }, { start: 200, end: 210 },
    ];
    expect(mergeIntervals(intervals)).toEqual([{ start: 0, end: 150 }, { start: 200, end: 210 }]);
  });
});

describe('sameSchedule', () => {
  test('ignores the disabled periods FoxCloud pads its reply with', () => {
    const { groups } = buildSchedule([], EVENING);
    const padded = [...groups, { ...groups[0], enable: 0, startHour: 7 }];
    expect(sameSchedule(padded, groups)).toBe(true);
  });

  test('notices a changed setting', () => {
    const { groups } = buildSchedule([], EVENING);
    expect(sameSchedule([{ ...groups[0], fdPwr: 6000 }], groups)).toBe(false);
  });

  test('ignores order, since FoxCloud sorts periods by start time', () => {
    const { groups } = buildSchedule([slot('2027-01-15T21:00:00Z', '2027-01-15T22:00:00Z')], EVENING);
    expect(groups).toHaveLength(2);
    expect(sameSchedule([...groups].reverse(), groups)).toBe(true);
  });

  test('notices the all-day SelfUse period the FoxESS app had', () => {
    const { groups } = buildSchedule([], EVENING);
    const selfUse = { ...groups[0], startHour: 0, startMinute: 0, endHour: 23, endMinute: 59, workMode: 'SelfUse' };
    expect(sameSchedule([...groups, selfUse], groups)).toBe(false);
  });
});

describe('holding the battery while the car charges', () => {
  test('holds the current and next half hour at the given level, in SelfUse', () => {
    const { groups, holding } = buildSchedule([], new Date('2027-01-15T08:10:00Z'), 87.4);
    expect(holding).toBe(true);
    expect(groups.map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '08:00-08:59 hold at 87%']);
    expect(groups[1]).toMatchObject({ workMode: 'SelfUse', minSocOnGrid: 87 });
  });

  test('stops at midnight and leaves the overnight charge alone', () => {
    expect(times([], new Date('2027-01-15T23:40:00Z'))).toEqual(['00:00-05:25 ForceCharge']);
    expect(buildSchedule([], new Date('2027-01-15T23:40:00Z'), 60).groups.map(describeGroup))
      .toEqual(['00:00-05:25 ForceCharge', '23:30-23:59 hold at 60%']);
  });

  test('isn\'t needed while force charging', () => {
    expect(buildSchedule([], new Date('2027-01-15T03:00:00Z'), 60).holding).toBe(false);
  });

  test('never holds below the inverter\'s 10% minimum', () => {
    const { groups } = buildSchedule([], new Date('2027-01-15T08:10:00Z'), 4);
    expect(groups[1].minSocOnGrid).toBe(10);
  });
});

describe('subtractIntervals', () => {
  test('cuts out the middle, the ends, or everything', () => {
    expect(subtractIntervals([{ start: 0, end: 100 }], [{ start: 40, end: 60 }]))
      .toEqual([{ start: 0, end: 40 }, { start: 60, end: 100 }]);
    expect(subtractIntervals([{ start: 0, end: 100 }], [{ start: 0, end: 30 }, { start: 90, end: 200 }]))
      .toEqual([{ start: 30, end: 90 }]);
    expect(subtractIntervals([{ start: 10, end: 20 }], [{ start: 0, end: 30 }])).toEqual([]);
  });
});
