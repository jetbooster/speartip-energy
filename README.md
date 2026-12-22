# Speartip Energy

A wall display for the house. It shows what the solar panels, home battery, grid connection and car are doing right now. The backend behind it also runs the AC units as heaters when electricity is cheap.

It's a React page served by a small Bun backend. The backend talks to everything else (FoxESS Cloud for the inverter and battery, Easee for the car charger, Smartcar for the car's battery level, Home Assistant for the heating and weather) so the display only ever calls one API.

## What's on the screen

Six dials, laid out for a phone in landscape:

- Solar generation
- House usage
- Home battery level, with an arrow showing whether it's charging or discharging
- Car battery level, with an arrow for charger power while the car is plugged in
- Grid import/export
- A washing machine timer

The screen sits dimmed until someone taps it, then brightens for three minutes.

Swipe down and there's a third row. The weather dial shows outdoor temperature in the middle and fills with cloud cover. The heating dial shows the living room temperature, with an orange flame when the gas boiler is firing and a heat pump icon when one of the ACs is heating. The plug dial shows where the electricity we've used today came from: green for grid import on the cheap overnight rate, blue for our own solar, red for grid import at the normal rate. The whole arc is today's usage, so it always fills; the colours show the split and the middle shows the total. Anything that went through the home battery counts as whatever charged it, so the battery filling up overnight and running the house all day shows as green, which is the point of having it. Whatever was already in the battery at midnight is assumed to be cheap import. FoxCloud only reports usage by the hour, so the hours the cheap rate starts and ends in (05:00 and 23:00) are split half and half. Tap the plug dial for a chart of the last seven days in the same colours. The server fetches each finished day from FoxCloud once and keeps it in `~/.config/speartip-energy/energy-history.json`, so opening the chart costs at most one call per day it hasn't seen yet. When the screen dims again it scrolls itself back to the top.

The washing machine timer is purely local. Tap it to start a 3.5 hour countdown, tap again to knock off 30 minutes, and it blinks when it's done.

### Approving car charging

The Easee charger is set to require authorisation, so a car that's plugged in sits waiting until someone approves it. Intelligent Octopus Go can't start a charge on its own while that's the case. When the charger is waiting, the car dial blinks "Approve". Tap it, confirm, and the backend tells Easee to start.

The display has to have the charging key before this works. Open the page once as `/#chargeKey=<CHARGE_START_KEY>` on the device. It stores the key in local storage and strips it from the address bar. The backend also refuses cross-site requests and rate-limits attempts to one every 30 seconds.

## The heating job

Every half hour (on the :00 and :30) the backend checks whether to heat the house with the AC units instead of gas:

- On the overnight rate (23:30 to 05:30 UK time) it heats the lounge and guest bedroom to 19°C (17.5°C for the lounge, whose own sensor reads low; the override is `targetTemperature` in `server/heating/index.ts`)
- During a slot Octopus has planned for charging the car, it heats the same two as overnight, since the whole house gets the cheap rate then. It looks the slots up on each check. If Octopus can't be reached, only 23:30 to 05:30 counts as cheap.
- During the day it heats all three once the home battery is at 90% or more and the panels are producing over 0.5 kW. It carries on until the battery drops below 80%, so a cloudy afternoon doesn't flip the units on and off every half hour. A car slot doesn't interrupt this, so the main bedroom stays on through one.
- Outside those windows it turns off the units it switched on.

It only takes over a unit that's off. If someone changes a unit by hand while the job has it, the job leaves that unit alone until the current heating period ends. So if you switch the lounge off at 1am because it's too warm, it stays off until morning instead of coming back on at 1:30.

Its state lives in `~/.config/speartip-energy/heating-state.json`. The job is disabled entirely if `HA_URL` and `HA_TOKEN` aren't set.

## The charger watchdog

Octopus sends its charging plan to the car, not the Easee. If the car turns power down, the Easee can decide the car is full ("Completed") and not offer power again until the car is unplugged and plugged back in, so the car misses its slots.

Every 5 minutes the backend reads the charger's state. If it has been Completed for two checks in a row while Octopus has a slot on (boost charges included) and the car isn't known to be at its 95% target, it nudges the charger. It tries `resume_charging` first, then `stop_charging` and `start_charging` 10 seconds apart, one per check. If the charger is still Completed after both, it logs that the car needs replugging and stops trying until the charger leaves Completed. Octopus is only asked when the charger is Completed.

Nobody knows yet which nudge works, if either does. Each one is logged with what the charger did next:

```bash
journalctl -u octofox-api | grep Charger:
```

The list of nudges is `NUDGES` in `server/easee/watchdog.ts`. The watchdog is disabled if `OCTOPUS_API_KEY` or `EASEE_CHARGER_ID` isn't set.

## The battery job

The home battery force charges overnight from 00:00 to 05:25. Intelligent Octopus Go also plans its own slots for charging the car, and the whole house gets the cheap rate during them, but those slots often run past 05:30 or start before midnight. Outside the overnight window the battery would be on self-use, and the car would drain it.

So every 5 minutes the backend asks Octopus for the planned slots and rewrites the inverter's Mode Scheduler to force charge during them too, at the same power and target as overnight (3.2 kW, up to 95%). Time outside those periods runs in the inverter's own work mode, SelfUse. (The FoxESS app had an all-day SelfUse period as well, but FoxCloud sorts periods by start time, so it ended up in front of the car slots. The job removes it.) Boost charges are left out because they're billed at the normal rate. The overnight charge is always there, so if Octopus plans nothing the battery still gets its usual night.

How it behaves:

- Scheduler periods repeat every day, so a slot is only added within 24 hours of starting and taken out once it ends. **If the server is down when a slot ends, that period fires again the next day at the normal rate** until the server comes back.
- While the car charges outside any slot, the battery is held where it is, so it doesn't empty itself into the car. That happens when the car finishes off after Octopus's plan has ended, or charges straight after being plugged in. The hold is a SelfUse period for the current and next half hour, with the lowest level the battery may discharge to set to its level when the hold began. It never buys grid power to top the battery up. The job reads the charger every 5 minutes, so a hold can start up to 5 minutes late. It ends at the first check after the car stops, and it stays in place if the charger can't be read.
- If Octopus can't be reached, the job keeps to the last plan it got.
- FoxCloud is only called when the schedule should change, plus once an hour to put back anything changed in the FoxESS app. **The backend owns the schedule now: change it in `server/battery/schedule.ts`, not in the app.**
- The inverter takes 8 periods. If the slots don't fit, the shortest are left out and the log says so.

Its state lives in `~/.config/speartip-energy/battery-state.json`. The job is disabled if `OCTOPUS_API_KEY` isn't set. It finds the Octopus account with the car on it by itself.

## Running it

You need [Bun](https://bun.sh).

```bash
bun install
```

There are three ways to run it locally, depending on what you've changed.

| Command | What it does |
|---|---|
| `bun run dev` | Just the UI on http://localhost:9000, proxying `/api` to a backend you've started yourself on `127.0.0.1:29999`. |
| `bun run dev:remote` | The UI against the real backend, through an SSH tunnel over Tailscale. Use this when only the frontend has changed. |
| `bun run dev:mock` | The UI plus this checkout's backend (restarting on edits), with fake FoxCloud, Easee, Home Assistant and Octopus. Use this when the backend has changed too. |

`dev:remote` is the real system. Approving charging from it really does start the charger.

In `dev:mock` you can change what the fakes report while it runs:

```bash
curl localhost:29990/_mock -d '{"chargerMode": 7}'          # car waiting for approval
curl localhost:29990/_mock -d '{"chargerMode": 4}'          # charger thinks the car is full (Completed)
curl localhost:29990/_mock -d '{"soc": 95, "solar": 3.1}'   # full battery, sunny
curl localhost:29990/_mock -d '{"gasHeating": false, "weather": "sunny", "cloudCover": 10}'
curl localhost:29990/_mock -d '{"todayCheapImport": 3, "todaySolar": 6, "todayPeakImport": 1}'   # plug dial
curl localhost:29990/_mock -d '{"carSlots": [{"start": "2027-01-15T05:30:00Z", "end": "2027-01-15T07:00:00Z"}]}'   # Octopus plans a car slot
curl localhost:29990/_mock                                  # show the current fake state, inverter schedule included
```

The fake Home Assistant applies the heating job's commands, so you can watch the ACs come on, and the fake inverter keeps whatever schedule the battery job sets. Open http://localhost:9000/#chargeKey=dev once to be able to approve charging. Mock mode sets every secret and endpoint itself, so it can't reach a real service even if `server/.env` is present. The fields you can change are listed at the top of `server/dev/mock-upstreams.ts`.

## Configuration

The backend reads `server/.env`. Copy it from the server rather than recreating it:

```bash
scp hetzner:workspace/speartip-energy/server/.env server/.env
```

| Variable | Used for |
|---|---|
| `FOXCLOUD_API_KEY`, `FOXCLOUD_SN` | Inverter and battery readings |
| `EASEE_CHARGER_ID` | Which charger to read and control |
| `CHARGE_START_KEY` | Shared secret the display sends to approve charging. Unset disables approval. |
| `SMARTCAR_WEBHOOK_ID`, `SMART_CAR_MANAGEMENT_KEY` | Checking and verifying Smartcar's webhooks |
| `HA_URL`, `HA_TOKEN` | Home Assistant, for the heating job and the weather/heating dials |
| `OCTOPUS_API_KEY` | Reading the car's planned charging slots, for the battery job |
| `SMART_CAR_CLIENT_ID`, `SMART_CAR_CLIENT_SECRET` | Nothing in the code reads these yet |

Easee doesn't use an API key. Log in once with your Easee account and the backend keeps the tokens fresh from then on:

```bash
bun server/easee/login.ts <email>
```

The password isn't stored. The tokens go in `~/.config/speartip-energy/easee-tokens.json`. Easee expires the refresh token if it goes unused for somewhere between 8 and 33 hours (it's never been pinned down), so if the server has been off overnight, expect to log in again.

The car's battery level arrives by webhook from Smartcar, at `/webhook/smartcar/battery`. The last reading is saved to `~/.config/speartip-energy/smartcar-state.json`, so a restart doesn't blank the car dial.

## Deploying

It runs on the `hetzner` box as the systemd service in `octofox-api.service`. The backend listens on `127.0.0.1:29999` and serves both the API and the built UI from `dist/`. nginx sits in front of it with a Certbot certificate, which is how Smartcar's webhooks get in.

On the server:

```bash
cd ~/workspace/speartip-energy
git pull
bun install
bun run build
sudo systemctl restart octofox-api
```

Logs are in `journalctl -u octofox-api`.

`docker-compose.yml` is left over from the template this started from. It points at Dockerfiles that don't exist and isn't used.

## Tests

```bash
bun run test             # server tests (bun test) and frontend component tests (vitest, real Chromium)
bun run test:visual      # screenshots of the whole dashboard on an emulated Pixel 7 in landscape
bun run lint
bun run tsc
```

The visual tests compare against committed screenshots in `visual/__screenshots__` and fail on a single changed pixel. After a deliberate UI change, regenerate them with `bun run test:visual:update` and look at the new images before committing them.

None of the tests touch real services. `server/test/setup.ts` points every state file at a temp folder and makes any unmocked network call fail, so a test can't spend the real Easee refresh token.
