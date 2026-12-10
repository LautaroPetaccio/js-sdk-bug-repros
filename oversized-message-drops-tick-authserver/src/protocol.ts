import { engine, Schemas } from '@dcl/sdk/ecs'
import { registerMessages } from '@dcl/sdk/network'

export const PREFIX = '[oversized-message-drops-tick-authserver]'

// One batch: SMALL numbered messages, the one at OVERSIZED_INDEX padded past the 13,269-byte
// limit of a binary message. The other: BUDGET_SENDS messages, past the 512 sends a tick allows.
export const SMALL = 40
export const OVERSIZED_INDEX = 20
export const OVERSIZED_BYTES = 16 * 1024
export const BUDGET_SENDS = 600

export const RUN = { upOversize: 1, upBudget: 2, downOversize: 3, downBudget: 4 } as const

export const SERVER_REPORT_SYNC_ID = 4100

export const Messages = {
  // a numbered message of a burst; `pad` is empty except on the oversized one
  probe: Schemas.Map({ session: Schemas.Int, run: Schemas.Int, index: Schemas.Int, pad: Schemas.String }),
  // sent in later ticks than the burst it describes, repeated until its result shows
  probeDone: Schemas.Map({ session: Schemas.Int, run: Schemas.Int, total: Schemas.Int, oversized: Schemas.Int }),
  // client asks the server to run its two bursts towards it, repeated until both are described
  downRequest: Schemas.Map({ session: Schemas.Int })
}

export const room = registerMessages(Messages)

/** The server's results, as synced state: JSON of `ServerReport`. */
export const ServerReportComponent = engine.defineComponent('oversized-message-drops-tick::ServerReport', {
  json: Schemas.String
})

export type Arrivals = { session: number; run: number; total: number; oversized: number; received: number[] }

export type ServerReport = {
  // what the server received from the player
  up: Record<number, Arrivals>
  // whether the server's own burst ticks ran to the end (null: not sent yet), for `downSession`
  downSession: number
  downTickFinished: Record<number, boolean | null>
}

/** Tells whether each tick ran every transport, which a send that throws stops. */
export function installTickProbe() {
  let tick = 0
  let finished = 0
  const unfinished: number[] = []
  engine.addSystem(() => {
    // the previous tick's transports have all run by now, or never will
    if (tick > 0 && finished !== tick) unfinished.push(tick)
    tick++
  })
  // added after the SDK's network transport, so it runs after it in the same tick
  engine.addTransport({
    filter: () => false,
    send: async () => {
      finished = tick
    }
  })
  return {
    current: () => tick,
    /** Whether a tick in [from, from + 2] did not run its later transports; null until known. */
    finishedAround(from: number): boolean | null {
      if (tick <= from + 3) return null
      return !unfinished.some((t) => t >= from && t <= from + 2)
    }
  }
}

export function pad(index: number, oversized: number) {
  return index === oversized ? 'x'.repeat(OVERSIZED_BYTES) : ''
}

/** "3, 4, 5 … 39" */
export function listIndices(indices: number[]) {
  if (indices.length <= 6) return indices.join(', ')
  return `${indices.slice(0, 3).join(', ')} … ${indices[indices.length - 1]} (${indices.length})`
}

/** Small indices of the run that did not arrive. */
export function missingSmall(arrivals: Arrivals) {
  const got = new Set(arrivals.received)
  const missing: number[] = []
  for (let i = 0; i < arrivals.total; i++) if (i !== arrivals.oversized && !got.has(i)) missing.push(i)
  return missing
}
