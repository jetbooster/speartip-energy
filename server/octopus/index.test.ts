import { freshImport, mockFetch, sent } from '../test/setup';
import { beforeEach, expect, test } from 'bun:test';

type Octopus = typeof import('./index');

const ROUTE = 'POST /v1/graphql/';

type Answer = Record<string, unknown> | { errors: unknown[] };
let answers: Record<string, (body: string) => Answer>;

// Answers each query by which field it asks for.
const mockOctopus = () => mockFetch({
  [ROUTE]: (call) => {
    const body = sent(ROUTE)[call].body as string;
    const { query } = JSON.parse(body) as { query: string };
    const field = Object.keys(answers).find(f => new RegExp(`\\b${f}\\b`).test(query));
    if (!field) {
      throw new Error(`Unexpected query: ${query}`);
    }
    const answer = answers[field](body);
    return Response.json('errors' in answer ? { ...answer, data: null } : { data: answer });
  },
});

const notFound = {
  errors: [{ message: 'Unable to fetch planned dispatches.', extensions: { errorCode: 'KT-CT-4340' } }],
};

let octopus: Octopus;

beforeEach(async () => {
  answers = {
    obtainKrakenToken: () => ({ obtainKrakenToken: { token: 'kraken' } }),
    viewer: () => ({ viewer: { accounts: [{ number: 'A-OLD' }, { number: 'A-CAR' }] } }),
    // Only the second account has the car.
    devices: body => ({ devices: body.includes('A-CAR') ? [{ id: 'car', deviceType: 'ELECTRIC_VEHICLES' }] : [] }),
    flexPlannedDispatches: () => notFound,
    plannedDispatches: () => ({ plannedDispatches: [] }),
  };
  mockOctopus();
  octopus = await freshImport<Octopus>('../octopus/index');
});

test('reads the plan from the account with the car, sending the Kraken token', async () => {
  answers.flexPlannedDispatches = () => ({ flexPlannedDispatches: [
    { start: '2027-01-15T21:00:00+00:00', end: '2027-01-15T22:00:00+00:00', type: 'SMART' },
  ] });
  expect(await octopus.getPlannedDispatches()).toEqual([
    { start: new Date('2027-01-15T21:00:00Z'), end: new Date('2027-01-15T22:00:00Z') },
  ]);
  const flex = sent(ROUTE).find(r => (r.body as string).includes('flexPlannedDispatches'));
  expect(flex?.headers.get('authorization')).toBe('kraken');
  expect(flex?.body).toContain('"device":"car"');
});

test('leaves out boost charges, which are at the normal rate', async () => {
  answers.flexPlannedDispatches = () => ({ flexPlannedDispatches: [
    { start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z', type: 'BOOST' },
  ] });
  answers.plannedDispatches = () => ({ plannedDispatches: [
    { start: '2027-01-15T18:00:00Z', end: '2027-01-15T19:00:00Z', meta: { source: 'bump-charge' } },
  ] });
  expect(await octopus.getPlannedDispatches()).toEqual([]);
});

test('includes boost charges when asked, for the charger', async () => {
  answers.flexPlannedDispatches = () => ({ flexPlannedDispatches: [
    { start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z', type: 'BOOST' },
  ] });
  expect(await octopus.getPlannedDispatches({ includeBoost: true })).toHaveLength(1);
});

test('falls back to the older query when the newer one errors', async () => {
  answers.plannedDispatches = () => ({ plannedDispatches: [
    { start: '2027-01-15T21:00:00Z', end: '2027-01-15T22:00:00Z', meta: { source: 'smart-charge' } },
  ] });
  expect(await octopus.getPlannedDispatches()).toHaveLength(1);
});

test('fails when neither query works', async () => {
  answers.plannedDispatches = () => notFound;
  await expect(octopus.getPlannedDispatches()).rejects.toThrow('KT-CT-4340');
});

test('looks the car up once, not on every check', async () => {
  await octopus.getPlannedDispatches();
  await octopus.getPlannedDispatches();
  expect(sent(ROUTE).filter(r => (r.body as string).includes('viewer'))).toHaveLength(1);
  expect(sent(ROUTE).filter(r => (r.body as string).includes('obtainKrakenToken'))).toHaveLength(1);
});
