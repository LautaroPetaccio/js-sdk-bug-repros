# worlds scene host hardening

Harness for [decentraland/dcl-one#4025](https://github.com/decentraland/dcl-one/pull/4025), which
hardens the worlds **scene host** (`services/catalyst/worlds/src/scene_state/`) — the server-side
half of an authoritative SDK7 scene — against clients and scenes that exhaust entity slots, graft
onto other players' future entities, seed renderer-local state, or stretch the per-tick JS budget.

This is not a `@dcl/sdk` bug, so it drives the dcl-one scene host directly and reports on the host a
node runs, not on an SDK version. The host runs a scene's code in its own V8 isolate and speaks its
own `/ws/{scene}` socket, so the harness has two halves:

- **`scene/game.js`** — the scene the host runs. A raw CommonJS scene (no `@dcl/sdk`: the host calls
  `module.exports.onStart` / `onUpdate` and provides `registerScene`, `setImmediate` and the
  `~system` modules, which is the contract the host's own tests use). It authors the three checks a
  scene can drive and relays each client's CRDT to the others, the way a scene-state-server scene
  does, so the peer can observe.
- **`peer/peer.mjs`** — a Node client that joins the host's `/ws/{scene}` socket as throwaway
  wallets, prints the scene's report, then drives the two checks only a **client** can author:
  bricking an entity-number generation, and pre-grafting a Transform onto an unoccupied client slot.

## The six limits, and who authors each

| # | Limit (PR section) | Authored by | Checked in |
| --- | --- | --- | --- |
| 1 | Static `main.crdt` cannot seed entities below `RENDERER_LOCAL_ENTITIES` (406) | the scene's `main.crdt` | `scene/game.js` |
| 2 | `getHeaders` signs at most 32 calls per tick | scene JS | `scene/game.js` |
| 3 | The loop tick's phases share one `js_tick_budget_ms` | scene JS | `scene/game.js` |
| 4 | A client cannot brick an entity number (generation `u16::MAX`, or leaping past the 256 lead) | a peer | `peer/peer.mjs` |
| 5 | A client cannot pre-graft a Transform onto a client slot nobody holds yet | a peer | `peer/peer.mjs` |
| 6 | `getHeaders` never signs with an expired delegation | — | not reachable |

Two of the PR's changes are not reproduced here, on purpose:

- **Command-drain cap** (256 commands / 10 ms per tick): a throughput bound with no observable
  verdict from a scene or a single peer — a slow drain is slow, not wrong — so a check would be a
  timing guess, not a reproduction.
- **Expired delegation** (row 6): the host mints the storage delegation and holds the only key; a
  scene can neither read it nor age it, so nothing a scene or peer sends can make it expired. The
  PR's test `get_headers_does_not_sign_with_an_expired_delegation` is the only way to exercise it.

## The three scene-authored checks (`scene/game.js`)

- **Static `main.crdt`.** `scripts/write-main-crdt.mjs` writes a `main.crdt` that puts a `Marker` on
  entities 0 (ROOT), 1 (PLAYER), 405 (the last renderer-local number) and 600 (a server-band
  control). `onStart` reads `crdtGetState` and reports which of those the host seeded into the server
  engine. **BUG REPRODUCED** if any of 0/1/405 is present (with 600); **FIXED** if only 600 is.
- **`getHeaders` per tick.** The scene fires 40 `getHeaders` calls at the host's storage origin in
  one tick and counts how many came back signed. **BUG REPRODUCED** if all 40 are signed; **FIXED**
  if exactly 32 are; **NOT MEASURABLE** if 0 are — the node signs nothing for this origin (point
  `STORAGE_URL` at its `SCENE_HOST_STORAGE_URL` and give the scene a signing delegation).
- **Shared tick budget.** When the peer asks, the scene spins 150 ms in `onUpdate` and queues a
  `setImmediate` that spins another 150 ms — each under the 250 ms default, the sum over it.
  **BUG REPRODUCED** if the scene keeps running afterwards; **FIXED** if the host logs
  `tick exceeded wall-clock budget` and stops the scene (the peer sees the report freeze at the
  spike tick, and usually the socket close). The scene arms on one tick and overruns on the next, so
  the "armed" report reaches the peer before the host drops the fatal tick.

## The two client-authored checks (`peer/peer.mjs`)

The peer connects fresh random wallets: an `observer` that watches, an `attacker`, an `heir` that
reuses the attacker's slot after it leaves, and a `witness` that reads the final engine state.

- **Generation brick.** The attacker (slot 0, `[1024, 1536)`) deletes 1024 at generation 65535, puts
  a component on 1025 at 65535, and deletes 1026 at generation 257 (one past the 256 lead). It
  leaves; the heir reuses slot 0 and writes to 1024/1025/1026 at generation 0. Whether a number is
  usable shows in the **engine**, not the relay — a dead write still passes server authority and is
  relayed, but the engine ignores it — so the peer reads a fresh `witness`'s Init snapshot.
  **BUG REPRODUCED** if the heir's writes are ignored (the numbers are bricked for good);
  **FIXED** if all three land.
- **Transform pre-graft.** The heir parents one entity to the first number of a client slot nobody
  holds yet, and a control entity to ROOT. The host filters a foreign graft at ingestion, so this
  one shows in the relay. **BUG REPRODUCED** if the observer sees the graft relayed; **FIXED** if
  only the control is.

## Running it

The host runs this scene only on a dcl-one node with the scene host enabled
(`SCENE_HOST_ENABLED=true`) and its JS runtime on.

```bash
npm install
npm run build                                    # writes bin/index.js and main.crdt
npm run peer -- ws://127.0.0.1:<port>/ws/<scene> # e.g. /ws/<name>.dcl.eth, or /ws/localScene
```

Deploy its `bin/index.js` + `main.crdt` + `scene.json` as the node's active scene for a world (set
`worldConfiguration.name` in `scene.json`), or point the node's `SCENE_HOST_LOCAL_SCENE_PATH` at the
built `bin/index.js` (served as `localScene` — note that path carries no `main.crdt`, so check 1
reads `NOT MEASURABLE` there).

The peer prints one line per check and a roll-up; point the node at the PR build and each `BUG
REPRODUCED` flips to `FIXED`. Run it only against a node you operate: its two checks write
deliberately malformed CRDT to the scene.

Requires Node >= 20. The peer uses `@dcl/ecs` (component ids) and `ethers` (to sign the `/ws` auth
frame); `@dcl/sdk` is kept only for `sdk-commands deploy`.

## Verified

Checks 1, 3, 4 and 5 were driven through the actual scene host (`spawn()` with this bundle and
`main.crdt`, clients simulated over the `ClientOpen`/`ClientCrdt` commands) on the PR's base
(`c74460a4d2`) and head (`agent-one/7237036f`): each reproduces on the base and flips on the head —
static `main.crdt` seeds `0,1,405,600` → `600`; the bricked numbers go from unusable to usable; the
graft goes from relayed to dropped (control kept); the scene goes from surviving the spike to
stopped. Check 2 (`getHeaders` cap) needs a storage delegation the headless host does not mint and
is covered by the PR's own `get_headers_signs_at_most_32_calls_per_tick`.
