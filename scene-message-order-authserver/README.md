# scene messages out of order, both ways (auth server)

Repro for [decentraland/dcl-one#3986](https://github.com/decentraland/dcl-one/pull/3986): scene
messages sent in one tick could arrive in a different order than they were sent, in both directions
between the authoritative server and a client. The explorer created one task per message on its
LiveKit runtime, both to publish and to hand a received message to the scene, and that runtime's
scheduler does not run tasks in the order they were spawned.

## What it does

The scene has `"authoritativeMultiplayer": true`, so a headless engine runs it as the server and
your explorer runs it as a client. The client works through 40 rounds, one after another:

1. **client -> server:** it sends 250 numbered `up` messages in one tick. The server records the
   order they arrive in, judges the burst once all 250 are in (or 2 s after the last one), and
   publishes the result as synced state, keyed by your address.
2. **server -> client:** it asks for a burst, and the server sends 250 numbered `down` messages to
   it in one tick. The client judges them the same way.

Each burst is shown on an in-world board with its count of **inversions**: pairs of messages that
arrived in the opposite order to the one they were sent in. 0 means in order. The board also shows
**late** messages, the ones that arrived after a higher-numbered one, and the first one seen, such
as `128 before 59`. Every judged burst and every change of verdict is logged, prefixed
`[scene-message-order-authserver]`, on the side that judged it.

One player is enough.

### Why 250 per burst

Each scene message is its own LiveKit packet. The explorer drops a sender's packets past 300 in any
one second, so a bigger burst loses messages rather than showing their order. 250 leaves room for
the sender's other traffic, and is well under the 512 sends a scene gets per tick. Each message is
about 230 bytes, far under the 13,269-byte cap on one message. Bursts from one side are at least
2.5 s apart, and the server sends at most one burst per tick.

A burst that loses messages is shown as `received/total` and is not counted as disorder.

## Verdict

- `BUG REPRODUCED: client -> server N of M bursts out of order (X inversions); server -> client ...`
  as soon as any burst, in either direction, has an inversion.
- `FIXED: 20 bursts up and 20 down of 250, all in order` once 20 complete bursts each way have
  arrived with no inversion. The bug is a matter of scheduling, so one clean burst proves nothing.
- `WAITING: ...` until then, with the counts so far, or while the server has not published its
  state yet.

## Running it

```
npm install
npm start
```

`npm start` runs the preview, an explorer and a local authoritative server. The bug lives in the
explorer, so run the scene with a Bevy explorer built from the branch under test.

To run on a world:

1. Add your world to `scene.json`, locally, and do not commit it:

   ```json
   "worldConfiguration": { "name": "<your-world>.dcl.eth" }
   ```

2. Deploy, and sign when the browser opens:

   ```
   npm run deploy -- --target-content https://dcl.dev/worlds-content-server
   ```

3. Enter the world with a Bevy explorer pointed at dcl.dev and stand in front of the board. 40
   rounds take about 5 minutes; the verdict usually settles well before that.

The scene pins `@dcl/sdk`, `@dcl/ecs` and `@dcl/js-runtime` at
`7.34.1-45870774320.commit-456d0c1`, the same `auth-server` build as `multiplayer-feature-matrix`.

## Expected output

Before the fix (explorer and server without #3986), some bursts arrive out of order, typically in
both directions:

```
BUG REPRODUCED: client -> server 3 of 7 bursts out of order (412 inversions); server -> client 2 of 6 bursts out of order (130 inversions)
#5: 250/250, 140 inversions, 70 late (128 before 59)
```

After the fix, every burst arrives in order:

```
FIXED: 20 bursts up and 20 down of 250, all in order
#20: 250/250, in order
```

The numbers above are illustrative; how often a burst is reordered depends on load.
