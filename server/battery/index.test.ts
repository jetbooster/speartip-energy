import { freshImport, HOUR_MS, mockFetch, sent, silenceConsole, writeTokens } from '../test/setup';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { SchedulerGroup } from '../foxcloud/types';
import { buildSchedule, describeGroup } from './schedule';

type Battery = typeof import('./index');

const STATE_FILE = process.env.BATTERY_STATE_FILE as string;

// January, so UK time is UTC.
const EVENING = new Date('2027-01-15T20:00:00Z');
const minutesLater = (minutes: number) => new Date(EVENING.getTime() + minutes * 60 * 1000);

const GET = 'POST /op/v1/device/scheduler/get';
const SET = 'POST /op/v1/device/scheduler/enable';
const GRAPHQL = 'POST /v1/graphql/';

let inverter: SchedulerGroup[];
let carSlots: { start: string; end: string }[] | null;
let foxcloudDown: boolean;
// The charger's power in kW (null: can't be read), and the battery's level.
let carPower: number | null;
let batteryLevel: number;

// FoxCloud's scheduler, padded to 8 periods as the real one is, and Octopus planning `carSlots` (null: down).
const mockUpstreams = () => mockFetch({
  [GET]: () => {
    if (foxcloudDown) {
      return Response.json({ errno: 40256 });
    }
    const unused = Array.from({ length: 8 - inverter.length }, () => ({ ...inverter[0], enable: 0 }));
    return Response.json({ errno: 0, result: { enable: 1, groups: [...inverter, ...unused] } });
  },
  [SET]: () => Response.json({ errno: 0, result: null }),
  'POST /op/v0/device/real/query': () =>
    Response.json({ errno: 0, result: [{ datas: [{ variable: 'SoC', value: batteryLevel }] }] }),
  'GET /api/chargers/TESTCHARGER/site': () => Response.json({ id: 1 }),
  'GET /api/sites/1/state': () => carPower === null
    ? new Response('Bad Gateway', { status: 502 })
    : Response.json({ circuitStates: [{ chargerStates: [{
        chargerID: 'TESTCHARGER',
        chargerState: { chargerOpMode: carPower > 0 ? 3 : 4, isOnline: true, totalPower: carPower },
      }] }] }),
  [GRAPHQL]: async (call) => {
    const { query } = JSON.parse(sent(GRAPHQL)[call].body as string) as { query: string };
    if (carSlots === null) {
      return new Response('Bad Gateway', { status: 502 });
    }
    if (query.includes('obtainKrakenToken')) {
      return Response.json({ data: { obtainKrakenToken: { token: 'kraken' } } });
    }
    if (query.includes('viewer')) {
      return Response.json({ data: { viewer: { accounts: [{ number: 'A-1' }] } } });
    }
    if (query.includes('devices')) {
      return Response.json({ data: { devices: [{ id: 'car', deviceType: 'ELECTRIC_VEHICLES' }] } });
    }
    if (query.includes('flexPlannedDispatches')) {
      return Response.json({ data: { flexPlannedDispatches: carSlots.map(s => ({ ...s, type: 'SMART' })) } });
    }
    return Response.json({ data: { plannedDispatches: [] } });
  },
});

const written = () => sent(SET).map(r => (JSON.parse(r.body as string) as { groups: SchedulerGroup[] }).groups);

let battery: Battery;

beforeEach(async () => {
  silenceConsole();
  rmSync(STATE_FILE, { force: true });
  await writeTokens(HOUR_MS);
  carPower = 0;
  batteryLevel = 95;
  inverter = buildSchedule([], EVENING).groups;
  carSlots = [];
  foxcloudDown = false;
  mockUpstreams();
  battery = await freshImport<Battery>('../battery/index');
});

afterEach(() => {
  mock.restore();
});

test('leaves the inverter alone when it already has the right schedule', async () => {
  await battery.runBatteryCheck(EVENING);
  expect(sent(GET)).toHaveLength(1);
  expect(sent(SET)).toHaveLength(0);
});

test('adds a car slot, and takes it out again once it has ended', async () => {
  carSlots = [{ start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z' }];
  await battery.runBatteryCheck(EVENING);
  expect(written()[0].map(describeGroup)).toEqual([
    '00:00-05:25 ForceCharge',
    '21:00-21:59 ForceCharge',
  ]);
  inverter = written()[0];

  await battery.runBatteryCheck(minutesLater(120));
  expect(written()[1].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge']);
});

test('doesn\'t call FoxCloud while nothing changes, then checks it hourly', async () => {
  await battery.runBatteryCheck(EVENING);
  await battery.runBatteryCheck(minutesLater(5));
  await battery.runBatteryCheck(minutesLater(55));
  expect(sent(GET)).toHaveLength(1);
  await battery.runBatteryCheck(minutesLater(60));
  expect(sent(GET)).toHaveLength(2);
});

test('puts back a schedule someone changed in the FoxESS app', async () => {
  await battery.runBatteryCheck(EVENING);
  inverter = [{ ...inverter[0], fdSoc: 50 }];
  await battery.runBatteryCheck(minutesLater(60));
  expect(written()).toEqual([buildSchedule([], EVENING).groups]);
});

test('keeps to the last plan while Octopus is down', async () => {
  carSlots = [{ start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z' }];
  await battery.runBatteryCheck(EVENING);
  inverter = written()[0];

  carSlots = null;
  battery = await freshImport<Battery>('../battery/index');
  await battery.runBatteryCheck(minutesLater(60));
  expect(sent(SET)).toHaveLength(1);

  await battery.runBatteryCheck(minutesLater(120));
  expect(written()[1].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge']);
});

test('tries again next time if FoxCloud fails', async () => {
  carSlots = [{ start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z' }];
  foxcloudDown = true;
  await expect(battery.runBatteryCheck(EVENING)).rejects.toThrow('40256');
  expect(sent(SET)).toHaveLength(0);

  foxcloudDown = false;
  await battery.runBatteryCheck(minutesLater(5));
  expect(sent(SET)).toHaveLength(1);
});

test('holds the battery while the car charges outside a slot, and lets go when it stops', async () => {
  // The car carries on past the end of its slot at 20:00.
  carPower = 7.2;
  batteryLevel = 94.6;
  await battery.runBatteryCheck(minutesLater(10));
  expect(written()[0].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '20:00-20:59 hold at 95%']);
  inverter = written()[0];

  // The level drifts, but the hold stays where it started, so the inverter isn't rewritten.
  batteryLevel = 93;
  await battery.runBatteryCheck(minutesLater(15));
  await battery.runBatteryCheck(minutesLater(35));
  expect(written()[1].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '20:30-21:29 hold at 95%']);
  inverter = written()[1];

  carPower = 0;
  await battery.runBatteryCheck(minutesLater(40));
  expect(written()[2].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge']);
});

test('doesn\'t hold while the battery is force charging anyway', async () => {
  carSlots = [{ start: '2027-01-15T19:30:00Z', end: '2027-01-15T21:30:00Z' }];
  carPower = 7.2;
  await battery.runBatteryCheck(EVENING);
  expect(written()[0].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '19:30-21:29 ForceCharge']);
  expect(sent('POST /op/v0/device/real/query')).toHaveLength(0);
});

test('holds only the part of the hour the battery isn\'t force charging', async () => {
  carSlots = [{ start: '2027-01-15T19:30:00Z', end: '2027-01-15T20:30:00Z' }];
  carPower = 7.2;
  await battery.runBatteryCheck(minutesLater(5));
  expect(written()[0].map(describeGroup)).toEqual([
    '00:00-05:25 ForceCharge',
    '19:30-20:29 ForceCharge',
    '20:30-20:59 hold at 95%',
  ]);
});

test('keeps holding if the charger can\'t be read', async () => {
  carPower = 7.2;
  await battery.runBatteryCheck(EVENING);
  inverter = written()[0];
  carPower = null;
  await battery.runBatteryCheck(minutesLater(5));
  expect(sent(SET)).toHaveLength(1);
});

test('without a battery level, doesn\'t hold', async () => {
  carPower = 7.2;
  mockUpstreams();
  const working = globalThis.fetch;
  globalThis.fetch = ((input: string | URL, init?: RequestInit) =>
    new URL(input.toString()).pathname === '/op/v0/device/real/query'
      ? Promise.resolve(Response.json({ errno: 40256 }))
      : working(input, init)) as typeof fetch;
  await battery.runBatteryCheck(EVENING);
  expect(sent(SET)).toHaveLength(0);
});
