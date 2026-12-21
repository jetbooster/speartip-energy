import { freshImport, mockFetch, sent, silenceConsole } from '../test/setup';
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
    '00:00-23:59 SelfUse',
  ]);
  inverter = written()[0];

  await battery.runBatteryCheck(minutesLater(120));
  expect(written()[1].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '00:00-23:59 SelfUse']);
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
  inverter = [{ ...inverter[0], fdSoc: 50 }, inverter[1]];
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
  expect(written()[1].map(describeGroup)).toEqual(['00:00-05:25 ForceCharge', '00:00-23:59 SelfUse']);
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
