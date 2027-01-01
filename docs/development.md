# Orca Development Environment

Setup details beyond [`CONTRIBUTING.md`](../.github/CONTRIBUTING.md).

## Prerequisites

Install Node 24 (24.16.0 or later), the pnpm version in `packageManager` in [`package.json`](../package.json), and the Bun version in [`config/.bun-version`](../config/.bun-version).

The server, its workers, and its packaged dependencies target Node 24. Older builds of `node:sqlite` truncate saved operation keys at the first NUL. If you run the server with your own Node executable, use 24.16.0 or later in the 24.x line, or 26.1.0 or newer.

The launcher (`src/main/orcad/launcher.cjs`) ships as written, without bundling, because old service commands start it with whatever Node the host has, from 18 up. It hands off to bundled Node 24 before loading server code. WSL guest programs that can run on the user's own Node, and host discovery, retain their Node 18 minimum. Keep Node 24 APIs and server imports out of these host compatibility paths.

`corepack enable` needs Corepack 0.34.5 or newer (`npm install -g corepack@latest`). On Windows it fails with `EPERM` outside an elevated shell when Node is in `C:\Program Files\nodejs`; run `npm install -g pnpm@<that version>` instead.

`pnpm install` compiles native modules such as `node-pty`, so a fresh machine also needs:

- **macOS**: Xcode Command Line Tools (`xcode-select --install`).
- **Windows**: Python 3 and Visual Studio Build Tools with the "Desktop development with C++" workload.
- **Linux**: a C++ toolchain, Python 3, Electron's libraries, and `xvfb` (used by `*.electron.test.ts` when `DISPLAY` is unset). On Ubuntu 24.04+ and Debian 13+ (older releases name the last package `libasound2`):

  ```bash
  sudo apt-get update && sudo apt-get install -y build-essential python3 xvfb libgtk-3-0 libnss3 libgbm1 libasound2t64
  ```

  On openSUSE:

  ```bash
  sudo zypper install -y gcc gcc-c++ make python3 xorg-x11-server-Xvfb xvfb-run libgtk-3-0 mozilla-nss libgbm1 libasound2
  ```

  On Arch:

  ```bash
  sudo pacman -S --needed base-devel python xorg-server-xvfb gtk3 nss mesa alsa-lib
  ```

  On openSUSE Leap 15 / SLES 15 (where default `gcc-c++` is GCC 7, too old for Node 24's C++20 requirement), also install `gcc13 gcc13-c++` (or newer) and export the matching compiler variables (for example `export CC=gcc-13 CXX=g++-13`) before running `pnpm install`, `pnpm test`, and `pnpm dev`.

Re-run `pnpm -C mobile install --frozen-lockfile` whenever `mobile/pnpm-lock.yaml` changes.

## Dev Profiles and Parallel Instances

`pnpm dev` in a linked Git worktree uses its own profile, renderer port (from 15200), and CDP port (from 9333), so worktrees run side by side. The main checkout uses the shared `orca-dev` profile. The chosen profile and ports are printed on an `ORCA_DEV_INSTANCE` line and written to `out/dev-instance.json`.

| Option                                                                  | Effect                                                     |
| ----------------------------------------------------------------------- | ---------------------------------------------------------- |
| `pnpm dev --shared-profile` or `ORCA_DEV_PROFILE=shared`                | Use the shared `orca-dev` profile                          |
| `pnpm dev --worktree-profile` or `ORCA_DEV_PROFILE=worktree`            | Use a per-worktree profile, including in the main checkout |
| `ORCA_DEV_USER_DATA_PATH=<dir>`                                         | Use an explicit profile directory                          |
| `REMOTE_DEBUGGING_PORT=<port>`, `ORCA_DEV_RENDERER_PORT=<port>`         | Pin a port                                                 |
| `pnpm dev --seed-profile[=<dir>]` or `ORCA_DEV_SEED_PROFILE=<dir or 1>` | Seed an empty profile on first launch                      |

After a worktree is removed and no process still uses its profile, a later `pnpm dev` can automatically delete that profile and its saved state. Back up any state you need before removing the worktree; the `userData` field in `ORCA_DEV_INSTANCE` or `out/dev-instance.json` gives the profile directory.

Seeding copies projects, workspaces, settings, SSH targets, and the Orca account session from another profile (default `orca-dev`, else the installed app's). Seed from `orca-dev` if you need to stay signed in: dev builds cannot decrypt secrets the installed app encrypted.

```bash
pnpm dev:seed-profile [--from=<profile dir>] [--to=<profile dir>] [--reset]
pnpm dev:fresh [--keep] [--seed-from[=<profile dir>]]   # temporary profile, removed on exit
```

## Installs and Builds

- After `pnpm build:cli`, `orca-dev` is the CLI of a dev build; `node config/scripts/development/launch/orca-dev.mjs` runs the one of this worktree without the global link. Plain `orca` reaches the installed app.
- Local installs use pnpm's global virtual store (`~/pnpm/store`) shared by all worktrees. Do not keep a `node_modules` in your home directory: it hides missing-dependency bugs. Set `ORCA_PNPM_GLOBAL_VIRTUAL_STORE=0` in your shell to opt out.
- Before a cross-architecture build (including `pnpm build:mac`, which builds x64 and arm64), run `pnpm install:release`.
- On macOS, `pnpm build` and `pnpm build:native` build universal (arm64 + x86_64) Swift helpers, which need full Xcode. If the Command Line Tools are the active developer directory, run `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer pnpm build` or `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.
- On Linux, `pnpm build`, `pnpm build:native`, and packaging need a running Docker daemon for the clipboard helper. For native Wayland development, run `pnpm build:native` before `pnpm dev`. See the [clipboard build guide](../native/wayland-clipboard/README.md#building-and-testing).

## Scripts You Will Use

Run these from the repository root. Scripts for the phone app are in [`mobile/README.md`](../mobile/README.md).

| Script                                       | Use it to                                                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                   | Run the desktop app from source                                                                                            |
| `pnpm dev:web`                               | Serve the web client's UI                                                                                                  |
| `pnpm dev:fixtures`                          | Browse [component fixtures](./agents-md-refs/component-fixtures.md) in a browser                                           |
| `pnpm fixtures:shot <id>`                    | Screenshot one fixture without starting the app                                                                            |
| `pnpm test <file> --maxWorkers=2`            | Run one test file                                                                                                          |
| `pnpm test:changed <dir> --maxWorkers=2`     | Run the tests your uncommitted changes affect                                                                              |
| `pnpm tc:node`, `pnpm tc:web`, `pnpm tc:cli` | Typecheck main and shared code, the renderer, or the CLI                                                                   |
| `pnpm check:changed`                         | Run every check your changes need, once, right before pushing                                                              |
| `pnpm check:ratchets`                        | Run the checks whose lists may only shrink ([how to prune one](../config/scripts/static-analysis/README.md#run-and-prune)) |
| `pnpm generate:rpc-params-catalog`           | Update the generated catalog after adding an RPC method or changing its schema                                             |
| `pnpm generate:bundled-skill-guides`         | Update the generated guides after editing `src/cli/skills/guides/` or `stubs/`                                             |
| `pnpm generate:skill-bundle-manifest`        | Update the skill manifest when a file in `skills/` changed                                                                 |
| `pnpm sync:localization-catalog`             | Add new desktop UI text to `en.json`                                                                                       |
| `pnpm sync:mobile-localization`              | Add new phone UI text to its `en.json`                                                                                     |
| `pnpm build:cli`                             | Build the CLI of this checkout                                                                                             |
| `pnpm build:mobile-web`                      | Build the workspace pages the desktop serves to phones                                                                     |

## Native Ulanzi D200

Open **Settings → Integrations → Ulanzi D200 → Connect D200** in the main desktop window. Connect just one D200 with no other controller software in use. Orca uses Chromium's existing HID access controls and the unit's non-keyboard control interface. Linux needs read/write permission on that interface from the OS; Orca does not change udev, start a service, or install vendor software. Keep it off if the OS or device firmware is incompatible.

`2_2` advances Decisions → Operations → Fleet → Decisions. `4_1` returns to Decisions. Both keys also leave the inbox or an item review, canceling any pending confirmation. Coordinates are zero-based `column_row`. **Review in Orca** opens a numbered list of current items; `1_1` pages through the list when needed. Pick an item to open its exact request in Orca. The Needs you count excludes snoozed items and includes items without a question; the review list can also open an in-progress item with an unanswered question. A partial count or list excludes hosts that did not answer.

On a supported, focused desktop, open the item and choose **Review options with D200**. A compatible paired host must admit the existing owner desktop route; a mismatched account is refused. The dialog names the host, bot, item, chat, question and exact answer. The host verifies the paired device and that the reviewed answer is still current, but it cannot attest that the display computer ran Touch ID. Teammates' items, images, sibling-chat questions, older hosts and backend-owned display desktops use the normal reply controls.

The deck shows numbered options, not question or customer text. `1_1` pages options and `1_2` changes questions, clearing any selection. `0_2` requests confirmation but cannot record an answer. Changing a choice requires a fresh request. Inspect the draft in Orca, then click **Verify and record answer**. macOS uses Touch ID when enrolled; a rejected or unavailable enrolled Touch ID does not fall back. Windows and Macs verified to have no enrollment use a native Cancel-default dialog. Linux does not enable deck-assisted answers because session-lock detection is not authoritative. If Orca cannot verify the receipt, check Activity before retrying.

Disconnecting ends the approval and revokes the device lease. Reconnect the device, then choose **Reconnect D200** to reauthorize and refresh. After lock or suspend, connect again from Settings. A USB serial and input report do not establish the owner's identity.

A Mac desktop used as a telemetry source must run with the main-process desktop core. If `ORCA_DESKTOP_CORE_OWNER=backend` is set or the profile has opted into the backend core, the deck cannot read that source; it shows telemetry as unavailable without using local fallback. This does not affect local file readings on the deck's own profile.

Locking or suspending a source desktop, or starting its screen saver on macOS, stops its readings at once, and the deck shows that the host is locked or asleep. Once the operating system reports the screen open again, a session that was already sharing resumes after the source checks its consent and takes new readings. It checks on unlock, on wake, when the macOS screen saver stops, and when its telemetry file is next written. Orca gets no event on Windows when a screen saver ends without locking, so that source waits for one of the others. A session that starts while the source is locked, or that ends for any other reason, including a dropped connection, needs the deck to be turned off and connected again. Neither step affects an item review. On a packaged Mac, `orca serve` runs in the desktop app and follows the same lock rules, unless it was started with `ORCA_SERVE_RUNTIME=orcad`.

Keep these optional files in the active Orca profile directory, outside the repository. On Unix, grant only the owner access (e.g. `0600`). Do not include credentials, customer data or arbitrary commands/URLs.

- `control-deck.json`: `botIds` is an ordered array of one or two distinct Orca bot IDs, each 1–160 characters. IDs resolve against the local and permitted paired host catalogs. An unavailable or ambiguous ID is never guessed. `layout` is an array of exactly three arrays of up to eleven unique field names, placed row-first across the non-navigation keys. See `DEFAULT_DECK_LAYOUT` in [`control-deck-contract.ts`](../src/shared/control-deck/control-deck-contract.ts). Configuration changes apply on the next opt-in.
- `control-deck-telemetry.json`: at most 8192 bytes of UTF-8 JSON. Use an atomic rename from a private temporary file in the same directory. `counts` allows `csAttention`, `inquiries`, `stockExposure`, `soldOut`, `settlements`, `cancellations`, `returns`, `priceAttention`, and `activeWorkers` (integers from 0 to 999,999,999). `statuses` allows `phone1`–`phone4`, `messenger`, and `fleet` (`online`, `offline`, or `attention`). Orca neither queries those services nor infers health from pairing. Native worker inventory takes precedence when available, and only describes the source runtime's local worker resources.
- To use a source on another machine, set `"telemetryFrom":"<saved environment UUID>"` in the deck profile's `control-deck.json`; on the source set `"telemetryShareWith":["<deck client's paired device UUID>"]` (up to eight distinct IDs). These are different IDs assigned by the existing Orca pairing. Connect D200 to begin; this does not create or change any pairing. Changing either config revokes the open feed; reconnect explicitly to read the new settings. A disconnect, unsupported peer, or revoked share never falls back to local readings. Paired telemetry is unavailable on Linux desktop and from a backend-owned desktop source where the feature cannot bind to the desktop lock. A standalone headless source has no desktop lock; it can share with an opted-in supported desktop.
- Load and RAM show the machine named on the tiles. With two configured bots on different hosts, press a load or RAM key to switch between their hosts. A paired runtime that does not support these readings shows Unavailable; Orca does not substitute the desktop's readings. The deck's protocol keepalive does not fetch bot or telemetry data. Motion applies to the Settings preview, not to USB animations.
- V2 is a complete snapshot: `{"version":2,"revision":42,"counts":{"inquiries":{"value":0,"observedAt":1700000180000,"expiresAt":1700000240000}},"statuses":{}}`. `revision` is a positive safe integer that strictly increases across writes (persist it across producer restarts). Each observation uses positive safe integer Unix epoch milliseconds and its own explicit validity window, at most 900 seconds. Carry unchanged observations unchanged, omit unobserved fields, and never restamp or extend a carried reading. Readings up to five seconds ahead are withheld until due and expire at their original deadline; farther ahead is invalid. Zero and offline are valid results, not missing readings. The legacy format with shared top-level `observedAt` and `expiresAt` and plain values still works with its five-minute limit and timestamp ordering.

The HID adapter was implemented from the observed wire format in [ulanzi-linux](https://github.com/marcelobrake/ulanzi-linux/blob/0156377f083e306df4c3d6f84d7234f6f7be4775/docs/protocol.md) and [DeckBridge](https://github.com/lukasMega/DeckBridge/tree/839cec696755051ad6713245531e52f3b9c4a4ed/src/ts/src/devices/ulanzi) (MIT). No code or assets from the Apache-2.0 [UlanziDeck Plugin SDK](https://github.com/UlanziTechnology/UlanziDeckPlugin-SDK) or [plugin-common-node](https://github.com/UlanziTechnology/plugin-common-node) are bundled. D200X is not supported; compatibility with physical D200 firmware is not established by desktop simulation.

## Troubleshooting

- Main-process source maps are off in local builds and `pnpm dev` to save disk space and build time; set `ORCA_DEV_MAIN_SOURCEMAPS=1` (or `ORCA_MAIN_SOURCEMAPS=1` for `pnpm build`) when you need them.
- Renderer misbehaving in dev: set `ORCA_DEV_BUNDLED=0` to turn off bundled dev mode, and report it.
- Test passes alone but fails after others: add `// @orca-isolated-worker` to the file; `ORCA_VITEST_ISOLATE_EVERY_FILE=1` isolates every file to confirm a leak. Windows always isolates every file, because native addons kept across files corrupt the heap.
- Slow typechecks: where supported, `pnpm tc` keeps incremental caches in `.cache/typecheck/`; delete it to force a fresh check.
