# does an `AvatarAttach` made by the authoritative server follow the player?

Repro scene for [decentraland/dcl-one#3983](https://github.com/decentraland/dcl-one/pull/3983).

A scene whose `scene.json` sets `"authoritativeMultiplayer": true` runs twice: a headless engine
runs it as the authoritative server, and every player's explorer runs it as a client. Before the
fix, the server engine ignores `AvatarAttach`, so an entity the server attaches to a player never
moves: it stays where the scene put it (the scene origin, for an attachment created with an empty
`Transform`), and anything the server does with it (raycasts, trigger areas, colliders) happens
there instead of on the player.

## What it does

- **Server:** for every player in the scene it creates an anchor entity at (2, 0, 2) with
  `AvatarAttach { avatarId: <player address>, anchorPointId: AAPT_POSITION }` and a 0.5 m box
  collider 3 m over the anchor, on its own collision layer (`CL_CUSTOM1`). Whenever the player has
  stood still for 0.7 s it casts two rays straight down in its own physics: one over the player,
  one over (2, 2), where the scene put the anchor. After the player walks 2 m and stops, it looks
  again. The anchor starts at (2, 0, 2) rather than the origin because scene raycasts only cover
  the scene's own volume, and a ray down the parcel's corner is on its edge.
- **Client (control):** each client attaches a box to itself the same way (no `avatarId`, on
  `CL_CUSTOM2`) and casts over its own position when it stands still, which shows `AvatarAttach`
  working on the client.

### How the server sees where the attached entity is

The server cannot render anything, and reading the attached entity's `Transform` does not tell
where it is: for an entity with `AvatarAttach` the engine writes back a transform *relative to the
player*, and the SDK's world-position helpers compose that with the player's `Transform`. A broken
engine writes nothing back, so the scene reads its own value and the helpers place it relative to
the player too. Neither ever reports the spot where a broken engine actually left the entity.

Physics is what the server engine does have. A raycast is answered from the server engine's own
collider set, where the attached box's collider sits wherever the engine placed the entity. A ray
down over the player that hits the box's layer means the box is over the player; a ray down over
(2, 2) that hits it means the box never left. Scene raycasts also meet colliders the
engine marks as attached (those only stop colliding with the player), so the probe sees the box.

## Running it

```
npm install
npm start
```

`npm start` runs the preview, an explorer and a local authoritative server. One player is enough.

To run it on a deployment, add your world to `scene.json` locally (do not commit it):

```json
"worldConfiguration": { "name": "<your-world>.dcl.eth" }
```

then deploy and sign when the browser opens:

```
npm run deploy -- --target-content https://dcl.dev/worlds-content-server
```

Enter the world with a Bevy explorer pointed at the same deployment, stand still, then walk at
least 2 m and stand still again when the board says so.

The scene pins `@dcl/sdk`, `@dcl/ecs` and `@dcl/js-runtime` at `7.34.1-45870774320.commit-456d0c1`,
the `auth-server` line, like `multiplayer-feature-matrix`. The fix is in the server engine, not the
SDK, so the verdict flips with the engine the deployment runs.

## Expected output

The board in front of the spawn point shows the server's verdict (synced from the server) and the
client's control line. Both are also logged, prefixed `[server-avatar-attach-authserver]`.

Before the fix:

```
server: BUG REPRODUCED
0x1234..abcd: BUG REPRODUCED: attached box not over the player standing at (8.0, 4.0); at (2.0, 2.0), where the scene put it: found
client control: own attached box over me at (8.0, 4.0)
```

After the fix, once the player has walked 2 m:

```
server: FIXED
0x1234..abcd: FIXED: box over the player at (8.0, 4.0) and at (8.1, 7.3)
client control: own attached box over me at (8.1, 7.3)
```

Until then the server line is `WAITING: ...` with what it needs (a player, standing still, a walk
of 2 m, or a step away from (2, 2), where the two probes would hit the same box). With several
players there is one line each, and the headline is `BUG REPRODUCED` if any of them shows the bug.
