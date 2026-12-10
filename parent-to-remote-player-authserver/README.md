# entity parented to another player follows that player

A scene can parent an entity to a player's entity with `Transform.parent`. For the local player
(`engine.PlayerEntity`) the box follows. For **another** player the explorer never linked the
scene's entity for that player to the player, so the box sits at the scene origin instead, on every
client and on the authoritative server alike.

Fix: [decentraland/dcl-one#3981](https://github.com/decentraland/dcl-one/pull/3981).

## What it does

**Needs two players.** The scene runs with `"authoritativeMultiplayer": true`, so a headless engine
runs it as the server and each explorer runs it as a client.

- Each client parents a green box, 2.6 m up, to every **other** player's entity.
- The server parents a box the same way to every player (the server has no player of its own). Its
  boxes are not synced, so clients do not see them.
- Every half second each side casts a ray straight down over each of those players, on a collision
  layer only its own boxes use. A hit is the box over the player, and the side reports the distance
  from the box to the player. A miss is followed by a ray over the scene origin; a hit there is the
  box left behind.
- A box counts as following once its player has walked 2 m from where it was first measured and the
  box is still over them. A player standing within 2 m of the scene origin is not judged.

The server publishes its verdict as synced state. The board at the back of the parcel shows the
overall verdict, this client's and the server's, and every change is logged on the side that saw it,
prefixed `[parent-to-remote-player-authserver]`.

## Running it

```bash
npm install
npm start
```

`npm start` runs the preview with a local authoritative server; open a second explorer window on the
same preview for the second player, then walk both players around.

To run it against a dcl.dev world, add `"worldConfiguration": { "name": "<your-name>.dcl.eth" }` to
`scene.json`, then:

```bash
npm run deploy -- --target-content https://dcl.dev/worlds-content-server
```

`npm run server-logs` tails the server's console.

## Expected output

Before the fix, as soon as the other player is 2 m from the scene origin:

```
entity parented to another player: BUG REPRODUCED
this client (green boxes): BUG REPRODUCED: box at the scene origin, 8.9 m from 0x1234..abcd
server (its boxes are not shown): BUG REPRODUCED: box at the scene origin, 8.9 m from 0x1234..abcd; ...
```

The green box floats over the corner of the parcel at (0, 2.6, 0).

After the fix, once each player has walked 2 m:

```
entity parented to another player: FIXED
this client (green boxes): FIXED: box 2.6 m from 0x1234..abcd after it walked 3.1 m
server (its boxes are not shown): FIXED: box 2.6 m from 0x1234..abcd after it walked 3.1 m; ...
```

With a single player the client reads `WAITING: needs a second player in the scene`.
