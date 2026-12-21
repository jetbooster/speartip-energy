import { cached } from '../cache';

// Intelligent Octopus Go plans when to charge the car, and bills the whole house at the cheap rate during those
// slots, not just 23:30-05:30. This reads that plan from Octopus's GraphQL API.

const { OCTOPUS_API_KEY } = process.env;

// Overridable so `bun run dev:mock` can point it at fake upstreams.
const API_ROOT = process.env.OCTOPUS_API_ROOT ?? 'https://api.octopus.energy';

export const isConfigured = () => Boolean(OCTOPUS_API_KEY);

export interface Dispatch {
  start: Date;
  end: Date;
}

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: { message: string; extensions?: { errorCode?: string } }[];
}

const query = async <T>(document: string, variables: Record<string, string>, token?: string): Promise<T> => {
  const res = await fetch(`${API_ROOT}/v1/graphql/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
    body: JSON.stringify({ query: document, variables }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Octopus returned HTTP ${res.status}`);
  }
  const parsed = await res.json() as GraphQLResponse<T>;
  if (parsed.errors?.length || !parsed.data) {
    const reasons = parsed.errors?.map(e => e.extensions?.errorCode ?? e.message).join(', ');
    throw new Error(`Octopus returned ${reasons ?? 'no data'}`);
  }
  return parsed.data;
};

// Kraken tokens last an hour.
const getToken = cached(async () => {
  const data = await query<{ obtainKrakenToken: { token: string } }>(
    'mutation($key: String!) { obtainKrakenToken(input: { APIKey: $key }) { token } }',
    { key: OCTOPUS_API_KEY as string },
  );
  return data.obtainKrakenToken.token;
}, 50 * 60 * 1000);

interface SmartDevice {
  accountNumber: string;
  deviceId: string;
}

// The API key can see more than one account. The car is on the one with a smart device.
const getSmartDevice = cached(async (): Promise<SmartDevice> => {
  const token = await getToken();
  const { viewer } = await query<{ viewer: { accounts: { number: string }[] } }>(
    '{ viewer { accounts { number } } }', {}, token,
  );
  for (const { number } of viewer.accounts) {
    const { devices } = await query<{ devices: { id: string; deviceType: string }[] }>(
      'query($account: String!) { devices(accountNumber: $account) { id deviceType } }',
      { account: number },
      token,
    );
    const device = devices.find(d => d.deviceType === 'ELECTRIC_VEHICLES' || d.deviceType === 'CHARGE_POINTS');
    if (device) {
      return { accountNumber: number, deviceId: device.id };
    }
  }
  throw new Error('No Octopus account has a car or charger');
}, Infinity);

const toDispatch = ({ start, end }: { start: string; end: string }): Dispatch =>
  ({ start: new Date(start), end: new Date(end) });

// Boost charges are billed at the normal rate, so they're left out unless asked for.
const flexDispatches = async (token: string, { deviceId }: SmartDevice, includeBoost: boolean) => {
  const data = await query<{ flexPlannedDispatches: { start: string; end: string; type: string }[] }>(
    'query($device: String!) { flexPlannedDispatches(deviceId: $device) { start end type } }',
    { device: deviceId },
    token,
  );
  return data.flexPlannedDispatches.filter(d => includeBoost || d.type !== 'BOOST').map(toDispatch);
};

// The older query, which Octopus is phasing out. Its "bump-charge" is a boost.
const legacyDispatches = async (token: string, { accountNumber }: SmartDevice, includeBoost: boolean) => {
  const data = await query<{ plannedDispatches: { start: string; end: string; meta: { source: string | null } }[] }>(
    'query($account: String!) { plannedDispatches(accountNumber: $account) { start end meta { source } } }',
    { account: accountNumber },
    token,
  );
  return data.plannedDispatches.filter(d => includeBoost || d.meta.source !== 'bump-charge').map(toDispatch);
};

// The cheap-rate slots Octopus has planned for the car. Asks both APIs, because flexPlannedDispatches errors
// (KT-CT-4340) whenever there's no plan, and plannedDispatches is going away. Fails only if both do.
// `includeBoost` adds boost charges: not cheap, but the car still wants to charge then.
export const getPlannedDispatches = async ({ includeBoost = false } = {}): Promise<Dispatch[]> => {
  const token = await getToken();
  const device = await getSmartDevice();
  const results = await Promise.allSettled([
    flexDispatches(token, device, includeBoost),
    legacyDispatches(token, device, includeBoost),
  ]);
  const failed = results.filter(r => r.status === 'rejected');
  if (failed.length === results.length) {
    throw failed[0].reason;
  }
  return results.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
};
