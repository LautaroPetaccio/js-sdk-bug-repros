import {
  AvatarAnchorPointType,
  AvatarAttach,
  ColliderLayer,
  engine,
  Entity,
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
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { isServer, syncEntity } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'

// The server attaches a box to every player with AvatarAttach and then looks for it with raycasts
// in its own physics: one straight down over the player, one straight down over the spot the scene
// put the anchor at, where an attachment the engine never moves stays. Each client attaches a box to
// itself the same way and casts over its own position, as a control that AvatarAttach works there.

const PREFIX = '[server-avatar-attach-authserver]'
/** The box sits this high over its anchor, out of the way of the avatar. */
const BOX_HEIGHT = 3
const BOX_SIZE = 0.5
/** Rays start this high over the probed spot and go down `RAY_LENGTH`. */
const RAY_START = 5
const RAY_LENGTH = 4
/** The two places a FIXED verdict needs the box over the player at, at least this far apart. */
const MOVED_METRES = 2
/** Misses in a row over the player before the verdict is a bug, so a box still settling is not one. */
const MISSES_FOR_BUG = 3
/** Where the scene puts each anchor: inside the parcel, so a ray over it is inside the scene. */
const UNMOVED = Vector3.create(2, 0, 2)
/** Closer than this to `UNMOVED`, a box over the player and an unmoved box look the same. */
const UNMOVED_CLEARANCE = 1.5
/** A player is probed only after standing this long, so the ray aims where the player is. */
const STILL_MS = 700
const PROBE_SECONDS = 0.5
const SERVER_LAYER = ColliderLayer.CL_CUSTOM1
const CLIENT_LAYER = ColliderLayer.CL_CUSTOM2
const VERDICT_SYNC_ID = 1

const Verdict = engine.defineComponent('server-avatar-attach::Verdict', { text: Schemas.String })

type Hit = { hit: boolean }
type Probe = { entity: Entity; timestamp: number; done: (outcome: Hit) => void }

let nextTimestamp = 1
const probes: Probe[] = []

/** Casts straight down onto where a box `BOX_HEIGHT` over `at` would be. */
function probeAt(at: Vector3, mask: number, done: (outcome: Hit) => void) {
  const entity = engine.addEntity()
  const timestamp = nextTimestamp++
  Transform.create(entity, { position: Vector3.create(at.x, at.y + RAY_START, at.z) })
  Raycast.create(entity, {
    timestamp,
    direction: { $case: 'globalDirection', globalDirection: Vector3.create(0, -1, 0) },
    maxDistance: RAY_LENGTH,
    queryType: RaycastQueryType.RQT_HIT_FIRST,
    continuous: false,
    collisionMask: mask
  })
  probes.push({ entity, timestamp, done })
}

engine.addSystem(() => {
  for (let i = probes.length - 1; i >= 0; i--) {
    const probe = probes[i]
    const result = RaycastResult.getOrNull(probe.entity)
    if (!result || (result.timestamp && result.timestamp !== probe.timestamp)) continue
    probes.splice(i, 1)
    engine.removeEntity(probe.entity)
    probe.done({ hit: result.hits.length > 0 })
  }
})

/** A box `BOX_HEIGHT` over the anchor `AvatarAttach` puts on `avatarId` (none: the local player). */
function attachBox(avatarId: string | undefined, mask: number): Entity[] {
  const anchor = engine.addEntity()
  Transform.create(anchor, { position: UNMOVED })
  AvatarAttach.create(anchor, { avatarId, anchorPointId: AvatarAnchorPointType.AAPT_POSITION })
  const box = engine.addEntity()
  Transform.create(box, {
    parent: anchor,
    position: Vector3.create(0, BOX_HEIGHT, 0),
    scale: Vector3.create(BOX_SIZE, BOX_SIZE, BOX_SIZE)
  })
  MeshCollider.setBox(box, mask)
  MeshRenderer.setBox(box)
  return [anchor, box]
}

function every(seconds: number, run: () => void) {
  let elapsed = 0
  engine.addSystem((dt) => {
    elapsed += dt
    if (elapsed < seconds) return
    elapsed = 0
    run()
  })
}

const short = (address: string) => `${address.slice(0, 6)}..${address.slice(-4)}`
const at = (p: Vector3) => `(${p.x.toFixed(1)}, ${p.z.toFixed(1)})`

// ── Server ───────────────────────────────────────────────────────────────────

type Followed = {
  entities: Entity[]
  /** Where the box was first found over the player. */
  firstHit?: Vector3
  misses: number
  verdict: string
  busy: boolean
  lastPosition?: Vector3
  movedAt: number
}

const STILL_EPSILON = 0.05

function runServer() {
  const verdictEntity = engine.addEntity()
  Verdict.create(verdictEntity, { text: 'WAITING: needs a player in the scene' })
  let synced = false
  let lastLogged = ''

  const followed = new Map<string, Followed>()

  const publish = () => {
    const lines = [...followed.entries()].map(([address, f]) => `${short(address)}: ${f.verdict}`)
    let text: string
    if (lines.length === 0) text = 'WAITING: needs a player in the scene'
    else {
      const verdicts = [...followed.values()].map((f) => f.verdict)
      const headline = verdicts.some((v) => v.startsWith('BUG'))
        ? 'BUG REPRODUCED'
        : verdicts.every((v) => v.startsWith('FIXED'))
          ? 'FIXED'
          : 'WAITING'
      text = `${headline}\n${lines.join('\n')}`
    }
    Verdict.getMutable(verdictEntity).text = text
    if (text !== lastLogged) {
      lastLogged = text
      console.log(`${PREFIX} server ${text.replace(/\n/g, ' | ')}`)
    }
  }

  const judge = (state: Followed, here: Vector3, overPlayer: boolean, atUnmoved: boolean) => {
    state.misses = overPlayer ? 0 : state.misses + 1
    if (!overPlayer) {
      if (state.misses < MISSES_FOR_BUG) return
      state.verdict = `BUG REPRODUCED: attached box not over the player standing at ${at(here)}; at ${at(UNMOVED)}, where the scene put it: ${
        atUnmoved ? 'found' : 'not found either'
      }`
    } else if (!state.firstHit) {
      state.firstHit = here
      state.verdict = `WAITING: box over the player at ${at(here)}; walk ${MOVED_METRES} m and stand still`
    } else if (Vector3.distance(state.firstHit, here) >= MOVED_METRES) {
      state.verdict = `FIXED: box over the player at ${at(state.firstHit)} and at ${at(here)}`
    } else {
      state.verdict = `WAITING: box over the player at ${at(here)}; walk ${MOVED_METRES} m from ${at(state.firstHit)} and stand still`
    }
  }

  every(PROBE_SECONDS, () => {
    // syncEntity throws until the server's own identity is resolved
    if (!synced) {
      try {
        syncEntity(verdictEntity, [Verdict.componentId], VERDICT_SYNC_ID)
        synced = true
      } catch {}
    }

    const now = Date.now()
    const present = new Set<string>()
    for (const [player, identity] of engine.getEntitiesWith(PlayerIdentityData)) {
      if (player === engine.PlayerEntity) continue
      const address = identity.address.toLowerCase()
      present.add(address)
      if (!followed.has(address)) {
        followed.set(address, {
          entities: attachBox(address, SERVER_LAYER),
          misses: 0,
          verdict: 'WAITING: attached; stand still',
          busy: false,
          movedAt: now
        })
      }
      const state = followed.get(address)!
      const position = Transform.getOrNull(player)?.position
      if (!position) continue
      if (!state.lastPosition || Vector3.distance(state.lastPosition, position) > STILL_EPSILON) {
        state.lastPosition = Vector3.clone(position)
        state.movedAt = now
      }
      if (state.busy || state.verdict.startsWith('FIXED') || now - state.movedAt < STILL_MS) continue
      if (Vector3.distance(Vector3.create(position.x, 0, position.z), UNMOVED) < UNMOVED_CLEARANCE) {
        state.verdict = `WAITING: step away from ${at(UNMOVED)}`
        continue
      }
      const here = Vector3.clone(position)
      state.busy = true
      probeAt(here, SERVER_LAYER, (overPlayer) =>
        probeAt(UNMOVED, SERVER_LAYER, (atUnmoved) => {
          state.busy = false
          // a player who moved while the rays were out was not where they were aimed
          const current = Transform.getOrNull(player)?.position
          if (!current || Vector3.distance(current, here) > STILL_EPSILON) return
          judge(state, here, overPlayer.hit, atUnmoved.hit)
        })
      )
    }
    for (const [address, state] of followed) {
      if (present.has(address)) continue
      for (const entity of state.entities) engine.removeEntity(entity)
      followed.delete(address)
    }
    publish()
  })
}

// ── Client ───────────────────────────────────────────────────────────────────

function runClient() {
  attachBox(undefined, CLIENT_LAYER)

  const board = engine.addEntity()
  Transform.create(board, {
    position: Vector3.create(8, 2.5, 10),
    rotation: Quaternion.Identity()
  })
  TextShape.create(board, { text: 'waiting for the server', fontSize: 1.4, textColor: Color4.White() })

  let control = 'client control: probing'
  let serverText = 'WAITING: no verdict from the server yet'
  let busy = false
  let shown = ''
  let lastPosition: Vector3 | undefined
  let movedAt = Date.now()

  every(PROBE_SECONDS, () => {
    const verdict = [...engine.getEntitiesWith(Verdict)][0]
    if (verdict) serverText = verdict[1].text
    const me = Transform.getOrNull(engine.PlayerEntity)?.position
    if (me && (!lastPosition || Vector3.distance(lastPosition, me) > STILL_EPSILON)) {
      lastPosition = Vector3.clone(me)
      movedAt = Date.now()
    }
    if (me && !busy && Date.now() - movedAt >= STILL_MS) {
      const here = Vector3.clone(me)
      busy = true
      probeAt(here, CLIENT_LAYER, (outcome) => {
        busy = false
        control = `client control: own attached box ${outcome.hit ? 'over me' : 'NOT over me'} at ${at(here)}`
      })
    }
    const text = `server: ${serverText}\n${control}`
    if (text !== shown) {
      shown = text
      TextShape.getMutable(board).text = text
      console.log(`${PREFIX} client ${text.replace(/\n/g, ' | ')}`)
    }
  })
}

export async function main() {
  // the SDK resolves the role with this same call; asking again waits for the answer
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  console.log(`${PREFIX} running as the ${server ? 'authoritative server' : 'client'}`)
  if (server) runServer()
  else runClient()
}
