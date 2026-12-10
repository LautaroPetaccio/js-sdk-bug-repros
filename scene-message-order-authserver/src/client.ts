import { engine, PlayerIdentityData, TextAlignMode, TextShape, Transform } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import { myProfile } from '@dcl/sdk/network'
import { onTick, sceneSeconds, seconds, until } from './clock'
import {
  BURST_SIZE,
  BURSTS_FOR_FIXED,
  describe,
  DirectionStats,
  emptyStats,
  GAP_SECONDS,
  judge,
  MAX_BURSTS,
  PAD,
  PREFIX,
  QUIET_SECONDS,
  record,
  room,
  UpResults
} from './protocol'

const RESULT_TIMEOUT_SECONDS = 15

export function runClient() {
  console.log(`${PREFIX} running as a client`)
  const session = Math.floor(Math.random() * 1_000_000_000)
  const address = () =>
    (PlayerIdentityData.getOrNull(engine.PlayerEntity)?.address ?? myProfile.userId ?? '').toLowerCase()

  const board = engine.addEntity()
  Transform.create(board, { position: Vector3.create(8, 3.5, 8) })
  TextShape.create(board, {
    text: 'WAITING: starting',
    fontSize: 1.2,
    width: 14,
    height: 8,
    textWrapping: true,
    textAlign: TextAlignMode.TAM_MIDDLE_CENTER,
    textColor: Color4.White()
  })

  // Client -> server, as the server counted it.
  const up = (): DirectionStats | undefined => {
    for (const [, results] of engine.getEntitiesWith(UpResults)) {
      try {
        const stats: DirectionStats | undefined = JSON.parse(results.json)[address()]
        return stats?.session === session ? stats : undefined
      } catch {
        return undefined
      }
    }
    return undefined
  }
  const serverPresent = () => [...engine.getEntitiesWith(UpResults)].length > 0

  // Server -> client, counted here.
  const down = emptyStats(session)
  let downOpen: { burst: number; total: number; arrivals: number[]; lastAt: number } | undefined
  const finishDown = () => {
    const result = judge(downOpen!.burst, downOpen!.total, downOpen!.arrivals)
    downOpen = undefined
    record(down, result)
    console.log(`${PREFIX} client: server -> client ${describe(result)}`)
  }
  room.onMessage('down', (data) => {
    if (data.session !== session || data.burst !== downOpen?.burst) return
    downOpen.arrivals.push(data.index)
    downOpen.lastAt = sceneSeconds()
    if (new Set(downOpen.arrivals).size === downOpen.total) finishDown()
  })
  onTick(() => {
    if (downOpen && downOpen.lastAt > 0 && sceneSeconds() - downOpen.lastAt >= QUIET_SECONDS) finishDown()
  })

  let activity = 'waiting for the authoritative server'
  void (async () => {
    await until(() => serverPresent() && room.isReady() && !!address(), 3600)
    for (let burst = 1; burst <= MAX_BURSTS; burst++) {
      activity = `sending burst #${burst} to the server`
      // One synchronous loop, so the whole burst leaves in one tick.
      for (let index = 0; index < BURST_SIZE; index++)
        void room.send('up', { session, burst, index, total: BURST_SIZE, pad: PAD })
      const counted = await until(() => !!up()?.bursts.some((b) => b.burst === burst), RESULT_TIMEOUT_SECONDS)
      if (!counted) console.log(`${PREFIX} client: the server never reported burst #${burst}`)
      await seconds(GAP_SECONDS)

      activity = `asking the server for burst #${burst}`
      downOpen = { burst, total: BURST_SIZE, arrivals: [], lastAt: 0 }
      void room.send('downRequest', { session, burst, total: BURST_SIZE })
      const done = await until(() => downOpen?.burst !== burst, RESULT_TIMEOUT_SECONDS)
      if (!done) {
        // Nothing at all arrived: still a burst, with 0 received.
        finishDown()
      }
      await seconds(GAP_SECONDS)
    }
    activity = `done: ${MAX_BURSTS} bursts each way`
  })()

  let lastVerdict = ''
  let sinceRender = 1
  onTick((dt) => {
    sinceRender += dt
    if (sinceRender < 0.5) return
    sinceRender = 0
    const upStats = up() ?? emptyStats(session)
    const verdict = judgeAll(upStats, down, serverPresent())
    if (verdict !== lastVerdict) {
      lastVerdict = verdict
      console.log(`${PREFIX} ${verdict}`)
    }
    const lines = [
      'scene message order (auth server)',
      verdict,
      '',
      'client -> server (counted by the server)',
      ...directionLines(upStats),
      '',
      'server -> client (counted by this client)',
      ...directionLines(down),
      '',
      `${BURST_SIZE} numbered messages per burst, sent in one tick. Now: ${activity}`,
      'inversions: pairs received in the opposite order to the one sent',
      'late: messages received after a higher-numbered one'
    ]
    const shape = TextShape.getMutable(board)
    shape.text = lines.join('\n')
    shape.textColor = verdict.startsWith('BUG')
      ? Color4.create(1, 0.4, 0.4, 1)
      : verdict.startsWith('FIXED')
        ? Color4.create(0.5, 1, 0.5, 1)
        : Color4.White()
  })
}

function directionLines(stats: DirectionStats): string[] {
  const head =
    `${stats.complete} complete, ${stats.incomplete} incomplete, ` +
    `${stats.disordered} out of order, ${stats.inversions} inversions`
  return [head, ...stats.bursts.map(describe)]
}

function judgeAll(up: DirectionStats, down: DirectionStats, serverPresent: boolean): string {
  const summary = (name: string, stats: DirectionStats) =>
    `${name} ${stats.disordered} of ${stats.complete + stats.incomplete} bursts out of order (${stats.inversions} inversions)`
  if (up.disordered > 0 || down.disordered > 0)
    return `BUG REPRODUCED: ${summary('client -> server', up)}; ${summary('server -> client', down)}`
  if (up.complete >= BURSTS_FOR_FIXED && down.complete >= BURSTS_FOR_FIXED)
    return `FIXED: ${up.complete} bursts up and ${down.complete} down of ${BURST_SIZE}, all in order`
  if (!serverPresent) return 'WAITING: the authoritative server has not published its state yet'
  const lost = up.incomplete + down.incomplete
  const lostNote = lost ? `; ${lost} bursts lost messages, which is not counted as disorder` : ''
  return (
    `WAITING: ${up.complete}/${BURSTS_FOR_FIXED} complete bursts up and ` +
    `${down.complete}/${BURSTS_FOR_FIXED} down, all in order so far${lostNote}`
  )
}
