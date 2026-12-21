import { freshImport, mockFetch, sent, silenceConsole } from '../test/setup';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { rmSync } from 'node:fs';

type Heating = typeof import('./index');

const STATE_FILE = process.env.HEATING_STATE_FILE as string;

// January, so UK time is UTC.
const NIGHT = new Date('2027-01-15T23:30:05Z');
const DAY = new Date('2027-01-15T12:00:05Z');

const UNITS = ['climate.lounge', 'climate.bedroom', 'climate.guest_bedroom'];

interface Unit { state: string; temperature: number }
let house: Record<string, Unit>;
let battery: number | null;
let solar: number;
// What Octopus has planned for the car. null: Octopus can't be reached.
let carSlots: { start: string; end: string }[] | null;

const GRAPHQL = 'POST /v1/graphql/';

const octopusReply = (body: string) => {
  const { query } = JSON.parse(body) as { query: string };
  if (carSlots === null) {
    return new Response('Bad Gateway', { status: 502 });
  }
  const answers: [string, unknown][] = [
    ['obtainKrakenToken', { obtainKrakenToken: { token: 'kraken' } }],
    ['viewer', { viewer: { accounts: [{ number: 'A-1' }] } }],
    ['devices', { devices: [{ id: 'car', deviceType: 'ELECTRIC_VEHICLES' }] }],
    ['flexPlannedDispatches', { flexPlannedDispatches: carSlots.map(s => ({ ...s, type: 'SMART' })) }],
    ['plannedDispatches', { plannedDispatches: [] }],
  ];
  return Response.json({ data: answers.find(([field]) => query.includes(field))?.[1] });
};

// A fake Home Assistant that applies the climate calls it receives, plus FoxCloud reporting `battery`.
const mockHouse = () => {
  const parse = (body: unknown) => JSON.parse(body as string) as Record<string, unknown>;
  const routes: Parameters<typeof mockFetch>[0] = {
    'POST /op/v0/device/real/query': () => battery === null
      ? Response.json({ errno: 40256 })
      : Response.json({ errno: 0, result: [{ datas: [
          { variable: 'SoC', value: battery },
          { variable: 'pvPower', value: solar },
        ] }] }),
    [GRAPHQL]: call => octopusReply(sent(GRAPHQL)[call].body as string),
  };
  for (const id of UNITS) {
    routes[`GET /api/states/${id}`] = () => Response.json({
      entity_id: id,
      state: house[id].state,
      attributes: { temperature: house[id].temperature },
    });
  }
  mockFetch(routes);
  // Service calls carry the entity in the body, so route them by hand.
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const res = await fakeFetch(input, init).catch(() => null);
    if (res) {
      return res;
    }
    const url = new URL(input.toString());
    const body = parse(init?.body);
    const unit = house[body.entity_id as string];
    // Like MELCloud Home, set_temperature ignores any hvac_mode sent with it.
    if (url.pathname === '/api/services/climate/set_temperature') {
      unit.temperature = body.temperature as number;
    }
    else if (url.pathname === '/api/services/climate/set_hvac_mode') {
      unit.state = body.hvac_mode as string;
    }
    else if (url.pathname === '/api/services/climate/turn_off') {
      unit.state = 'off';
    }
    else {
      throw new Error(`Unexpected network request in test: ${url.pathname}`);
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
};

const states = () => Object.fromEntries(UNITS.map(id => [id, house[id].state]));

let heating: Heating;

beforeEach(async () => {
  silenceConsole();
  rmSync(STATE_FILE, { force: true });
  house = Object.fromEntries(UNITS.map(id => [id, { state: 'off', temperature: 21 }]));
  battery = 50;
  solar = 1.5;
  carSlots = [];
  mockHouse();
  heating = await freshImport<Heating>('../heating/index');
});

afterEach(() => {
  mock.restore();
});

describe('runHeatingCheck', () => {
  test('overnight, heats every unit except the main bedroom, the lounge to 17.5°C and the rest to 19°C', async () => {
    await heating.runHeatingCheck(NIGHT);
    expect(states()).toEqual({ 'climate.lounge': 'heat', 'climate.bedroom': 'off', 'climate.guest_bedroom': 'heat' });
    expect(house['climate.lounge'].temperature).toBe(17.5);
    expect(house['climate.guest_bedroom'].temperature).toBe(19);
    expect(sent('POST /api/services/climate/set_temperature')[0]?.headers.get('authorization'))
      .toBe('Bearer test-ha-token');
  });

  test('overnight with a full battery still leaves the main bedroom off', async () => {
    battery = 100;
    await heating.runHeatingCheck(NIGHT);
    expect(house['climate.bedroom'].state).toBe('off');
  });

  test('during the day, heats every unit once the battery reaches 90%', async () => {
    battery = 89;
    await heating.runHeatingCheck(DAY);
    expect(states()).toEqual({ 'climate.lounge': 'off', 'climate.bedroom': 'off', 'climate.guest_bedroom': 'off' });
    battery = 90;
    await heating.runHeatingCheck(DAY);
    expect(states()).toEqual({ 'climate.lounge': 'heat', 'climate.bedroom': 'heat', 'climate.guest_bedroom': 'heat' });
  });

  test('once heating from the battery, carries on until it drops below 80%', async () => {
    battery = 90;
    await heating.runHeatingCheck(DAY);
    battery = 80;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['heat', 'heat', 'heat']);
    battery = 79;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
    // Climbing back to 85% isn't enough to start again.
    battery = 85;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('a full battery alone does not start heating while the panels make 0.5 kW or less', async () => {
    battery = 100;
    solar = 0.5;
    await heating.runHeatingCheck(new Date('2027-01-16T05:30:05Z'));
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
    solar = 0.6;
    await heating.runHeatingCheck(new Date('2027-01-16T10:00:05Z'));
    expect(Object.values(states())).toEqual(['heat', 'heat', 'heat']);
  });

  test('once started, carries on when the solar fades, until the battery drops below 80%', async () => {
    battery = 95;
    await heating.runHeatingCheck(DAY);
    solar = 0;
    battery = 85;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['heat', 'heat', 'heat']);
  });

  test('the overnight rate resets the battery rule, so the morning needs 90% again', async () => {
    battery = 95;
    await heating.runHeatingCheck(new Date('2027-01-15T23:00:05Z'));
    await heating.runHeatingCheck(NIGHT);
    battery = 85;
    await heating.runHeatingCheck(new Date('2027-01-16T05:30:05Z'));
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('heats the lounge to its 17.5°C override during the day too, and still turns it off afterwards', async () => {
    battery = 95;
    await heating.runHeatingCheck(DAY);
    expect(house['climate.lounge']).toEqual({ state: 'heat', temperature: 17.5 });
    expect(house['climate.bedroom']).toEqual({ state: 'heat', temperature: 19 });
    battery = 79;
    await heating.runHeatingCheck(DAY);
    expect(house['climate.lounge'].state).toBe('off');
  });

  test('turns its units off again when the cheap rate ends', async () => {
    await heating.runHeatingCheck(NIGHT);
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('turns the main bedroom off when the overnight rate starts', async () => {
    battery = 95;
    await heating.runHeatingCheck(new Date('2027-01-15T23:00:05Z'));
    expect(house['climate.bedroom'].state).toBe('heat');
    await heating.runHeatingCheck(NIGHT);
    expect(states()).toEqual({ 'climate.lounge': 'heat', 'climate.bedroom': 'off', 'climate.guest_bedroom': 'heat' });
  });

  test('never takes over or turns off a unit someone else switched on', async () => {
    house['climate.lounge'] = { state: 'heat', temperature: 22 };
    await heating.runHeatingCheck(NIGHT);
    await heating.runHeatingCheck(DAY);
    expect(house['climate.lounge']).toEqual({ state: 'heat', temperature: 22 });
  });

  test('leaves a unit alone for the rest of the period once it is changed by hand', async () => {
    await heating.runHeatingCheck(NIGHT);
    house['climate.lounge'].state = 'off';
    await heating.runHeatingCheck(new Date('2027-01-16T00:00:05Z'));
    expect(house['climate.lounge'].state).toBe('off');

    house['climate.guest_bedroom'].temperature = 21;
    await heating.runHeatingCheck(DAY);
    expect(house['climate.guest_bedroom']).toEqual({ state: 'heat', temperature: 21 });

    // The next night it's fair game again.
    await heating.runHeatingCheck(new Date('2027-01-16T23:30:05Z'));
    expect(house['climate.lounge'].state).toBe('heat');
  });

  test('a unit that is unavailable mid-night is not mistaken for a change by hand', async () => {
    await heating.runHeatingCheck(NIGHT);
    house['climate.lounge'].state = 'unavailable';
    house['climate.guest_bedroom'].state = 'unknown';
    await heating.runHeatingCheck(new Date('2027-01-16T03:30:05Z'));
    house['climate.lounge'].state = 'heat';
    house['climate.guest_bedroom'].state = 'heat';
    await heating.runHeatingCheck(new Date('2027-01-16T05:30:05Z'));
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('a unit that is unavailable when the cheap rate ends is turned off once it is back', async () => {
    await heating.runHeatingCheck(NIGHT);
    house['climate.lounge'].state = 'unavailable';
    await heating.runHeatingCheck(new Date('2027-01-16T05:30:05Z'));
    // The fake applies turn_off even to an unavailable unit, so this shows none was sent.
    expect(house['climate.lounge'].state).toBe('unavailable');
    house['climate.lounge'].state = 'heat';
    await heating.runHeatingCheck(new Date('2027-01-16T06:00:05Z'));
    expect(house['climate.lounge'].state).toBe('off');
  });

  test('remembers which units it owns across a restart', async () => {
    await heating.runHeatingCheck(NIGHT);
    heating = await freshImport<Heating>('../heating/index');
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('changes nothing during the day if the battery reading fails', async () => {
    battery = 95;
    await heating.runHeatingCheck(DAY);
    battery = null;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['heat', 'heat', 'heat']);
  });

  test('heats like overnight during a car charging slot, main bedroom off', async () => {
    carSlots = [{ start: '2027-01-15T11:30:00Z', end: '2027-01-15T13:00:00Z' }];
    await heating.runHeatingCheck(DAY);
    expect(states()).toEqual({ 'climate.lounge': 'heat', 'climate.bedroom': 'off', 'climate.guest_bedroom': 'heat' });
    expect(house['climate.lounge'].temperature).toBe(17.5);
  });

  test('turns its units off again when the car slot ends', async () => {
    carSlots = [{ start: '2027-01-15T11:30:00Z', end: '2027-01-15T12:30:00Z' }];
    await heating.runHeatingCheck(DAY);
    await heating.runHeatingCheck(new Date('2027-01-15T12:30:05Z'));
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('ignores a car slot that isn\'t on yet', async () => {
    carSlots = [{ start: '2027-01-15T13:00:00Z', end: '2027-01-15T14:00:00Z' }];
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('a car slot doesn\'t interrupt heating from the battery', async () => {
    battery = 95;
    await heating.runHeatingCheck(DAY);
    carSlots = [{ start: '2027-01-15T12:30:00Z', end: '2027-01-15T13:30:00Z' }];
    battery = 85;
    await heating.runHeatingCheck(new Date('2027-01-15T12:30:05Z'));
    carSlots = [];
    await heating.runHeatingCheck(new Date('2027-01-15T13:30:05Z'));
    expect(Object.values(states())).toEqual(['heat', 'heat', 'heat']);
  });

  test('during the day, only the overnight rate counts as cheap if Octopus is down', async () => {
    carSlots = null;
    await heating.runHeatingCheck(DAY);
    expect(Object.values(states())).toEqual(['off', 'off', 'off']);
  });

  test('still heats overnight if the battery reading fails', async () => {
    battery = null;
    await heating.runHeatingCheck(NIGHT);
    expect(house['climate.lounge'].state).toBe('heat');
  });
});

describe('msUntilNextCheck', () => {
  test('lands just after the next :00 or :30', () => {
    const now = Date.parse('2027-01-15T23:12:00Z');
    expect(new Date(now + heating.msUntilNextCheck(now)).toISOString()).toBe('2027-01-15T23:30:05.000Z');
  });
});
