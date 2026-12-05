import { engine, Material, MeshRenderer, Transform } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import { Board } from '../board'
import { onTick, sceneSeconds } from '../clock'
import {
  Guarded,
  GUARDED_VALUE,
  HEARTBEAT_SECONDS,
  MAX_TICK_GAP_MS,
  MIN_TICK_HZ,
  Mover,
  MOVER,
  room,
  ServerStatus,
  SYNC_ID
} from '../protocol'
import { syncWhenReady } from './publish'
import { currentActivity } from './sequence'
import { describeWindow, tickWindow, totalTicks, worstGapSinceStart } from './tickmeter'

export type StatusFacts = {
  players: () => number
  rejectedWrites: () => number
  sceneId: () => string
  realm: () => string
}

/**
 * The server's own vital signs: a broadcast heartbeat, the synced status the board header reads,
 * the entity it moves, and the rolling tick-rate row.
 */
export function startStatus(board: Board, startedAt: number, facts: StatusFacts) {
  const status = engine.addEntity()
  ServerStatus.create(status, {
    startedAt,
    tick: 0,
    uptimeMs: 0,
    sequence: 0,
    players: 0,
    tickHz: 0,
    maxGapMs: 0,
    worstGapMs: 0,
    rejectedWrites: 0,
    guardedValue: GUARDED_VALUE,
    sceneId: '',
    realm: '',
    activity: 'starting'
  })
  syncWhenReady(status, [ServerStatus.componentId], SYNC_ID.status)

  const guarded = engine.addEntity()
  Guarded.create(guarded, { value: GUARDED_VALUE })
  syncWhenReady(guarded, [Guarded.componentId], SYNC_ID.guarded)

  // The one visible thing the server owns: a box it slides back and forth ten times a second.
  const mover = engine.addEntity()
  Transform.create(mover, { position: Vector3.create(MOVER.centerX, MOVER.y, MOVER.z) })
  MeshRenderer.setBox(mover)
  Material.setPbrMaterial(mover, { albedoColor: Color4.create(0.95, 0.6, 0.1, 1) })
  Mover.create(mover, { step: 0 })
  syncWhenReady(
    mover,
    [Transform.componentId, MeshRenderer.componentId, Material.componentId, Mover.componentId],
    SYNC_ID.mover
  )

  let sinceHeartbeat = 0
  let sinceMove = 0
  let sinceRowRefresh = 0
  board.pending('longevity.tick-rate', 'measuring the first 10 s')

  onTick((dt) => {
    sinceMove += dt
    if (sinceMove >= 0.1) {
      sinceMove = 0
      const transform = Transform.getMutable(mover)
      transform.position.x = MOVER.centerX + MOVER.reach * Math.sin(sceneSeconds())
      Mover.getMutable(mover).step++
    }

    sinceHeartbeat += dt
    if (sinceHeartbeat < HEARTBEAT_SECONDS) return
    sinceHeartbeat = 0

    const now = Date.now()
    const window = tickWindow(now - 10_000, now)
    const state = ServerStatus.getMutable(status)
    state.tick = totalTicks()
    state.uptimeMs = now - startedAt
    state.sequence++
    state.players = facts.players()
    state.tickHz = window.hz
    state.maxGapMs = Math.round(window.maxGapMs)
    state.worstGapMs = Math.round(worstGapSinceStart())
    state.rejectedWrites = facts.rejectedWrites()
    state.guardedValue = Guarded.get(guarded).value
    state.sceneId = facts.sceneId()
    state.realm = facts.realm()
    state.activity = currentActivity()

    // Sends made before the room is up are queued by the SDK; a heartbeat is only worth sending live.
    if (room.isReady()) void room.send('heartbeat', { tick: state.tick, uptimeMs: state.uptimeMs, startedAt })

    // The row follows the rolling window. Its text is refreshed sparingly so it does not turn
    // into one synced update a second; the live figures are in the status above.
    if (now - startedAt < 10_000) return
    const healthy = window.hz >= MIN_TICK_HZ && window.maxGapMs <= MAX_TICK_GAP_MS
    const row = board.get('longevity.tick-rate')
    sinceRowRefresh += HEARTBEAT_SECONDS
    if ((row.status === 'PASS') === healthy && row.status !== 'PENDING' && sinceRowRefresh < 30) return
    sinceRowRefresh = 0
    const detail = `${describeWindow(window)} over the last 10 s; ${totalTicks()} ticks, worst gap since start ${Math.round(worstGapSinceStart())} ms`
    board.verdict(
      'longevity.tick-rate',
      healthy,
      healthy ? detail : `${detail} (limits: ${MIN_TICK_HZ} ticks/s, ${MAX_TICK_GAP_MS} ms)`
    )
  })

  return { guarded }
}
