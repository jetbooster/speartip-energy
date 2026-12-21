import {
  easeeRoutes, freshImport, HOUR_MS, mockFetch, requests, sent, silenceConsole, writeTokens,
} from '../test/setup';
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { webhookHandler } from '../smartcar';

type Watchdog = typeof import('./watchdog');

// January, so UK time is UTC.
const NIGHT = new Date('2027-01-16T02:00:00Z');
const later = (minutes: number) => new Date(NIGHT.getTime() + minutes * 60 * 1000);

const GRAPHQL = 'POST /v1/graphql/';
const COMMANDS = ['resume_charging', 'stop_charging', 'start_charging'];

let mode: number;
let carSlots: { start: string; end: string; type: string }[];

const octopusReply = (body: string) => {
  const { query } = JSON.parse(body) as { query: string };
  const answers: [string, unknown][] = [
    ['obtainKrakenToken', { obtainKrakenToken: { token: 'kraken' } }],
    ['viewer', { viewer: { accounts: [{ number: 'A-1' }] } }],
    ['devices', { devices: [{ id: 'car', deviceType: 'ELECTRIC_VEHICLES' }] }],
    ['flexPlannedDispatches', { flexPlannedDispatches: carSlots }],
    ['plannedDispatches', { plannedDispatches: [] }],
  ];
  return Response.json({ data: answers.find(([field]) => query.includes(field))?.[1] });
};

// A charger reporting `mode`, and Octopus planning `carSlots`.
const mockUpstreams = () => mockFetch({
  'GET /api/chargers/TESTCHARGER/site': call => easeeRoutes(mode)['GET /api/chargers/TESTCHARGER/site'](call),
  'GET /api/sites/1/state': call => easeeRoutes(mode)['GET /api/sites/1/state'](call),
  [GRAPHQL]: call => octopusReply(sent(GRAPHQL)[call].body as string),
  ...Object.fromEntries(COMMANDS.map(c => [
    `POST /api/chargers/TESTCHARGER/commands/${c}`,
    () => new Response(null, { status: 202 }),
  ])),
});

// Commands sent to the charger, in order.
const commands = () => requests.filter(r => r.route.includes('/commands/')).map(r => r.route.split('/').at(-1));

// A battery reading from the car, arriving at `at`.
const carReading = async (percent: number, at: Date) => {
  setSystemTime(at);
  await webhookHandler(new Request('http://localhost/webhook/smartcar/battery', {
    method: 'POST',
    body: JSON.stringify({
      eventType: 'VEHICLE_STATE',
      meta: { webhookId: 'test-webhook-id' },
      data: { vehicle: { id: 'car' }, signals: [{ code: 'tractionbattery-stateofcharge', body: { value: percent } }] },
    }),
  }));
  setSystemTime();
};

let watchdog: Watchdog;

// Runs checks 5 minutes apart, starting at `from`.
const checks = async (count: number, from = NIGHT) => {
  for (let i = 0; i < count; i++) {
    await watchdog.runChargerCheck(new Date(from.getTime() + i * 5 * 60 * 1000), 0);
  }
};

beforeEach(async () => {
  silenceConsole();
  await writeTokens(HOUR_MS);
  await carReading(50, NIGHT);
  mode = 4;
  carSlots = [{ start: '2027-01-16T01:30:00Z', end: '2027-01-16T04:00:00Z', type: 'SMART' }];
  mockUpstreams();
  watchdog = await freshImport<Watchdog>('../easee/watchdog');
});

afterEach(() => {
  mock.restore();
  setSystemTime();
});

test('nudges a charger stuck in Completed during a slot, once it has been for two checks', async () => {
  await checks(1);
  expect(commands()).toEqual([]);
  await checks(1, later(5));
  expect(commands()).toEqual(['resume_charging']);
});

test('tries each nudge in turn, then gives up until the charger leaves Completed', async () => {
  await checks(6);
  expect(commands()).toEqual(['resume_charging', 'stop_charging', 'start_charging']);
});

test('starts afresh once the charger leaves Completed', async () => {
  await checks(2);
  mode = 3;
  await checks(1, later(10));
  mode = 4;
  await checks(2, later(15));
  expect(commands()).toEqual(['resume_charging', 'resume_charging']);
});

test('leaves the charger alone outside a slot, without asking Octopus each time', async () => {
  mode = 3;
  await checks(3);
  expect(sent(GRAPHQL)).toHaveLength(0);
  mode = 4;
  carSlots = [];
  await checks(3, later(15));
  expect(commands()).toEqual([]);
});

test('counts boost charges as slots', async () => {
  carSlots = [{ ...carSlots[0], type: 'BOOST' }];
  await checks(2);
  expect(commands()).toEqual(['resume_charging']);
});

test('leaves a full car alone', async () => {
  await carReading(96, NIGHT);
  await checks(3);
  expect(commands()).toEqual([]);
});

test('doesn\'t trust an old reading that says the car is full', async () => {
  await carReading(96, later(-3 * 60));
  await checks(2);
  expect(commands()).toEqual(['resume_charging']);
});

test('a failed nudge moves on to the next one', async () => {
  await checks(1);
  mockFetch({
    'GET /api/chargers/TESTCHARGER/site': call => easeeRoutes(mode)['GET /api/chargers/TESTCHARGER/site'](call),
    'GET /api/sites/1/state': call => easeeRoutes(mode)['GET /api/sites/1/state'](call),
    [GRAPHQL]: call => octopusReply(sent(GRAPHQL)[call].body as string),
    'POST /api/chargers/TESTCHARGER/commands/resume_charging': () => new Response(null, { status: 400 }),
  });
  await expect(watchdog.runChargerCheck(later(5), 0)).rejects.toThrow('400');
  mockUpstreams();
  await checks(1, later(10));
  expect(commands()).toEqual(['stop_charging', 'start_charging']);
});
