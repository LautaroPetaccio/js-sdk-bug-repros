# one refused message takes the rest of its tick with it

Reproduction scene for [dcl-one#3979](https://github.com/decentraland/dcl-one/pull/3979), on an
authoritative multiplayer world (`"authoritativeMultiplayer": true`): a headless engine runs the scene
as the server, and each player's Bevy explorer runs it as a client.

## The bug

Once per tick, the SDK's sync transport hands every queued message bus message to `sendBinary` in one
batch: room messages, CRDT updates, state answers. The explorer sends that batch one message at a
time and stopped at the first one it refused:

- a message over the 13,269-byte limit of a binary message, or
- a message past the 512 sends a scene may make in one tick.

Every message after the refused one was lost, the tick's receive was skipped, and the rejection
escaped into `engine.update`, so the rest of that tick's transports never ran. With the fix only the
refused message is dropped, and counted.

The oversized message itself is missing on both builds: the limit is unchanged. Messages past the
512th are dropped on both builds too. What differs is everything else in that tick.

## What the scene does

Each side counts its ticks and adds a transport after the SDK's network transport, which only notes
that it ran. If the network transport throws, it does not run that tick. That is how a side tells
whether its own burst tick was cut short.

Once the room is ready, the player:

1. sends 40 numbered room messages in one tick, #20 padded to 16 KiB;
2. asks the server to do the same towards it, and then to send 600 messages in one tick;
3. sends 600 numbered messages in one tick itself.

The receiver of each burst records which numbers arrived; the sender of each burst records whether
that tick ran to the end. The server publishes what it received and how its own ticks ended as synced
state. Lost control messages are asked for again, so a dropped report only delays the verdict.

The board in front of the spawn point shows six checks and the verdict. It is also logged once on the
console, prefixed `[oversized-message-drops-tick-authserver]`.

One player is enough. Run it with one player at a time: the server keeps one report.

The verdict only means something when both ends run the Bevy engine: the server's headless engine and
a Bevy explorer. Another explorer may enforce other limits, or none.

## Running it

```
npm install
npm start
```

### On a world

1. Add your world to `scene.json`, locally, and do not commit it:

   ```json
   "worldConfiguration": { "name": "<your-world>.dcl.eth" }
   ```

2. Deploy, and sign when the browser opens:

   ```
   npm run deploy -- --target-content https://dcl.dev/worlds-content-server
   ```

3. Enter the world with a Bevy explorer and wait about 20 seconds.

## Expected output

The sender's build decides each direction: the player's explorer the three `player -> server`
checks, the server's engine the three `server -> player` ones. With both ends before the fix (`main`
of dcl-one before #3979), all six fail:

```
BUG REPRODUCED: 6 of 6 checks show a refused message taking more of its tick with it
XX player -> server, 40 messages with #20 at 16 KiB: 20 of 39 small ones arrived; missing 21, 22, 23 … 39 (19); #20 dropped
XX player -> server, the oversized message's tick: was cut short
XX player -> server, 600 sends in one tick: 512 of 600 arrived; the sender's tick was cut short
XX server -> player, 40 messages with #20 at 16 KiB: 20 of 39 small ones arrived; missing 21, 22, 23 … 39 (19); #20 dropped
XX server -> player, the oversized message's tick: was cut short
XX server -> player, 600 sends in one tick: 512 of 600 arrived; the sender's tick was cut short
```

With only one end fixed, the other end's three checks fail.

With the fix:

```
FIXED: 6 of 6 checks pass, only the oversized and over-budget messages were dropped
ok player -> server, 40 messages with #20 at 16 KiB: 39 of 39 small ones arrived; #20 dropped
ok player -> server, the oversized message's tick: ran to the end
ok player -> server, 600 sends in one tick: 512 of 600 arrived; the sender's tick ran to the end
ok server -> player, 40 messages with #20 at 16 KiB: 39 of 39 small ones arrived; #20 dropped
ok server -> player, the oversized message's tick: ran to the end
ok server -> player, 600 sends in one tick: 512 of 600 arrived; the sender's tick ran to the end
```

The count of the 600 that arrive can be a little under 512: other messages queued in the same tick,
such as CRDT updates, share the budget. A build that splits large messages arrives at `#20 arrived`.
