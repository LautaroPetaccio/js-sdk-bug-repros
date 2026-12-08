// Every row of the board, on both sides. The order here is the order on the board and in the
// console dump. Both sides build their own rows from this list; the client also uses the server
// entries as placeholders until the server's verdicts arrive.

export type Side = 'client' | 'server'
export type Section = 'core' | 'canary'

/** The kind of engine change a canary row guards: a failing row points at that suspect. */
export type Guard =
  | 'scene-host event loop'
  | 'tick pacing'
  | 'binary bridge'
  | 'many updates in one tick'
  | 'entity tables'
  | 'colliders'
  | 'animation on the server'
  | 'tweens and write conflicts'
  | 'players and parenting'
  | 'media components'
  | 'memory churn'

export type RowDef = { id: string; side: Side; section: Section; title: string; guard?: Guard }

/** Every size fits under the engine's 13,269 B cap on one binary message, envelope included. */
export const BLOB_SIZES = [16, 1024, 12 * 1024] as const
export const BULK_SIZES = [10, 500, 2000] as const

const core = (side: Side, id: string, title: string): RowDef => ({ id, side, section: 'core', title })
const canary = (side: Side, guard: Guard, id: string, title: string): RowDef => ({
  id,
  side,
  section: 'canary',
  guard,
  title
})

export const ROWS: RowDef[] = [
  // 1. Server is running at all
  core('client', 'server.heartbeat', 'server heartbeat'),
  core('client', 'server.state-sync', 'initial state from the server'),
  // 2. Server-to-client state
  core('server', 'state.publish', 'server entities synced'),
  core('client', 'state.entity', 'server-created entity appears'),
  core('client', 'state.update', 'server change to a synced component'),
  core('client', 'state.motion', 'server-moved entity seen moving'),
  // 3. Client-to-server messages and back
  core('server', 'msg.receive', 'messages from clients arrive'),
  core('client', 'msg.echo', 'typed message round trip'),
  ...BLOB_SIZES.map((size) => core('client', `msg.blob-${size}`, `binary round trip, ${size} B`)),
  core('client', 'msg.burst-up', '50 messages to the server, in order'),
  core('client', 'msg.burst-down', '50 messages from the server, in order'),
  // 4. Server authority
  core('server', 'authority.reject', 'rejects a client write'),
  core('client', 'authority.reverted', 'client write to a server value undone'),
  // 5. Players as seen by the server
  core('server', 'players.join', 'sees a player join'),
  core('server', 'players.position', "receives a player's position"),
  core('server', 'players.leave', 'sees a player leave'),
  core('client', 'players.seen', 'the server lists you'),
  core('client', 'players.position', 'the server sees you walk'),
  core('client', 'players.departure', 'a departure on the server log'),
  // 6. Server-side physics queries
  core('server', 'physics.trigger-enter', 'trigger area: player enters the pad'),
  core('server', 'physics.trigger-exit', 'trigger area: player leaves the pad'),
  core('server', 'physics.raycast', 'raycast hits a known collider'),
  core('server', 'physics.collider-moved', 'a moved collider is where it was put'),
  // 7. Server-only services
  core('server', 'service.storage-world', 'Storage: world set/get/delete'),
  core('server', 'service.storage-player', 'Storage: player set/get/delete'),
  core('server', 'service.env-var', 'EnvVar.get'),
  core('server', 'service.fetch', 'fetch to a public URL'),
  core('server', 'service.signed-fetch', 'signed fetch'),
  core('server', 'service.scene-info', 'scene information'),
  core('server', 'service.realm', 'realm information'),
  core('server', 'service.player-latency', 'server clock: getPlayerLatency'),
  core('client', 'service.server-time', 'server clock: getServerTime'),
  // 8. Longevity
  core('server', 'longevity.tick-rate', 'tick rate over the last 10 s'),

  // Engine canaries
  canary('server', 'scene-host event loop', 'host.wasm-instantiate', 'WebAssembly.instantiate resolves'),
  canary('server', 'scene-host event loop', 'host.wasm-compile', 'WebAssembly.compile resolves'),
  canary('server', 'scene-host event loop', 'host.microtasks', 'promise chain completes'),
  canary('server', 'scene-host event loop', 'host.timer', 'timer callback fires'),

  canary('server', 'tick pacing', 'pace.rate', 'ticks over 10 quiet seconds'),
  canary('server', 'tick pacing', 'pace.dt-drift', 'sum of dt against wall clock'),
  canary('server', 'tick pacing', 'pace.engine-info', 'EngineInfo tick and frame numbers'),
  canary('server', 'tick pacing', 'pace.timer-1s', '1 s timer accuracy'),
  canary('server', 'tick pacing', 'pace.timer-5s', '5 s timer accuracy'),

  canary('server', 'binary bridge', 'bridge.readfile-64k', 'readFile, 64 KiB, byte exact'),
  canary('server', 'binary bridge', 'bridge.readfile-2m', 'readFile, 2 MiB, byte exact'),
  canary('client', 'binary bridge', 'bridge.msg-limit-up', 'largest binary message to the server'),
  canary('client', 'binary bridge', 'bridge.msg-limit-down', 'largest binary message from the server'),
  canary('client', 'binary bridge', 'bridge.oversize-up', 'over-cap message refused, rest of tick sent (up)'),
  canary('client', 'binary bridge', 'bridge.oversize-down', 'over-cap message refused, rest of tick sent (down)'),
  canary('client', 'binary bridge', 'bridge.component-payload', 'large component payload intact'),

  ...BULK_SIZES.map((n) => canary('server', 'many updates in one tick', `bulk.write-${n}`, `${n} writes in one tick`)),
  ...BULK_SIZES.map((n) => canary('client', 'many updates in one tick', `bulk.sync-${n}`, `${n} updates arrive`)),
  ...BULK_SIZES.map((n) =>
    canary('server', 'many updates in one tick', `bulk.raycast-${n}`, `${n} raycasts in one tick`)
  ),

  canary('server', 'entity tables', 'entities.high-ids', 'entity numbers past 40000'),
  canary('server', 'entity tables', 'entities.high-raycast', 'raycast hits a high-numbered entity'),
  canary('client', 'entity tables', 'entities.high-sync', 'high-numbered entity synced'),
  canary('server', 'entity tables', 'entities.reuse-clean', 'reused entity number starts clean'),

  canary('server', 'colliders', 'collider.box.scale1', 'box: hit at scale 1'),
  canary('server', 'colliders', 'collider.box.rescale', 'box: extents after two rescales'),
  canary('server', 'colliders', 'collider.box.instances', 'box: 50 scaled instances'),
  canary('server', 'colliders', 'collider.box.readd', 'box: removed and re-added'),
  canary('server', 'colliders', 'collider.box.mask', 'box: mask 0, then enabled'),
  canary('server', 'colliders', 'collider.model.scale1', 'model: hit at scale 1'),
  canary('server', 'colliders', 'collider.model.rescale', 'model: extents after two rescales'),
  canary('server', 'colliders', 'collider.model.instances', 'model: 50 scaled instances'),
  canary('server', 'colliders', 'collider.model.readd', 'model: removed and re-added'),
  canary('server', 'colliders', 'collider.model.hide-show', 'model: hidden and shown again'),
  canary('server', 'colliders', 'collider.model.mask', 'model: mask 0, then enabled'),
  canary('server', 'colliders', 'collider.degenerate', 'zero-radius cylinder is harmless'),

  canary('server', 'animation on the server', 'anim.model-loaded', 'model loads on the server'),
  canary('server', 'animation on the server', 'anim.collider-moves', 'animated collider moves'),
  canary('server', 'animation on the server', 'anim.node-transform', 'glTF node transform exposed'),
  canary('server', 'animation on the server', 'anim.clip-report', 'clip state or end reported'),

  canary('server', 'tweens and write conflicts', 'tween.move', 'move tween completes at its target'),
  canary('server', 'tweens and write conflicts', 'tween.texture-move', 'texture tween leaves Transform alone'),
  canary('server', 'tweens and write conflicts', 'tween.write-after-end', 'Transform written after a tween sticks'),
  canary('server', 'tweens and write conflicts', 'conflict.raycast-reissue', 'new Raycast replaces the old result'),

  canary('server', 'players and parenting', 'player.parented', 'entity parented to a player follows'),
  canary('server', 'players and parenting', 'player.avatar-attach', 'AvatarAttach entity follows'),
  canary('server', 'players and parenting', 'player.cadence', 'position updates while walking'),
  canary('server', 'players and parenting', 'player.profile', 'identity and name after joining'),

  canary('server', 'media components', 'media.components', 'audio and video components are harmless'),

  canary('server', 'memory churn', 'memory.churn', '100 MiB allocated and freed (opt-in)')
]

export const rowsFor = (side: Side) => ROWS.filter((row) => row.side === side)
/** Rows are unique per side, not across sides: `players.position` exists on both. */
export const rowKey = (side: Side, id: string) => `${side}/${id}`
