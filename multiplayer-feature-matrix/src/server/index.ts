import { Board, PREFIX } from '../board'
import { onTick, sceneSeconds } from '../clock'
import { startAuthorityCheck, startMessageChecks } from './messages'
import { startPhysicsChecks } from './physics'
import { startPlayerChecks } from './players'
import { publishRows } from './publish'
import { startServerClockCheck, startServiceChecks } from './services'
import { startStatus } from './status'
import { installTickMeter, tickWindow, totalTicks, worstGapSinceStart } from './tickmeter'
import { startCanaries, startQuietCanaries } from './canaries'

const BOARD_DUMP_SECONDS = [90, 300]
const ALIVE_LOG_SECONDS = 60

export function runServer(): Board {
  const startedAt = Date.now()
  console.log(`${PREFIX} server started at ${new Date(startedAt).toISOString()}`)

  installTickMeter()
  const board = new Board('server')
  publishRows(board)

  const services = startServiceChecks(board, startedAt)
  const players = startPlayerChecks(board, startedAt, services.store)
  const messages = startMessageChecks(board, startedAt, () => {})
  let rejectedWrites = () => 0
  const { guarded } = startStatus(board, startedAt, {
    players: players.count,
    rejectedWrites: () => rejectedWrites(),
    sceneId: services.sceneId,
    realm: services.realm
  })
  rejectedWrites = startAuthorityCheck(board, guarded, messages.heard).rejectedWrites
  startServerClockCheck(board, players)
  const quietWindowOver = startQuietCanaries(board)
  startPhysicsChecks(board, players)
  startCanaries(board, players, messages.heard, quietWindowOver)

  // The whole board twice, once the unattended rows have settled; and one line a minute, so a
  // server that stalls or restarts is visible in its log without anyone in the scene.
  const dumps = [...BOARD_DUMP_SECONDS]
  let sinceAlive = 0
  onTick((dt) => {
    if (dumps.length > 0 && sceneSeconds() >= dumps[0]) board.dump(`${dumps.shift()} s after start`)
    sinceAlive += dt
    if (sinceAlive < ALIVE_LOG_SECONDS) return
    sinceAlive = 0
    const window = tickWindow(Date.now() - 10_000)
    console.log(
      `${PREFIX} server alive: tick ${totalTicks()}, up ${Math.round((Date.now() - startedAt) / 1000)} s, ` +
        `${players.count()} player(s), ${window.hz.toFixed(1)} ticks/s, worst gap ${Math.round(worstGapSinceStart())} ms`
    )
  })

  return board
}
