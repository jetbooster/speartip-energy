import type { SchedulerGroup } from '../foxcloud/types';
import type { Dispatch } from '../octopus';
import { isCheapMinute } from '../tariff';

// Builds the inverter's Mode Scheduler: force charge the home battery overnight and in every slot Octopus has
// planned for the car. Time outside the periods runs in the inverter's own work mode, which is SelfUse.
//
// While the car charges outside a slot (finishing off after the plan ends, or straight after plugging in), a
// hold period keeps the battery from emptying itself into the car: SelfUse that won't discharge below the
// battery's level when the hold began.
//
// Scheduler periods repeat every day and can't cross midnight. They mustn't overlap either: FoxCloud stores them
// sorted by start time, so there's no saying which of two overlapping periods the inverter would follow.

const DAY_MINUTES = 24 * 60;
const DAY_MS = DAY_MINUTES * 60 * 1000;

// The inverter takes 8 periods.
export const MAX_GROUPS = 8;

// Minutes after midnight UK time, start inclusive, end exclusive.
export interface Interval {
  start: number;
  end: number;
}

// The fixed overnight charge, as it was set in the FoxESS app before this job took it over: 00:00-05:25.
export const OVERNIGHT: Interval = { start: 0, end: 5 * 60 + 26 };

// Power and SoC settings copied from the periods set in the FoxESS app.
const FORCE_CHARGE = { workMode: 'ForceCharge', minSocOnGrid: 10, fdSoc: 95, fdPwr: 3200, maxSoc: 100 };
const SELF_USE = { workMode: 'SelfUse', minSocOnGrid: 10, fdSoc: 100, fdPwr: 6000, maxSoc: 100 };

const londonClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const londonMinute = (date: Date) => {
  const [hours, minutes] = londonClock.format(date).split(':').map(Number);
  return hours * 60 + minutes;
};

// A dispatch as times of day, split in two if it runs past midnight.
export const toIntervals = ({ start, end }: Dispatch): Interval[] => {
  const durationMs = end.getTime() - start.getTime();
  if (durationMs <= 0) {
    return [];
  }
  if (durationMs >= DAY_MS) {
    return [{ start: 0, end: DAY_MINUTES }];
  }
  const from = londonMinute(start);
  // Round a part-minute end up, so the whole slot is covered.
  const to = londonMinute(new Date(Math.ceil(end.getTime() / 60000) * 60000));
  if (from < to) {
    return [{ start: from, end: to }];
  }
  return to === 0
    ? [{ start: from, end: DAY_MINUTES }]
    : [{ start: from, end: DAY_MINUTES }, { start: 0, end: to }];
};

export const mergeIntervals = (intervals: Interval[]): Interval[] => {
  const merged: Interval[] = [];
  for (const next of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && next.start <= last.end) {
      last.end = Math.max(last.end, next.end);
    }
    else {
      merged.push({ ...next });
    }
  }
  return merged;
};

// Fills gaps that are all on the fixed cheap rate, where charging costs the same whatever Octopus plans: a slot from
// 05:30 joins the overnight period that ends at 05:25, instead of the car having the battery for five minutes.
export const fillCheapGaps = (intervals: Interval[]): Interval[] => {
  const filled: Interval[] = [];
  for (const next of intervals) {
    const last = filled.at(-1);
    const gap = last ? Array.from({ length: next.start - last.end }, (_, i) => last.end + i) : [];
    if (last && gap.every(isCheapMinute)) {
      last.end = next.end;
    }
    else {
      filled.push({ ...next });
    }
  }
  return filled;
};

const toGroup = ({ start, end }: Interval, settings: typeof FORCE_CHARGE = FORCE_CHARGE): SchedulerGroup => ({
  enable: 1,
  startHour: Math.floor(start / 60),
  startMinute: start % 60,
  endHour: Math.floor((end - 1) / 60),
  endMinute: (end - 1) % 60,
  ...settings,
});

// What's left of `intervals` once `minus` is taken out of them.
export const subtractIntervals = (intervals: Interval[], minus: Interval[]): Interval[] =>
  minus.reduce((left, cut) => left.flatMap(({ start, end }) => [
    ...(start < cut.start ? [{ start, end: Math.min(end, cut.start) }] : []),
    ...(end > cut.end ? [{ start: Math.max(start, cut.end), end }] : []),
  ]), intervals);

// A hold runs from the start of the current half hour to the end of the next, so it's still in force when the
// next check comes round 5 minutes later. If the car stops, that check takes it out.
const HOLD_MINUTES = 60;

const holdIntervals = (charging: Interval[], now: Date) => {
  const start = Math.floor(londonMinute(now) / 30) * 30;
  const end = start + HOLD_MINUTES;
  const block = end <= DAY_MINUTES
    ? [{ start, end }]
    : [{ start, end: DAY_MINUTES }, { start: 0, end: end - DAY_MINUTES }];
  // Where the battery is force charging anyway, it doesn't need holding.
  return subtractIntervals(block, charging);
};

export interface Schedule {
  groups: SchedulerGroup[];
  // Charging periods left out because the inverter had no room for them.
  dropped: Interval[];
  // Whether there's a hold period in it. None is needed while the battery is force charging.
  holding: boolean;
}

// `holdAtSoc`: while the car is charging outside a slot, the battery level to hold at. Null otherwise.
export const buildSchedule = (dispatches: Dispatch[], now: Date, holdAtSoc: number | null = null): Schedule => {
  // A period comes round every day, so only slots within the next 24 hours can go in: one further off would
  // also fire before its date. Slots that have ended come out, or they'd fire again tomorrow at the full rate.
  const upcoming = dispatches.filter(d =>
    d.end.getTime() > now.getTime() && d.start.getTime() < now.getTime() + DAY_MS);
  const charging = fillCheapGaps(mergeIntervals([OVERNIGHT, ...upcoming.flatMap(toIntervals)]));
  const holds = holdAtSoc === null ? [] : holdIntervals(charging, now);

  // Too many separate slots to fit: drop the shortest, which cost the least to miss.
  const dropped: Interval[] = [];
  while (charging.length > MAX_GROUPS - holds.length) {
    const shortest = charging.reduce((a, b) => (b.end - b.start < a.end - a.start ? b : a));
    dropped.push(...charging.splice(charging.indexOf(shortest), 1));
  }

  const hold = { ...SELF_USE, minSocOnGrid: Math.min(100, Math.max(10, Math.round(holdAtSoc ?? 0))) };
  return {
    groups: [...charging.map(i => toGroup(i)), ...holds.map(i => toGroup(i, hold))],
    dropped,
    holding: holds.length > 0,
  };
};

const pad = (n: number) => String(n).padStart(2, '0');

// "00:00-05:25 ForceCharge" or "08:00-08:59 hold at 95%" for logs.
export const describeGroup = (g: SchedulerGroup) =>
  `${pad(g.startHour)}:${pad(g.startMinute)}-${pad(g.endHour)}:${pad(g.endMinute)} `
  + (g.workMode === 'SelfUse' ? `hold at ${g.minSocOnGrid}%` : g.workMode);

const KEYS: (keyof SchedulerGroup)[] = [
  'startHour', 'startMinute', 'endHour', 'endMinute', 'workMode', 'minSocOnGrid', 'fdSoc', 'fdPwr', 'maxSoc',
];

// Whether two schedules do the same thing. Disabled periods don't count (FoxCloud always returns 8), and nor does
// order, since FoxCloud re-sorts what it's given.
export const sameSchedule = (a: SchedulerGroup[], b: SchedulerGroup[]) => {
  const key = (groups: SchedulerGroup[]) =>
    JSON.stringify(groups.filter(g => g.enable === 1).map(g => JSON.stringify(KEYS.map(k => g[k]))).sort());
  return key(a) === key(b);
};
