import { AvatarBase, engine, Entity, PlayerIdentityData, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { onEnterScene, onLeaveScene } from '@dcl/sdk/players'
import { Board } from '../board'
import { onTick } from '../clock'
import {
  Departure,
  Departures,
  HELLO_SECONDS,
  Roster,
  RosterEntry,
  room,
  shortAddress,
  SYNC_ID,
  WALK_METRES
} from '../protocol'
import { syncWhenReady } from './publish'

// Row 5, server half. What the server engine knows about players is read from its own
// PlayerIdentityData and Transform components. What each client says about itself arrives in its
// `hello` messages; comparing the two is what turns "nothing happened yet" into a FAIL.

const ADDRESS = /^0x[0-9a-f]{40}$/
const IDENTITY_TIMEOUT_SECONDS = 15
const POSITION_TIMEOUT_SECONDS = 10
const SILENT_SECONDS = 20
const MAX_DEPARTURES = 5
const MAX_ROSTER = 16

export type Hello = { at: number; position: Vector3; walked: number; onPad: boolean }

export type TrackedPlayer = {
  address: string
  entity: Entity
  name: string
  joinedAt: number
  position?: Vector3
  travelled: number
  /** Wall-clock times of the last position changes, newest last. */
  moves: number[]
  /** The same changes with the distance each one covered, newest last. */
  steps: Array<{ at: number; metres: number }>
  hello?: Hello
}

export type PlayerEvents = {
  onJoin: Array<(player: TrackedPlayer) => void>
  onHello: Array<(address: string, hello: Hello, previous: Hello | undefined) => void>
}

export type DepartureStore = {
  load: () => Promise<Departure[] | null>
  save: (departures: Departure[]) => Promise<void>
}

export function startPlayerChecks(board: Board, startedAt: number, store: DepartureStore) {
  const present = new Map<string, TrackedPlayer>()
  // Clients heard on the message bus, whether or not the engine lists them as players.
  const hellos = new Map<string, { first: Hello; last: Hello }>()
  const helperEnters = new Set<string>()
  const helperLeaves = new Set<string>()
  const events: PlayerEvents = { onJoin: [], onHello: [] }
  let departures: Departure[] = []

  onEnterScene((player) => helperEnters.add(player.userId.toLowerCase()))
  onLeaveScene((userId) => helperLeaves.add(userId.toLowerCase()))

  const roster = engine.addEntity()
  Roster.create(roster, { json: '[]' })
  syncWhenReady(roster, [Roster.componentId], SYNC_ID.roster)
  const departureLog = engine.addEntity()
  Departures.create(departureLog, { json: '[]' })
  syncWhenReady(departureLog, [Departures.componentId], SYNC_ID.departures)

  board.pending('players.join', 'needs a player: none seen yet')
  board.pending('players.position', `needs a player to walk ${WALK_METRES} m`)
  board.pending('players.leave', 'needs a player to leave: a second player, or leave and come back')

  const describeDeparture = (d: Departure) =>
    `${shortAddress(d.address)} left at ${new Date(d.at).toISOString()} after ${d.stayedSeconds} s`

  const publishDepartures = () => {
    Departures.getMutable(departureLog).json = JSON.stringify(departures)
  }

  // Departures an earlier server run stored: the only way a lone player can see their own leave.
  void store.load().then((stored) => {
    if (!stored || stored.length === 0) return
    const known = new Set(departures.map((d) => `${d.address}:${d.at}`))
    departures = [...stored.filter((d) => !known.has(`${d.address}:${d.at}`)), ...departures].slice(-MAX_DEPARTURES)
    publishDepartures()
    if (board.isPending('players.leave')) {
      board.pass(
        'players.leave',
        `on record from an earlier server run: ${describeDeparture(departures[departures.length - 1])}`
      )
    }
  })

  function recordDeparture(player: TrackedPlayer) {
    const departure: Departure = {
      address: player.address,
      at: Date.now(),
      stayedSeconds: Math.round((Date.now() - player.joinedAt) / 1000),
      serverStartedAt: startedAt
    }
    departures = [...departures, departure].slice(-MAX_DEPARTURES)
    publishDepartures()
    void store.save(departures)
    const helper = helperLeaves.has(player.address) ? 'onLeaveScene fired' : 'onLeaveScene has not fired'
    board.pass('players.leave', `${describeDeparture(departure)} (${helper})`)
  }

  function join(address: string, entity: Entity) {
    const player: TrackedPlayer = {
      address,
      entity,
      name: '',
      joinedAt: Date.now(),
      travelled: 0,
      moves: [],
      steps: []
    }
    present.set(address, player)
    const after = ((Date.now() - startedAt) / 1000).toFixed(0)
    board.pass(
      'players.join',
      `${shortAddress(address)} joined as entity ${entity}, ${after} s after the server started`
    )
    for (const listener of events.onJoin) listener(player)
  }

  function track(player: TrackedPlayer) {
    player.name = AvatarBase.getOrNull(player.entity)?.name ?? ''
    const position = Transform.getOrNull(player.entity)?.position
    if (!position) return
    if (!player.position) {
      player.position = Vector3.clone(position)
      return
    }
    const step = Vector3.distance(position, player.position)
    if (step < 0.01) return
    // A teleport is not a walk: the client leaves the same steps out of its own count.
    if (step < 3) player.travelled += step
    player.position = Vector3.clone(position)
    player.moves.push(Date.now())
    if (player.moves.length > 600) player.moves.splice(0, 300)
    player.steps.push({ at: Date.now(), metres: step })
    if (player.steps.length > 600) player.steps.splice(0, 300)
  }

  function judgePosition(player: TrackedPlayer) {
    const row = board.get('players.position')
    if (row.status === 'PASS') return
    const at = player.position
    const where = at ? `(${at.x.toFixed(1)}, ${at.y.toFixed(1)}, ${at.z.toFixed(1)})` : 'no Transform'
    if (player.travelled >= WALK_METRES && at) {
      board.pass(
        'players.position',
        `${shortAddress(player.address)} walked ${player.travelled.toFixed(1)} m, now at ${where}`
      )
      return
    }
    const heard = hellos.get(player.address)
    if (!heard || heard.last.walked < WALK_METRES || row.deadline !== undefined || row.status === 'FAIL') return
    board.pending(
      'players.position',
      `${shortAddress(player.address)} says it walked ${heard.last.walked.toFixed(1)} m; the server has ${player.travelled.toFixed(1)} m`,
      POSITION_TIMEOUT_SECONDS,
      `${shortAddress(player.address)} walked ${heard.last.walked.toFixed(1)} m by its own count, the server saw ${player.travelled.toFixed(1)} m (${where})`
    )
  }

  let sinceRoster = 0
  let lastRoster = ''
  onTick((dt) => {
    const seen = new Set<string>()
    for (const [entity, identity] of engine.getEntitiesWith(PlayerIdentityData)) {
      const address = identity.address.toLowerCase()
      if (!ADDRESS.test(address)) continue
      seen.add(address)
      if (!present.has(address)) join(address, entity)
      const player = present.get(address)!
      player.entity = entity
      track(player)
      judgePosition(player)
    }
    for (const [address, player] of present) {
      if (seen.has(address)) continue
      present.delete(address)
      hellos.delete(address)
      recordDeparture(player)
    }

    const now = Date.now()
    for (const [address, heard] of hellos) {
      const player = present.get(address)
      // A client that talks to the server but that the engine never lists as a player.
      if (!player && board.isPending('players.join') && board.get('players.join').deadline === undefined) {
        board.pending(
          'players.join',
          `${shortAddress(address)} is sending messages; waiting for its PlayerIdentityData`,
          IDENTITY_TIMEOUT_SECONDS,
          `${shortAddress(address)} sends messages but the server engine has no PlayerIdentityData for it`
        )
      }
      // A player the engine still lists long after its client stopped talking.
      const silentFor = (now - heard.last.at) / 1000
      if (player && silentFor > SILENT_SECONDS && board.isPending('players.leave')) {
        board.fail(
          'players.leave',
          `${shortAddress(address)} has been silent for ${silentFor.toFixed(0)} s (hello every ${HELLO_SECONDS} s) but is still listed`
        )
      }
    }

    sinceRoster += dt
    if (sinceRoster < 0.5) return
    sinceRoster = 0
    const entries: RosterEntry[] = [...present.values()].slice(0, MAX_ROSTER).map((player) => ({
      address: player.address,
      name: player.name,
      entity: player.entity,
      position: player.position
        ? [+player.position.x.toFixed(2), +player.position.y.toFixed(2), +player.position.z.toFixed(2)]
        : null,
      travelled: +player.travelled.toFixed(1),
      seconds: Math.round((now - player.joinedAt) / 1000)
    }))
    const json = JSON.stringify(entries)
    if (json !== lastRoster) {
      lastRoster = json
      Roster.getMutable(roster).json = json
    }
  })

  room.onMessage('hello', (data, context) => {
    const address = (context?.from ?? '').toLowerCase()
    if (!address) return
    const hello: Hello = { at: Date.now(), position: data.position, walked: data.walked, onPad: data.onPad }
    const heard = hellos.get(address)
    for (const listener of events.onHello) listener(address, hello, heard?.last)
    if (heard) heard.last = hello
    else hellos.set(address, { first: hello, last: hello })
  })

  return {
    events,
    count: () => present.size,
    list: () => [...present.values()],
    get: (address: string) => present.get(address.toLowerCase()),
    helperSawEnter: (address: string) => helperEnters.has(address)
  }
}

export type Players = ReturnType<typeof startPlayerChecks>
