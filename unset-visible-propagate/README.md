# unset visible with propagateToChildren

Reproduction scene for [dcl-one#3981](https://github.com/decentraland/dcl-one/pull/3981) (commit
`c5555ae9e8`, _treat an unset visible as visible_).

A `VisibilityComponent` that sets only `propagateToChildren` leaves `visible` unset. The protocol
default for an unset `visible` is `true`, and the SDK writes nothing for it on the wire. The Bevy
Explorer read the field with prost's `visible()`, which returns `false` for an unset field, so the
entity was hidden, and with `propagateToChildren` its children were hidden along with it.

## What the scene does

`src/index.ts` places three boxes facing the spawn point:

- a gray **reference** box with no `VisibilityComponent`, drawn by every build, so a frame shows
  the scene loaded;
- a green **parent** box with `VisibilityComponent.create(parent, { propagateToChildren: true })`;
- a yellow **child** box parented to it, with no `VisibilityComponent` of its own.

Labels above the boxes name them; they are separate entities, so the bug never hides them. The
console logs the parent's component as the scene holds it (`{"propagateToChildren":true}`).

## Run it

```bash
npm install
npm start
```

## What to look for

From the spawn point, all three boxes must be visible: gray on the left, green on the right with
yellow on top of it.

| Explorer | Result |
| --- | --- |
| dcl-one `main` at `0752dff573` | Only the gray box. The green parent and the yellow child are hidden; the preview panel's Visible Mesh Count reads 1. |
| dcl-one #3981 at `4d72c41ce8` | All three boxes; Visible Mesh Count reads 3. |

![before](screenshots/before.png)

![after](screenshots/after.png)

`screenshots/` holds a frame from each build of the desktop Explorer (macOS, dev profile), served
by `sdk-commands start` and started with `--preview` as a guest, taken through the loopback console:
`/photo_mode --position 7.5 2 1.5 --look-at 7.5 1.8 9 --fov 60`, then `/screenshot --world-only`.
