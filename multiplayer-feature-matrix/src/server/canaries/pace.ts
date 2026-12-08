import { engine, EngineInfo } from '@dcl/sdk/ecs'
import { Board } from '../../board'
import { onTick, until } from '../../clock'
import { MAX_TICK_GAP_MS, MIN_TICK_HZ } from '../../protocol'
import { tickWindow } from '../tickmeter'

// [tick pacing]
// Ten quiet seconds, measured before anything heavy runs: how many ticks, how evenly spaced,
// whether the dt the scene is given adds up to the time that passed, whether the engine's own
// counters only go up, and whether timers land when they should.

const WINDOW_MS = 10_000
/** Sum of dt may differ from the wall clock by this share of the window. */
const DRIFT_TOLERANCE = 0.05
/**
 * A timer may fire this early or this late. Timers keep the real clock, but the host runs them only
 * between ticks: one due during a slow tick fires when that tick ends, so late is the usual side.
 */
const TIMER_EARLY_MS = 20
const TIMER_LATE_MS = 250
/** On top of the largest tick gap while a timer was armed, which may excuse more than TIMER_LATE_MS. */
const TIMER_TICK_MARGIN_MS = 50

let quietHz: number | undefined
/** The tick rate of the quiet window, for rows that report a rate under load next to it. */
export const quietTickRate = () => quietHz

export async function measurePace(board: Board) {
  const startedAt = Date.now()
  board.pending('pace.rate', 'measuring 10 s', 20, 'the 10 s window never ended')
  board.pending('pace.dt-drift', 'measuring 10 s', 20, 'the 10 s window never ended')
  board.pending('pace.engine-info', 'measuring 10 s', 20, 'the 10 s window never ended')

  for (const [id, ms] of [
    ['pace.timer-1s', 1000],
    ['pace.timer-5s', 5000]
  ] as const) {
    if (typeof setTimeout !== 'function') {
      board.fail(id, 'this host has no setTimeout')
      continue
    }
    board.pending(id, 'armed', ms / 1000 + 4, `the ${ms / 1000} s timer never fired`)
    board.run(id, () => {
      const armedAt = Date.now()
      setTimeout(() => {
        const firedAt = Date.now()
        const error = firedAt - armedAt - ms
        const sign = error >= 0 ? '+' : ''
        // A tick gap the tick rows accept is not the timer's fault; a longer one fails those rows.
        const gapMs = Math.round(tickWindow(armedAt, firedAt).maxGapMs)
        const lateMs = Math.max(TIMER_LATE_MS, Math.min(gapMs, MAX_TICK_GAP_MS) + TIMER_TICK_MARGIN_MS)
        board.verdict(
          id,
          error >= -TIMER_EARLY_MS && error <= lateMs,
          `fired ${sign}${error} ms from its ${ms / 1000} s; largest tick gap while armed ${gapMs} ms ` +
            `(allowed -${TIMER_EARLY_MS} to +${lateMs} ms)`
        )
      }, ms)
    })
  }

  let measuring = true
  let dtSum = 0
  let samples = 0
  let missing = 0
  let firstTick: number | undefined
  let lastTick: number | undefined
  let firstFrame: number | undefined
  let lastFrame: number | undefined
  let tickNotIncreasing = 0
  let frameBackwards = 0
  let frameRepeated = 0
  onTick((dt) => {
    if (!measuring) return
    dtSum += dt
    const info = EngineInfo.getOrNull(engine.RootEntity)
    if (!info) {
      missing++
      return
    }
    samples++
    if (lastTick !== undefined && info.tickNumber <= lastTick) tickNotIncreasing++
    if (lastFrame !== undefined && info.frameNumber < lastFrame) frameBackwards++
    if (lastFrame !== undefined && info.frameNumber === lastFrame) frameRepeated++
    firstTick ??= info.tickNumber
    firstFrame ??= info.frameNumber
    lastTick = info.tickNumber
    lastFrame = info.frameNumber
  })

  await until(() => Date.now() - startedAt >= WINDOW_MS, 15)
  measuring = false
  const endedAt = Date.now()
  const wallSeconds = (endedAt - startedAt) / 1000
  const window = tickWindow(startedAt, endedAt)
  quietHz = window.hz

  board.verdict(
    'pace.rate',
    window.hz >= MIN_TICK_HZ && window.maxGapMs <= MAX_TICK_GAP_MS,
    `${window.ticks} ticks in ${wallSeconds.toFixed(1)} s: ${window.hz.toFixed(1)} ticks/s, largest gap ${Math.round(window.maxGapMs)} ms ` +
      `(limits ${MIN_TICK_HZ} ticks/s, ${MAX_TICK_GAP_MS} ms)`
  )

  const drift = dtSum - wallSeconds
  board.verdict(
    'pace.dt-drift',
    Math.abs(drift) <= wallSeconds * DRIFT_TOLERANCE,
    `dt added up to ${dtSum.toFixed(2)} s over ${wallSeconds.toFixed(2)} s of wall clock: ${drift >= 0 ? '+' : ''}${((drift / wallSeconds) * 100).toFixed(1)}% ` +
      `(allowed ${DRIFT_TOLERANCE * 100}%)`
  )

  if (samples === 0) {
    board.fail('pace.engine-info', `no EngineInfo on the root entity in ${missing} ticks`)
  } else {
    const repeated = frameRepeated ? `, frame number repeated ${frameRepeated} time(s)` : ''
    board.verdict(
      'pace.engine-info',
      tickNotIncreasing === 0 && frameBackwards === 0,
      tickNotIncreasing || frameBackwards
        ? `tick number failed to increase ${tickNotIncreasing} time(s), frame number went back ${frameBackwards} time(s) in ${samples} ticks`
        : `tick ${firstTick} -> ${lastTick}, frame ${firstFrame} -> ${lastFrame} over ${samples} ticks, always increasing${repeated}`
    )
  }
}
