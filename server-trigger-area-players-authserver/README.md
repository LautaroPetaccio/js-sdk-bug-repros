# does a trigger area on the authoritative server see players?

A green box in the middle of the parcel is a trigger area. Its enter and exit events are handled on
the authoritative server: the server keeps the list of players inside and counts the enters and
exits, and publishes them as synced state. A player walks in and out of the zone and compares what
the server saw with where it stood.

Fixed by [decentraland/dcl-one#3980](https://github.com/decentraland/dcl-one/pull/3980). The headless
engine that serves `authoritativeMultiplayer` scenes never gave players a collider, so its trigger
areas never saw anyone: the server got no enter or exit event, whatever the players did.

One player is enough.

## Running it

```
npm install
npm start
```

`npm start` runs the preview with a local authoritative server, which is not the engine the bug is in.
To see it, deploy to a world served by the headless engine and walk in with the Bevy explorer:

1. Add your world to `scene.json`, locally, and do not commit it:

   ```json
   "worldConfiguration": { "name": "<your-world>.dcl.eth" }
   ```

2. Deploy:

   ```
   npm run deploy -- --target-content https://dcl.dev/worlds-content-server
   ```

3. Walk into the green zone, wait for the board, then walk out, a metre past its edge so the avatar's
   collider is out too.

## What it shows

The board above the zone, and the console, prefixed `[server-trigger-area-players-authserver]`,
give the verdict, followed by the server's counts and its own verdict. The server also sees every
player's position, so it reports the bug by itself when a player stands in the zone and no enter
arrives (`npm run server-logs` shows its side).

Before the fix:

```
BUG REPRODUCED: you have stood in the zone 5 s and the server got no enter event for you
server: enters 0, exits 0, inside []
BUG REPRODUCED: 0x1234..abcd has stood in the zone 5 s by its position here and the trigger area reported no enter (enters 0)
```

After the fix:

```
FIXED: the server saw you enter and leave (enters 1, exits 1)
server: enters 1, exits 1, inside []
FIXED: the trigger area reported players entering and leaving (enters 1, exits 1)
```

Until then it says what it needs: `WAITING: walk into the green zone`, then
`WAITING: ... now walk out of the zone`.
