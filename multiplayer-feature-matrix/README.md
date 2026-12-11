# which authoritative multiplayer features work on this deployment?

Harness scene for authoritative multiplayer hosting. A scene whose `scene.json` sets
`"authoritativeMultiplayer": true` is run twice: a headless engine runs it as the authoritative
server, in the scene's room, and every player's explorer runs the same bundle as a client. This
scene is deployed to a world, walked into, and answers one question per row: does this feature work
here?

Each side works through its own rows and gives each a verdict, `PASS`, `FAIL`, `PENDING` or `N/A`,
with a short detail. The server publishes its verdicts as synced state, so one player standing in
the scene reads the server's rows next to the client's own. Every verdict is also logged once, on
the side that reached it:

```
[mp-matrix] server PASS    core/service.storage-world - set, get, delete, get in 516 ms
[mp-matrix] server FAIL    canary/collider.model.rescale [colliders] - after scale 2: ...
[mp-matrix] client PASS    core/msg.echo - 5 of 5 answered; round trip ...
```

Like the other harness scenes it prints no `BUG REPRODUCED` / `FIXED` verdict: the thing under test
is a deployment, not an SDK version.

There are two sections. The **feature rows** are what a multiplayer scene needs from the platform.
The **engine canaries** are behaviour of the server engine that a change made for speed could break
without any feature row noticing; each carries, in brackets, the kind of change it guards, so a
failing canary names its suspect.

## Running it

```
npm install
npm start
```

`npm start` runs the preview, an explorer and a local authoritative server. The server's console is
interleaved into the same terminal behind a `[Server]` prefix, so one window shows both sides.

The scene pins `@dcl/sdk`, `@dcl/ecs` and `@dcl/js-runtime` at `7.34.1-45870774320.commit-456d0c1`,
the published `auth-server` dist-tag. The latest release, `7.35.2`, has no `isServer()` and no
`@dcl/sdk/server`, so authoritative multiplayer still only exists on that line; this is its newest
build, and newer than the pin of any other scene here. To try another build, change the three
versions together.

### On a deployment

1. Add your world to `scene.json`, locally, and do not commit it:

   ```json
   "worldConfiguration": { "name": "<your-world>.dcl.eth" }
   ```

2. Deploy to that deployment's worlds content server, and sign when the browser opens:

   ```
   npm install
   npm run deploy -- --target-content https://<deployment>/worlds-content-server
   ```

3. Enter the world with an explorer pointed at the same deployment.

`assets/fidelity-2m.bin` makes the deployment a little over 2 MiB. `.dclignore` keeps `verify/` and
the asset script out of it.

## What to do in-world

The spawn point faces the north wall: client rows on the left, server rows on the right, and a
header with who drew the board, the scene's id and realm, when the server started (so a restarted
server shows), its tick rate and how many players it sees. The engine canaries are on the east wall,
to your right.

Most rows settle on their own within two minutes. Five things need you:

1. **Walk 3 m.** `players.position` on both sides, and `player.cadence` once you have walked for
   four seconds in all; pauses are left out.
2. **Stand still for a second after walking 2 m.** `player.parented` and `player.avatar-attach`
   probe the spot where the server has you.
3. **Step on the blue pad, wait, step off.** `physics.trigger-enter` and `physics.trigger-exit`.
4. **Bring a second player and have them leave**, or leave and come back yourself.
   `players.leave` and `players.departure`. Alone, your own departure can only be shown on
   re-entry, and only if Storage works, since that is where the log survives a server restart.
5. **Click the red box** if you want the memory churn: a load test, so it never runs unasked.

A row that waits for one of these says so and stays `PENDING` without a deadline. Its timeout
starts when the precondition is met: when your client says it walked, or stepped on the pad, or
when a client's messages arrive from a player the server does not list.

## Reading the server's verdicts

- **On the board**, in the server column and the rows marked `S`. Until the server's state arrives
  they read `...  no report from the server yet`.
- **On the client's console**, where each server row is logged again as
  `[mp-matrix] server (seen by client) ...`.
- **In the server's log**, by the prefix `[mp-matrix] server`. Besides one line per verdict, the
  server prints its whole board 90 s and 300 s after starting (`[mp-matrix] server board ...`) and
  one `[mp-matrix] server alive: tick ..., up ... s, ... ticks/s` line a minute, so a stalled or
  restarted server shows in the log with nobody in the scene.

  ```
  npx sdk-commands scene-insights login
  npm run server-logs -- --lines 200 --query "[mp-matrix]"
  npx sdk-commands scene-insights logs --from 1h --query "[mp-matrix] server board"
  ```

  `server-logs` is `sdk-commands scene-insights tail` in this build. It reads the world from
  `scene.json`, and your address has to be allowed to read the scene's logs (the world's owner, a
  deployer, or an address in `logsPermissions`). For a deployment with its own insights service add
  `--target <insights service URL>`, and `--trust-target` when that host is not under
  `decentraland.org` or `decentraland.zone`.

## Feature rows

`C` rows are judged by the client, `S` rows by the server.

| Row | Side | `PASS` means | `FAIL` after |
| --- | --- | --- | --- |
| `server.heartbeat` | C | a heartbeat from the server (tick count, uptime) arrived, by message or in synced state, and keeps arriving | 30 s without one; later, 6 s of silence. A late first heartbeat still passes and says how late |
| `server.state-sync` | C | the SDK received the server's initial state | 30 s |
| `state.publish` | S | `syncEntity` accepted the server's entities: one per row, the status, the roster | 15 s of it throwing |
| `state.entity` | C | the server-created status entity and the orange box it moves exist on this client | 45 s |
| `state.update` | C | the status entity's sequence number changed twice | 45 s |
| `state.motion` | C | the box's Transform took five positions over at least 1 m | 45 s |
| `msg.receive` | S | a message from a client arrived | stays `PENDING` until a client is there |
| `msg.echo` | C | five typed messages were answered; the detail has min / median / max round trip | 15 s |
| `msg.blob-16`, `-1024`, `-12288` | C | the server received the bytes exactly and its echo came back exactly; every size fits under the engine's 13,269 B cap on one message | 15 s, re-sent every 4 s |
| `msg.burst-up` | C | the server counted 50 messages sent in one tick, in order | 15 s |
| `msg.burst-down` | C | 50 messages sent by the server in one tick arrived in order | 15 s |
| `authority.reject` | S | a client's write to the server's value reached `validateBeforeChange`, was refused, and the value is intact | 8 s after a client says it wrote; at once if the value changes |
| `authority.reverted` | C | this client overwrote the value locally and the server's correction put it back | 10 s; the detail says whether the server accepted the write |
| `players.join` | S | the server engine has a `PlayerIdentityData` for a player | 15 s after a client's messages arrive with no player behind them |
| `players.position` | S | the Transform of a player's entity travelled 3 m | 10 s after that client says it walked 3 m |
| `players.leave` | S | a player's identity disappeared, or an earlier server run left a departure in Storage | a player silent for 20 s that is still listed |
| `players.seen` | C | the server's roster lists your address | 20 s after the room is ready |
| `players.position` | C | the roster shows the server saw you walk 3 m | 10 s after you walked 3 m |
| `players.departure` | C | the server's log of the last five departures has an entry | never: needs a second player or a re-entry |
| `physics.trigger-enter`, `-exit` | S | the trigger area over the pad reported the player | 8 s after a client says it stepped on, or off |
| `physics.raycast` | S | a ray hit a box where it is and missed beside it | 5 s of wrong answers |
| `physics.collider-moved` | S | a box moved twice was hit at each place | 3 s per place |
| `service.storage-world` | S | `Storage.set`, `get`, `delete`, `get` round trip | 25 s, or any step answering wrong; the detail has the answer or the error |
| `service.storage-player` | S | the same through `Storage.player`, for an address nobody owns | 25 s |
| `service.env-var` | S | `EnvVar.get('MP_MATRIX_PROBE')` returned a value | never: empty reads as `N/A`, see below |
| `service.fetch` | S | `fetch('https://peer.decentraland.org/about')` answered 2xx | 25 s, a throw, or another status |
| `service.signed-fetch` | S | `signedFetch` to the same URL answered 2xx and `getHeaders` produced an auth chain; the detail names the signer | 25 s or a throw |
| `service.scene-info` | S | `getSceneInformation` returned an id and content | 25 s |
| `service.realm` | S | `getRealm` answered and the server joined the scene room | 60 s outside the room |
| `service.player-latency` | S | `getPlayerLatency` returned a figure for a player | `N/A` on this build |
| `service.server-time` | C | `getServerTime` returned a time | `N/A` on this build |
| `longevity.tick-rate` | S | at least 5 ticks/s and no gap over 1 s in the last 10 s | re-judged every second; flips both ways |

### Rows expected to fail where the platform lacks the service

- **Storage and EnvVar.** The SDK picks the storage host from the realm: the preview server in a
  preview, `storage.decentraland.zone` when the realm's URL contains `.zone`, and
  `storage.decentraland.org` for everything else. On any other deployment these rows therefore ask
  the production service, signed by that deployment's server, and should be expected to fail.
  `players.leave` loses its re-entry path with them.
- **`service.env-var`** is `N/A` unless the variable is set, because `EnvVar.get` returns `''` both
  for an unset variable and for a failed request. To make it decisive:
  `npx sdk-commands storage env set MP_MATRIX_PROBE --value 1` (`--target` picks the storage host).
- **`service.fetch` and `service.signed-fetch`** need outbound HTTPS from the server.
- **`service.player-latency` and `service.server-time`** are looked up at run time and are `N/A`
  here: this build has no server clock. They start judging on a build that has it.
- **There is no credits row.** This build exposes no credits API to a scene.

## Engine canaries

All on the server unless marked `C`.

| Row | Guards | `PASS` means | A `FAIL` suggests |
| --- | --- | --- | --- |
| `host.wasm-instantiate`, `host.wasm-compile` | scene-host event loop | an embedded 41-byte module compiled asynchronously within 5 s and its `add` export works | the scene host's event loop: background tasks of the JavaScript engine are not being run |
| `host.microtasks`, `host.timer` | scene-host event loop | 1000 chained promise reactions and 100 awaits finished; a 0 ms and a 200 ms timer fired | the same loop: promise jobs or timers not being drained |
| `pace.rate` | tick pacing | ten quiet seconds at 5 ticks/s or more with no gap over 1 s; the detail has the count and the largest gap | a throttled or stalling scene tick |
| `pace.dt-drift` | tick pacing | the `dt` values of those ticks add up to the wall-clock time, within 5% | `dt` not matching real time: clamped, fixed, or ticks dropped |
| `pace.engine-info` | tick pacing | `EngineInfo.tickNumber` rose on every tick and `frameNumber` never went back | the engine-to-scene clock: stale or re-sent engine state |
| `pace.timer-1s`, `pace.timer-5s` | tick pacing | the timer fired between 20 ms early and 250 ms late, or later by no more than the largest tick gap while it was armed (up to 1 s) plus 50 ms: timers keep the real clock but run only between ticks. The detail has that gap | timers driven by a clock that does not follow the tick |
| `bridge.readfile-64k`, `-2m` | binary bridge | `readFile` returned the deployed file byte for byte; every byte value is in it, and the checksum matches | the engine-to-scene bridge for binary results |
| `bridge.msg-limit-up`, `-down` (C) | binary bridge | messages of 4, 8 and 12 KiB and 13,205 B, all under the engine's 13,269 B cap, arrived exact; 13 KiB, over it, is expected to be refused; the detail is the largest that arrived, and the room still answered afterwards | damaged bytes: the bridge. A size under the cap not answered, or the room dying after a refused one: the engine or the transport |
| `bridge.oversize-up`, `-down` (C) | binary bridge | a 16 KiB message (over the cap, expected to be refused) and a 256 B one sent in the same tick: the 256 B one arrived exact. Each pair is sent once; the detail says whether the 16 KiB one arrived | an oversized message dropping the rest of its tick |
| `bridge.component-payload` (C) | binary bridge | a synced component holding 6 KiB of bytes and 1216 characters of mixed-width text arrived intact | large component values crossing the bridge or the room |
| `bulk.write-10`, `-500`, `-2000` | many updates in one tick | the server wrote that many component values in one tick without a tick gap over 1 s | the scene-to-engine side of a full tick |
| `bulk.sync-10`, `-500`, `-2000` (C) | many updates in one tick | every one of those values reached this client | updates dropped or cut short when a tick carries many |
| `bulk.raycast-10`, `-500`, `-2000` | many updates in one tick | that many raycasts issued in one tick all came back with the right hit | the engine-to-scene side of a full tick: results dropped or truncated |
| `entities.high-ids` | entity tables | an entity numbered 40000 holds components that read back, before and after the 34 000 entities held to get there were deleted | entity storage sized for small numbers |
| `entities.high-raycast` | entity tables | that entity's collider is hit, before and after the deletions | physics or lookup tables indexed by entity number |
| `entities.high-sync` (C) | entity tables | that entity reached this client | the same, on the path to clients |
| `entities.reuse-clean` | entity tables | a deleted entity's number came back at the next version with no components, the old collider is gone, and the new entity takes a collider of its own | state kept per entity number and not cleared on delete |
| `collider.box.scale1`, `collider.model.scale1` | colliders | a unit cube is hit at its face, by a ray 0.4 m off centre too, and missed 0.6 m off centre | collision shapes at their plain size |
| `collider.box.rescale`, `collider.model.rescale` | colliders | the same three rays at scale 2 and then at scale 0.5 | collision shapes after a rescale: a cached shape kept at the old size |
| `collider.box.instances`, `collider.model.instances` | colliders | 50 instances at scale 0.4 each answer their own ray, and the gap between two is empty | shapes shared between instances at a scale that is not 1 |
| `collider.box.readd`, `collider.model.readd` | colliders | hit; removed, miss; added again, hit | colliders not rebuilt after being removed |
| `collider.model.hide-show` | colliders | hit again once the entity is visible again; the detail says what a ray found while hidden | colliders tied to visibility |
| `collider.box.mask`, `collider.model.mask` | colliders | missed with collision mask 0, hit once the mask is set | mask changes not reaching an existing collider |
| `collider.degenerate` | colliders | with a cylinder of both radii 0 in the scene for 3 s the server kept its rate and a ray past it was answered | degenerate shapes stalling or poisoning the physics step |
| `anim.model-loaded` | animation on the server | the generated model finished loading; the detail lists its nodes and clips | asset loading on the server |
| `anim.collider-moves` | animation on the server | a ray along the path of the model's animated cube saw the hit distance swing across the clip's 2 m, back and forth, over two loops | animations not sampled where nothing draws them, leaving animated colliders at rest |
| `anim.node-transform`, `anim.clip-report` | animation on the server | `N/A`: this build exposes no glTF node transform and no clip state to a scene | |
| `tween.move` | tweens and write conflicts | a 2 s move tween reported progress, completed, and left the Transform at its target | tween results not written back to the scene |
| `tween.texture-move` | tweens and write conflicts | a texture tween reported `TweenState` and the Transform read exactly as written throughout | the engine writing a Transform it has no reason to touch |
| `tween.write-after-end` | tweens and write conflicts | a Transform written after the tween ended is still there 20 ticks later, the Tween still attached | a finished tween still owning the Transform |
| `conflict.raycast-reissue` | tweens and write conflicts | three raycasts issued in turn on one entity (hit, miss, hit from closer) each got their own answer | a result component not replaced when its request is |
| `player.parented` | players and parenting | a box parented to the player's entity is found over the player in two places 2 m apart, and gone from the first | parenting to player entities on the server |
| `player.avatar-attach` | players and parenting | the same for a box under an `AvatarAttach` anchor | avatar attachment on the server |
| `player.cadence` | players and parenting | over 4 s of walking, at least 5 position updates/s and no gap over 500 ms, counted only between updates that covered their time at the player's own pace (0.5 m/s or more, and at least half the median pace counted so far), so pauses and a lost stop packet do not count. The detail names the largest gap's distance and the server's longest tick inside it: a tick about as long as the gap means the server stalled, a short one means updates were missing | player positions batched, throttled or stalled |
| `player.profile` | players and parenting | the player's address and name were on the server within 15 s of its first message | profile data not delivered to the server |
| `media.components` | media components | 5 s after adding `AudioSource`, `AudioStream` and `VideoPlayer` to an entity the tick rate holds and WebAssembly, promises and timers still work | media components costing a headless server something |
| `memory.churn` | memory churn | on request, 100 MiB allocated in ten steps, written, and released, with no tick gap over 1 s | garbage collection or memory limits stalling the tick. `N/A` until the red box is clicked |

The server runs the canaries one at a time, after ten quiet seconds in which the `pace` rows are
measured; the header's `now:` says which is running. A step that never returns is left behind when
its budget runs out (60 s for most), so the rows queued behind it still get their turn. The entity-table rows go last,
because afterwards every new entity reuses a released number at a higher version, which would
otherwise be a second variable in every other row. The whole queue takes about 70 s.

The model is `assets/canary.gltf`: two unit cubes named `*_collider`, the upper one swinging 1 m
either way along z every 2 s. `node assets/make-assets.mjs` writes it, the two `fidelity-*.bin`
files and `src/generated-assets.ts`, which holds their checksums.

## How it was checked

Three ways, in decreasing order of how much of the scene they cover and increasing order of how
real they are.

**`npm run verify`** builds the scene and evaluates `bin/index.js` twice in `vm` contexts, as the
server and as a client, each with its own clock, a scripted engine and a simulated room that only
hands messages over on tick boundaries and refuses one over the 13,269 B cap without dropping the
rest of its tick. A scripted player joins, walks over the pad, clicks the
red box and leaves. It prints both sides' rows and the board as the client drew it, and exits 1 if
a marked row does not pass:

- `+` 45 rows that need only the SDK, the two copies of the scene and the room: roles, synced
  state, messages, authority, the player rows, the host and pacing rows, the bulk and high-entity
  rows, the memory churn.
- `~` 37 rows answered by the stand-in engine (boxes only, no rotation) or the stand-in storage.
  They show that each row asks its question correctly and accepts a right answer. They say nothing
  about a real engine.
- unmarked: `service.fetch` and `service.signed-fetch` (no network there, so they `FAIL`),
  `service.env-var`, the clock rows and the two `anim` rows that are `N/A`, and
  `players.departure`, which needs someone left to read it.

```
OK: all 82 marked rows pass.
```

`NO_HOST_TASKS=1 node verify/out.cjs` is the negative control: the runner then ticks the scene
without ever running its own host tasks. `host.wasm-instantiate`, `host.wasm-compile` and
`media.components` fail, the other 79 marked rows still pass, and it exits 1.

**The local authoritative server**, the one `npm start` spawns, with no explorer attached
(`npx sdk-commands start --no-client --no-watch --no-browser`), 2026-12-05. This is a real engine
answering every server row that needs no player:

```
[mp-matrix] server board (90 s after start): 46 PASS, 0 FAIL, 14 PENDING, 5 N/A
```

The 14 `PENDING` rows are the ones waiting for a client or a player; the 5 `N/A` are the two `anim`
rows, the clock row, the unset environment variable and the memory churn. Storage, `fetch`, signed
fetch, every collider row for both the box and the model, the animated collider (`2.56 to 4.50 m`
against the clip's `2.50 to 4.50`), the tweens, 2000 raycasts in one tick and entity number 40000
all pass there.

**Not checked at all:** any client row against a real explorer, any row that needs a player on a
real engine (join, position, leave, the trigger area, parenting, cadence, profile), and everything
on a deployed hosting backend. Those are what walking into a deployed copy is for.

## Notes

- **glTF axes.** The first version of the model put its animated cube 3 m along +x. The local
  server engine showed it 3 m along -x: the loader mirrors x, as explorers do for a left-handed
  world. The cube is now above the static one and swings both ways, so no row depends on the
  mirroring.
- **The zero-radius cylinder** made the local server engine log a warning on every frame it
  existed, and in one run its rate fell to 25 ticks/s for those 3 s against 30 when quiet. The row
  still passes; its detail carries both rates. The scene removes the collider after 3 s for that
  reason.
- **A new collider takes more than one tick to be hit.** Rays cast in the tick after a collider is
  created or its mask is set miss on the local engine and hit a quarter of a second later, which
  the rows allow for (`settled on try 2`).
- **`readFile` of 2 MiB** took 150 to 370 ms on the local engine and was the largest tick gap of
  the run.
- **Entity numbers are not raised by creating and deleting.** The SDK hands a released number out
  again before it takes a new one, so the scene holds 34 000 entities to reach 40000, one in fifty
  with a Transform so the engine has entities all the way up, and then deletes them.
- **Synced values over 12 KiB are dropped by the SDK**, which is why the server's rows are one
  small synced entity each and the large-component row stops at 6 KiB. Messages have no such cap in
  the SDK, but the engine refuses one binary message over 13,269 B (13 KiB less its own framing),
  counted with the envelope: a blob's envelope is 26 to 29 B, so 13,205 B of payload is the
  ladder's last rung under the cap.
- **16 B cannot hold every byte value.** Payloads of 256 B and more start with 0 to 255; the
  byte schema is signed, so the scene masks each value before comparing.
- **`players.position` trusts the client for when to start the clock**, never for the verdict:
  the verdict is always what the server's own components showed. `player.cadence` uses only the
  server's own position updates.
