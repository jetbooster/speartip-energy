import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { getChargerState } from '../easee';
import { getSchedule, getValues, setSchedule } from '../foxcloud';
import type { SchedulerGroup } from '../foxcloud/types';
import { type Dispatch, getPlannedDispatches, isConfigured } from '../octopus';
import { buildSchedule, describeGroup, sameSchedule } from './schedule';

// Keeps the home battery charging whenever the car's cheap-rate slots are, not just overnight. Otherwise a slot
// that runs past 05:30 puts the battery back on self-use, and the car drains it at the cheap rate. And while the
// car charges outside any slot, holds the battery where it is, so it doesn't drain into the car either.

// Charger power above this, in kW, means the car is charging.
export const CAR_CHARGING_KW = 1;

// Octopus re-plans whenever it likes, often minutes before a slot starts.
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
// FoxCloud limits calls per day, so it's only read when the schedule should change, or this often to put back
// anything changed in the FoxESS app.
export const VERIFY_INTERVAL_MS = 60 * 60 * 1000;

// `dispatches`: the last plan Octopus gave, for when it can't be reached.
// `written`: the schedule last confirmed on the inverter, and when.
// `holdAtSoc`: the battery level being held at while the car charges outside a slot. Kept for the whole hold,
// so the inverter isn't rewritten every check as the level wobbles.
interface BatteryState {
  dispatches: { start: string; end: string }[];
  written: SchedulerGroup[] | null;
  verifiedAt: number;
  holdAtSoc?: number | null;
}

// Lives outside the repo and survives reboots. Override with BATTERY_STATE_FILE.
const STATE_FILE = process.env.BATTERY_STATE_FILE
  ?? path.join(homedir(), '.config', 'speartip-energy', 'battery-state.json');

const readState = (): BatteryState => {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as BatteryState;
  }
  catch {
    return { dispatches: [], written: null, verifiedAt: 0 };
  }
};

const writeState = (state: BatteryState) => {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  // Write then rename so a crash mid-write can't leave a truncated file behind.
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
};

const fetchDispatches = async (saved: BatteryState): Promise<Dispatch[]> => {
  try {
    return await getPlannedDispatches();
  }
  catch (err) {
    console.error('Battery: failed to fetch the Octopus plan, using the last one', err);
    return saved.dispatches.map(d => ({ start: new Date(d.start), end: new Date(d.end) }));
  }
};

const isCarCharging = async (saved: BatteryState) => {
  try {
    return ((await getChargerState()).totalPower ?? 0) > CAR_CHARGING_KW;
  }
  catch (err) {
    // Without a reading, carry on as before: a hold stays, so the battery can't start draining into the car.
    console.error('Battery: failed to read the charger', err);
    return (saved.holdAtSoc ?? null) !== null;
  }
};

// The battery level to hold at while the car charges outside a slot, or null for no hold.
const holdLevel = async (saved: BatteryState, dispatches: Dispatch[], now: Date): Promise<number | null> => {
  if (!await isCarCharging(saved)) {
    return null;
  }
  if (saved.holdAtSoc != null) {
    return saved.holdAtSoc;
  }
  // Only worth reading the battery if the car is charging outside a force charge period.
  if (!buildSchedule(dispatches, now, 10).holding) {
    return null;
  }
  try {
    return (await getValues()).SoC.value;
  }
  catch (err) {
    console.error('Battery: failed to read the battery level, so not holding it', err);
    return null;
  }
};

export const runBatteryCheck = async (now = new Date()) => {
  const saved = readState();
  const dispatches = (await fetchDispatches(saved)).filter(d => d.end > now);
  const holdAtSoc = await holdLevel(saved, dispatches, now);
  const { groups, dropped, holding } = buildSchedule(dispatches, now, holdAtSoc);
  if (dropped.length) {
    console.warn(`Battery: no room on the inverter for ${dropped.length} charging period(s)`);
  }

  let { written, verifiedAt } = saved;
  const due = !written || !sameSchedule(groups, written) || now.getTime() - verifiedAt >= VERIFY_INTERVAL_MS;
  if (due) {
    // A failure here throws before the state is saved, so the next check tries again.
    if (!sameSchedule(await getSchedule(), groups)) {
      await setSchedule(groups);
      console.log(`Battery: schedule is now ${groups.map(describeGroup).join(', ')}`);
    }
    written = groups;
    verifiedAt = now.getTime();
  }

  writeState({
    dispatches: dispatches.map(d => ({ start: d.start.toISOString(), end: d.end.toISOString() })),
    written,
    verifiedAt,
    holdAtSoc: holding ? holdAtSoc : null,
  });
};

// Checks once at startup, then every 5 minutes.
export const startBatterySchedule = () => {
  if (!isConfigured()) {
    console.log('Battery schedule disabled: set OCTOPUS_API_KEY to enable it');
    return;
  }
  const tick = async () => {
    try {
      await runBatteryCheck();
    }
    catch (err) {
      console.error('Battery check failed', err);
    }
    setTimeout(tick, CHECK_INTERVAL_MS);
  };
  void tick();
};
