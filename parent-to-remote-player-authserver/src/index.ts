import {
  ColliderLayer,
  engine,
  Entity,
  Material,
  MeshCollider,
  MeshRenderer,
  PlayerIdentityData,
  Raycast,
  RaycastQueryType,
  RaycastResult,
  Schemas,
  TextShape,
  Transform
} from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import { isServer, syncEntity } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'

// Each side parents a box to every other player's entity (`Transform.parent`): each client to
// every player but itself, the authoritative server to every player. Then, while that player
// walks, it casts a ray straight down over the player. A box that follows is hit there; a box
// left at the scene origin is found by a second ray over the origin instead.
// The server publishes its verdict as synced state, so the board shows both sides.

const PREFIX = '[parent-to-remote-player-authserver]'
/** Height of the box centre over the player's feet. */
const ABOVE = 2.6
const BOX = 0.6
/** The player must walk this far from where it was first measured before the box counts as following. */
const WALK_METRES = 2
/** Closer than this to the origin column, a box at the origin and one over the player look the same. */
const ORIGIN_CLEARANCE = 2
const SAMPLE_SECONDS = 0.5
const RAY_TIMEOUT_SECONDS = 3
const SERVER_VERDICT_SYNC_ID = 1

const ServerVerdict = engine.defineComponent('parent-to-remote-player::ServerVerdict', { text: Schemas.String })

type Status = 'waiting' | 'bug' | 'fixed'
type Tracked = {
  address: string
  player: Entity
  box: Entity
  first?: Vector3
  moved: number
  status: Status
  detail: string
}

// ── Scene time ──────────────────────────────────────────────────────────────
let elapsed = 0
const waiters: Array<{ at: number; resolve: () => void }> = []
engine.addSystem((dt) => {
  elapsed += dt
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (elapsed < waiters[i].at) continue
    waiters[i].resolve()
    waiters.splice(i, 1)
  }
})
const seconds = (amount: number) => new Promise<void>((resolve) => waiters.push({ at: elapsed + amount, resolve }))

// ── Rays ────────────────────────────────────────────────────────────────────
let nextTimestamp = 1

/** A ray straight down from `from`; resolves the hit point, or undefined on a miss or no answer. */
async function castDown(from: Vector3, mask: number): Promise<Vector3 | undefined> {
  const ray = engine.addEntity()
  const timestamp = nextTimestamp++
  Transform.create(ray, { position: from })
  Raycast.create(ray, {
    timestamp,
    direction: { $case: 'globalDirection', globalDirection: Vector3.create(0, -1, 0) },
    maxDistance: 4,
    queryType: RaycastQueryType.RQT_HIT_FIRST,
    continuous: false,
    collisionMask: mask
  })
  const deadline = elapsed + RAY_TIMEOUT_SECONDS
  let hit: Vector3 | undefined
  while (elapsed < deadline) {
    await seconds(0)
    const result = RaycastResult.getOrNull(ray)
    if (!result || (result.timestamp && result.timestamp !== timestamp)) continue
    const position = result.hits[0]?.position
    hit = position ? Vector3.create(position.x, position.y, position.z) : undefined
    break
  }
  engine.removeEntity(ray)
  return hit
}

// ── Measuring ───────────────────────────────────────────────────────────────
const short = (address: string) => `${address.slice(0, 6)}..${address.slice(-4)}`
const metres = (value: number) => `${value.toFixed(1)} m`

function measurer(side: 'client' | 'server', layer: number, color: Color4, onChange: () => void) {
  const tracked = new Map<Entity, Tracked>()

  function refreshPlayers() {
    const seen = new Set<Entity>()
    for (const [player, identity] of engine.getEntitiesWith(PlayerIdentityData)) {
      if (player === engine.PlayerEntity) continue
      seen.add(player)
      if (tracked.has(player)) continue
      const box = engine.addEntity()
      Transform.create(box, {
        parent: player,
        position: Vector3.create(0, ABOVE, 0),
        scale: Vector3.create(BOX, BOX, BOX)
      })
      MeshRenderer.setBox(box)
      MeshCollider.setBox(box, layer)
      Material.setPbrMaterial(box, { albedoColor: color })
      tracked.set(player, {
        address: identity.address,
        player,
        box,
        moved: 0,
        status: 'waiting',
        detail: `walk ${metres(WALK_METRES)}`
      })
      console.log(`${PREFIX} ${side} parented a box to ${short(identity.address)} (entity ${player})`)
      onChange()
    }
    for (const [player, entry] of tracked) {
      if (seen.has(player)) continue
      engine.removeEntity(entry.box)
      tracked.delete(player)
      console.log(`${PREFIX} ${side} ${short(entry.address)} left`)
      onChange()
    }
  }

  async function sample(entry: Tracked) {
    const transform = Transform.getOrNull(entry.player)
    if (!transform) return
    const at = Vector3.clone(transform.position)
    if (Math.hypot(at.x, at.z) < ORIGIN_CLEARANCE) {
      update(entry, entry.status, `${short(entry.address)} is at the scene origin; step away from it`)
      return
    }
    entry.first ??= at
    entry.moved = Math.max(entry.moved, Vector3.distance(entry.first, at))

    const over = await castDown(Vector3.create(at.x, at.y + ABOVE + 2, at.z), layer)
    if (over) {
      const box = Vector3.create(at.x, over.y - BOX / 2, at.z)
      const distance = metres(Vector3.distance(box, at))
      if (entry.moved >= WALK_METRES) {
        update(entry, 'fixed', `box ${distance} from ${short(entry.address)} after it walked ${metres(entry.moved)}`)
      } else {
        update(
          entry,
          entry.status,
          `box ${distance} from ${short(entry.address)}; walked ${metres(entry.moved)} of ${metres(WALK_METRES)}`
        )
      }
      return
    }
    const origin = await castDown(Vector3.create(0, ABOVE + 2, 0), layer)
    if (origin) {
      const box = Vector3.create(0, origin.y - BOX / 2, 0)
      update(entry, 'bug', `box at the scene origin, ${metres(Vector3.distance(box, at))} from ${short(entry.address)}`)
      return
    }
    update(entry, entry.status, `box not found over ${short(entry.address)} nor at the scene origin`)
  }

  function update(entry: Tracked, status: Status, detail: string) {
    if (entry.status === status && entry.detail === detail) return
    if (entry.status !== status) console.log(`${PREFIX} ${side} ${status.toUpperCase()} ${detail}`)
    entry.status = status
    entry.detail = detail
    onChange()
  }

  void (async () => {
    // let the caller hold the returned verdict before the first change is reported
    await seconds(0)
    for (;;) {
      refreshPlayers()
      for (const entry of [...tracked.values()]) await sample(entry)
      await seconds(SAMPLE_SECONDS)
    }
  })()

  /** One line: the side's verdict and what it measured for each player. */
  return function verdict(): { status: Status; text: string } {
    const entries = [...tracked.values()]
    if (entries.length === 0) {
      const needs = side === 'client' ? 'a second player in the scene' : 'a player in the scene'
      return { status: 'waiting', text: `WAITING: needs ${needs}` }
    }
    const details = entries.map((entry) => entry.detail).join('; ')
    if (entries.some((entry) => entry.status === 'bug')) return { status: 'bug', text: `BUG REPRODUCED: ${details}` }
    if (entries.every((entry) => entry.status === 'fixed')) return { status: 'fixed', text: `FIXED: ${details}` }
    return { status: 'waiting', text: `WAITING: ${details}` }
  }
}

// ── Sides ───────────────────────────────────────────────────────────────────
function runServer() {
  const published = engine.addEntity()
  ServerVerdict.create(published, { text: 'WAITING: needs a player in the scene' })
  let synced = false
  engine.addSystem(() => {
    if (synced) return
    try {
      // throws until the SDK has resolved the server's own identity
      syncEntity(published, [ServerVerdict.componentId], SERVER_VERDICT_SYNC_ID)
      synced = true
    } catch {}
  })

  let last = ''
  const verdict = measurer('server', ColliderLayer.CL_CUSTOM2, Color4.Red(), () => {
    const { text } = verdict()
    if (text === last) return
    last = text
    ServerVerdict.getMutable(published).text = text
    console.log(`${PREFIX} server ${text}`)
  })
}

function runClient() {
  const board = engine.addEntity()
  Transform.create(board, { position: Vector3.create(8, 3, 15) })
  TextShape.create(board, {
    text: '',
    fontSize: 1.6,
    width: 12,
    height: 4,
    textWrapping: true,
    textColor: Color4.White()
  })

  let mine = { status: 'waiting' as Status, text: 'WAITING: needs a second player in the scene' }
  const verdict = measurer('client', ColliderLayer.CL_CUSTOM1, Color4.Green(), () => {
    const next = verdict()
    if (next.text !== mine.text) console.log(`${PREFIX} client ${next.text}`)
    mine = next
  })

  engine.addSystem(() => {
    let server = 'WAITING: no verdict from the server yet'
    for (const [, state] of engine.getEntitiesWith(ServerVerdict)) server = state.text
    const serverStatus: Status = server.startsWith('BUG') ? 'bug' : server.startsWith('FIXED') ? 'fixed' : 'waiting'
    const overall =
      mine.status === 'bug' || serverStatus === 'bug'
        ? 'BUG REPRODUCED'
        : mine.status === 'fixed' && serverStatus === 'fixed'
          ? 'FIXED'
          : 'WAITING'
    const text = [
      `entity parented to another player: ${overall}`,
      'needs two players: both walk around',
      `this client (green boxes): ${mine.text}`,
      `server (its boxes are not shown): ${server}`
    ].join('\n')
    const shape = TextShape.getMutable(board)
    if (shape.text === text) return
    shape.text = text
    shape.textColor = overall === 'FIXED' ? Color4.Green() : overall === 'WAITING' ? Color4.White() : Color4.Red()
  })
}

export async function main() {
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  console.log(`${PREFIX} running as the ${server ? 'authoritative server' : 'client'}`)
  if (server) runServer()
  else runClient()
}
