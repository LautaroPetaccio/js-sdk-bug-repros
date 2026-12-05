import { Board } from '../../board'
import { seconds } from '../../clock'
import { MAX_TICK_GAP_MS, room, shortAddress } from '../../protocol'
import { enqueue } from '../sequence'
import { tickWindow } from '../tickmeter'

// [memory churn]
// A load test, so it only runs when a client asks: about 100 MiB allocated in steps, every page
// written, then released in steps, while the server has to keep ticking.

const STEPS = 10
const STEP_BYTES = 10 * 1024 * 1024

export function startMemoryCanary(board: Board, heard: (from: string | undefined) => string) {
  const id = 'memory.churn'
  board.na(id, 'opt-in load test: click the red box in the scene to run it')
  let running = false

  room.onMessage('churnRequest', (_data, context) => {
    const from = heard(context?.from)
    if (running) return
    running = true
    enqueue('memory churn', async () => {
      board.pending(id, `asked by ${shortAddress(from)}: allocating`, 60, 'the churn never finished')
      const startedAt = Date.now()
      try {
        const held: Uint8Array[] = []
        for (let step = 0; step < STEPS; step++) {
          held.push(new Uint8Array(STEP_BYTES).fill(step + 1))
          board.note(id, `asked by ${shortAddress(from)}: holding ${(step + 1) * 10} MiB`)
          await seconds(0.3)
        }
        const intact = held.every((chunk, step) => chunk[0] === step + 1 && chunk[STEP_BYTES - 1] === step + 1)
        while (held.length > 0) {
          held.pop()
          await seconds(0.2)
        }
        const window = tickWindow(startedAt)
        board.verdict(
          id,
          intact && window.maxGapMs <= MAX_TICK_GAP_MS,
          `${STEPS * 10} MiB in ${STEPS} steps and released, over ${window.seconds.toFixed(1)} s: ${window.ticks} ticks, ` +
            `largest gap ${Math.round(window.maxGapMs)} ms (limit ${MAX_TICK_GAP_MS} ms)${intact ? '' : '; the memory did not read back'}`
        )
      } catch (error) {
        const window = tickWindow(startedAt)
        board.fail(
          id,
          `threw ${error instanceof Error ? error.message : String(error)} after ${window.seconds.toFixed(1)} s`
        )
      } finally {
        running = false
      }
    })
  })
}
