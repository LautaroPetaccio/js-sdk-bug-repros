# custom events over the message cap (auth server)

Repro for [decentraland/dcl-one#3970](https://github.com/decentraland/dcl-one/pull/3970): a custom
event (`room.send` / `room.onMessage` from `@dcl/sdk/network`) larger than the engine's cap on one
scene message never arrives. The engine refuses any binary scene message over 13,269 bytes, and
`room.send` handed every event to it whole, so an event of about 13 KiB or more was dropped in both
directions. The PR splits such events into fragments that each fit and rebuilds them on arrival.

The engine-side companion is [dcl-one#3979](https://github.com/decentraland/dcl-one/pull/3979): an
engine without it also loses the rest of the tick's messages along with the refused one. This scene
sends each event in a tick of its own, so it measures the size cap alone either way.

## What it does

The scene has `"authoritativeMultiplayer": true`, so a headless engine runs it as the server and
your explorer runs it as a client. The client sends one custom event of each size, a second apart:

| Size | Why |
| --- | --- |
| 4 KiB, 12 KiB | well under the cap |
| 13,205 B | the largest payload here that still fits in one message |
| 16 KiB | the first over the cap |
| 64 KiB | several fragments |
| 128 KiB | 128 KiB less 64 bytes, so the encoded event stays within the SDK's 128 KiB limit |

1. **client -> server:** the server checks each event's length and FNV-1a checksum and publishes
   what arrived as synced state, keyed by your address.
2. **server -> client:** the client then asks for the same sizes back, and the server sends them to
   it, one a second. The client checks them the same way.

The board shows each size in both directions as `intact`, `lost`, `corrupt: ...` (wrong length or
checksum) or `refused: ...` (`room.send` rejected it). Every arrival and every change of verdict is
also logged, prefixed `[custom-event-size-cap-authserver]`, on the side that checked it.

One player is enough. A run takes about 30 seconds.

## Verdict

- `FIXED: all 6 sizes (4 KiB to 128 KiB) arrived intact both ways`
- `BUG REPRODUCED: not intact client -> server: <sizes>; server -> client: <sizes>` when any size,
  in either direction, did not arrive intact.
- `WAITING: ...` while the server has not published its state yet, or while the run is in progress.

## Running it

```
npm install
npm start
```

`npm start` runs the preview, an explorer and a local authoritative server.

The scene pins `@dcl/sdk`, `@dcl/ecs` and `@dcl/js-runtime` at
`7.34.1-45870774320.commit-456d0c1`, the same `auth-server` build as `multiplayer-feature-matrix`,
which shows the bug. To try the fix, install the PR's preview build and run again:

```
npm run use:pr
npm start
```

`npm run use:base` goes back to the pinned build.

The fix is in the SDK and both sides run the scene's own bundle, so the server and the client both
get it from the build the scene was deployed with.

To run on a world:

1. Add your world to `scene.json`, locally, and do not commit it:

   ```json
   "worldConfiguration": { "name": "<your-world>.dcl.eth" }
   ```

2. Deploy, and sign when the browser opens:

   ```
   npm run deploy -- --target-content https://dcl.dev/worlds-content-server
   ```

3. Enter the world with a Bevy explorer pointed at dcl.dev and stand in front of the board.

## Expected output

Before the fix (the pinned build), every size from 16 KiB up is lost, both ways:

```
BUG REPRODUCED: not intact client -> server: 16 KiB, 64 KiB, 128 KiB; server -> client: 16 KiB, 64 KiB, 128 KiB
4 KiB: intact | intact
12 KiB: intact | intact
13,205 B: intact | intact
16 KiB: lost | lost
64 KiB: lost | lost
128 KiB: lost | lost
```

After the fix (`npm run use:pr`), every size arrives:

```
FIXED: all 6 sizes (4 KiB to 128 KiB) arrived intact both ways
```
