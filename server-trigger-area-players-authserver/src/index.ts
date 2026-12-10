import {
  Billboard,
  ColliderLayer,
  engine,
  Entity,
  Material,
  MeshRenderer,
  PlayerIdentityData,
  Schemas,
  TextShape,
  Transform,
  TriggerArea,
  triggerAreaEventsSystem
} from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import { isServer, syncEntity } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'

// A trigger area handled on the authoritative server. The server counts the players its enter and
// exit events report and publishes them as synced state; a player walks in and out and compares
// what the server saw with where it stood.

const PREFIX = '[server-trigger-area-players-authserver]'
const ZONE = { x: 8, z: 9, size: 4, height: 3 }
/** How long the server gets to report a player who walked in, or out. */
const TIMEOUT_SECONDS = 5
const ZONE_SYNC_ID = 1

/** Written by the server only. */
const ZoneState = engine.defineComponent('server-trigger-area::ZoneState', {
  /** Addresses inside, by the server's enter and exit events, comma separated. */
  inside: Schemas.String,
  enters: Schemas.Int,
  exits: Schemas.Int,
  /** The server's own verdict, from the player positions it sees. */
  verdict: Schemas.String
})

/** Whether `position` is within `margin` metres of the zone (inside it for a negative margin). */
function nearZone(position: { x: number; z: number }, margin = 0): boolean {
  const reach = ZONE.size / 2 + margin
  return Math.abs(position.x - ZONE.x) < reach && Math.abs(position.z - ZONE.z) < reach
}

/** Clearance the avatar's collider needs to be out of the zone, not just its centre. */
const CLEAR_METRES = 1

const short = (address: string) => (address.length > 10 ? `${address.slice(0, 6)}..${address.slice(-4)}` : address)

let elapsed = 0
engine.addSystem((dt) => {
  elapsed += dt
})

function addZone() {
  const zone = engine.addEntity()
  Transform.create(zone, {
    position: Vector3.create(ZONE.x, ZONE.height / 2, ZONE.z),
    scale: Vector3.create(ZONE.size, ZONE.height, ZONE.size)
  })
  MeshRenderer.setBox(zone)
  Material.setPbrMaterial(zone, { albedoColor: Color4.create(0.1, 0.9, 0.3, 0.35) })
  return zone
}

function addBoard(): (text: string) => void {
  const board = engine.addEntity()
  Transform.create(board, { position: Vector3.create(ZONE.x, ZONE.height + 1.2, ZONE.z) })
  Billboard.create(board)
  TextShape.create(board, { text: 'WAITING: starting', fontSize: 2, textWrapping: true, width: 10 })
  let last = ''
  return (text) => {
    if (text === last) return
    last = text
    TextShape.getMutable(board).text = text
    console.log(`${PREFIX} ${text.split('\n')[0]}`)
  }
}

// ── server ──────────────────────────────────────────────────────────────────

function runServer(zone: Entity) {
  const state = engine.addEntity()
  ZoneState.create(state, { inside: '', enters: 0, exits: 0, verdict: 'WAITING: a player to walk into the zone' })
  let synced = false
  // by trigger entity: an address is shown when the server knows it
  const inside = new Map<number, string>()
  const addressOf = (entity: number | undefined) =>
    (entity === undefined ? undefined : PlayerIdentityData.getOrNull(entity as Entity)?.address.toLowerCase()) ??
    `entity ${entity}`

  TriggerArea.setBox(zone, ColliderLayer.CL_PLAYER)
  triggerAreaEventsSystem.onTriggerEnter(zone, (event) => {
    const address = addressOf(event.trigger?.entity)
    inside.set(event.trigger?.entity ?? -1, address)
    const zoneState = ZoneState.getMutable(state)
    zoneState.enters++
    zoneState.inside = [...inside.values()].join(',')
    console.log(`${PREFIX} server: enter ${short(address)} (enters ${zoneState.enters})`)
  })
  triggerAreaEventsSystem.onTriggerExit(zone, (event) => {
    const address = addressOf(event.trigger?.entity)
    inside.delete(event.trigger?.entity ?? -1)
    const zoneState = ZoneState.getMutable(state)
    zoneState.exits++
    zoneState.inside = [...inside.values()].join(',')
    console.log(`${PREFIX} server: exit ${short(address)} (exits ${zoneState.exits})`)
  })

  // the server also sees each player's position: one standing in the zone with no enter is the bug
  const standingSince = new Map<string, number>()
  engine.addSystem(() => {
    if (!synced) {
      try {
        // throws until the SDK has resolved the server's own profile
        syncEntity(state, [ZoneState.componentId], ZONE_SYNC_ID)
        synced = true
      } catch {}
    }
    const zoneState = ZoneState.get(state)
    let verdict = zoneState.verdict
    for (const [player, identity] of engine.getEntitiesWith(PlayerIdentityData)) {
      const address = identity.address.toLowerCase()
      const position = Transform.getOrNull(player)?.position
      if (!position || !nearZone(position)) {
        standingSince.delete(address)
        continue
      }
      const since = standingSince.get(address) ?? elapsed
      standingSince.set(address, since)
      if (!inside.has(player) && elapsed - since >= TIMEOUT_SECONDS && !verdict.startsWith('FIXED')) {
        verdict = `BUG REPRODUCED: ${short(address)} has stood in the zone ${TIMEOUT_SECONDS} s by its position here and the trigger area reported no enter (enters ${zoneState.enters})`
      }
    }
    if (zoneState.enters > 0 && zoneState.exits > 0) {
      verdict = `FIXED: the trigger area reported players entering and leaving (enters ${zoneState.enters}, exits ${zoneState.exits})`
    }
    if (verdict !== zoneState.verdict) {
      ZoneState.getMutable(state).verdict = verdict
      console.log(`${PREFIX} server ${verdict}`)
    }
  })
}

// ── client ──────────────────────────────────────────────────────────────────

type Stage = 'enter' | 'exit' | 'done'

function runClient() {
  const show = addBoard()
  let stage: Stage = 'enter'
  let since: number | undefined
  let entersBefore = 0
  let entersAtEnter = 0
  let exitsAtEnter = 0
  let fixed = ''

  engine.addSystem(() => {
    const state = [...engine.getEntitiesWith(ZoneState)][0]?.[1]
    const me = PlayerIdentityData.getOrNull(engine.PlayerEntity)?.address.toLowerCase()
    const position = Transform.getOrNull(engine.PlayerEntity)?.position
    if (!state || !me || !position) {
      show('WAITING: the authoritative server has not published the zone state yet')
      return
    }
    // the counts also tell, should the server not know this player's address
    const listed = state.inside.split(',').includes(me)
    const here = nearZone(position)
    const clear = !nearZone(position, CLEAR_METRES)
    const server = `server: enters ${state.enters}, exits ${state.exits}, inside [${state.inside
      .split(',')
      .filter(Boolean)
      .map(short)
      .join(', ')}]\n${state.verdict}`

    if (stage === 'enter') {
      if (!here) {
        since = undefined
        // an enter may land before the centre crosses the edge, so count from out of reach
        if (clear) entersBefore = state.enters
        show(`WAITING: walk into the green zone\n${server}`)
        return
      }
      since ??= elapsed
      if (listed || state.enters > entersBefore) {
        stage = 'exit'
        since = undefined
        entersAtEnter = state.enters
        exitsAtEnter = state.exits
        return
      }
      if (elapsed - since < TIMEOUT_SECONDS) {
        show(`WAITING: in the zone, waiting for the server's enter event\n${server}`)
      } else {
        show(
          `BUG REPRODUCED: you have stood in the zone ${TIMEOUT_SECONDS} s and the server got no enter event for you\n${server}`
        )
      }
      return
    }

    if (stage === 'exit') {
      if (!clear) {
        since = undefined
        show(
          `WAITING: the server saw you enter (enters ${entersAtEnter}); now walk out of the zone, ${CLEAR_METRES} m past its edge\n${server}`
        )
        return
      }
      since ??= elapsed
      if (!listed && state.exits > exitsAtEnter) {
        stage = 'done'
        fixed = `FIXED: the server saw you enter and leave (enters ${state.enters}, exits ${state.exits})`
        return
      }
      if (elapsed - since < TIMEOUT_SECONDS) {
        show(`WAITING: out of the zone, waiting for the server's exit event\n${server}`)
      } else {
        show(
          `BUG REPRODUCED: you left the zone ${TIMEOUT_SECONDS} s ago and the server still has you inside (exits ${state.exits})\n${server}`
        )
      }
      return
    }

    show(`${fixed}\n${server}`)
  })
}

export async function main() {
  // the SDK resolves the role with this same call; asking again just waits for the answer
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  console.log(`${PREFIX} running as the ${server ? 'authoritative server' : 'client'}`)
  const zone = addZone()
  if (server) runServer(zone)
  else runClient()
}
