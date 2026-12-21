import * as octopus from '../octopus';
import { getStateOfCharge } from '../smartcar';
import { type ChargerCommand, getChargerState, sendCommand } from './index';

// Octopus sends its charging plan to the car, not the charger. When the car turns power down, the Easee decides
// the car is full ("Completed") and stops offering power until the car is unplugged and plugged in again, so the
// car can miss its cheap slots. This nudges the charger when it sits in Completed during a slot.
//
// Which nudge actually works is unknown, so each one is tried in turn and the log says what the charger did next.

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const COMPLETED = 4;
// Completed this many checks in a row before nudging, so the car pausing at the end of a slot doesn't count.
export const CHECKS_BEFORE_NUDGING = 2;
// The car's target in the Octopus app. At or above it, Completed just means a full car.
export const CAR_TARGET_PERCENT = 95;
// A car reading older than this may be from before a drive, so it isn't trusted to say the car is full.
const SOC_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// Time between stopping and starting again, like a quick unplug.
export const STOP_START_GAP_MS = 10 * 1000;

// Tried in order, one per check, until the charger leaves Completed. Then nothing more until it does.
export const NUDGES: ChargerCommand[][] = [
  ['resume_charging'],
  ['stop_charging', 'start_charging'],
];

const OP_MODES: Record<number, string> = {
  1: 'Disconnected', 2: 'AwaitingStart', 3: 'Charging', 4: 'Completed', 5: 'Error', 6: 'ReadyToCharge',
  7: 'AwaitingAuthorization',
};

let completedChecks = 0;
let nudgesTried = 0;

const carIsFull = (now: Date) => {
  const reading = getStateOfCharge();
  return reading !== null
    && now.getTime() - Date.parse(reading.updatedAt) < SOC_MAX_AGE_MS
    && reading.percent >= CAR_TARGET_PERCENT;
};

const inSlot = async (now: Date) => {
  const dispatches = await octopus.getPlannedDispatches({ includeBoost: true });
  return dispatches.some(d => d.start <= now && now < d.end);
};

export const runChargerCheck = async (now = new Date(), stopStartGapMs = STOP_START_GAP_MS) => {
  const { chargerOpMode } = await getChargerState();
  if (chargerOpMode !== COMPLETED) {
    if (nudgesTried > 0) {
      const modeName = OP_MODES[chargerOpMode ?? 0] ?? chargerOpMode;
      console.log(`Charger: left Completed after ${nudgesTried} nudge(s), now ${modeName}`);
    }
    completedChecks = 0;
    nudgesTried = 0;
    return;
  }

  completedChecks++;
  if (completedChecks < CHECKS_BEFORE_NUDGING || nudgesTried > NUDGES.length || carIsFull(now)) {
    return;
  }
  if (!await inSlot(now)) {
    return;
  }
  if (nudgesTried === NUDGES.length) {
    console.warn('Charger: still Completed during a car slot after every nudge. It needs unplugging and replugging');
    nudgesTried++;
    return;
  }

  const nudge = NUDGES[nudgesTried++];
  console.log(`Charger: Completed during a car slot, nudging with ${nudge.join(' then ')}`);
  for (const [i, command] of nudge.entries()) {
    if (i > 0) {
      await Bun.sleep(stopStartGapMs);
    }
    await sendCommand(command);
  }
};

// Checks once at startup, then every 5 minutes.
export const startChargerWatchdog = () => {
  if (!octopus.isConfigured() || !process.env.EASEE_CHARGER_ID) {
    console.log('Charger watchdog disabled: set OCTOPUS_API_KEY and EASEE_CHARGER_ID to enable it');
    return;
  }
  const tick = async () => {
    try {
      await runChargerCheck();
    }
    catch (err) {
      console.error('Charger check failed', err);
    }
    setTimeout(tick, CHECK_INTERVAL_MS);
  };
  void tick();
};
