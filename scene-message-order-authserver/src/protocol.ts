import { engine, Schemas } from '@dcl/sdk/ecs'
import { registerMessages } from '@dcl/sdk/network'

export const PREFIX = '[scene-message-order-authserver]'

/**
 * Messages per burst. Each scene message is its own LiveKit packet, and the explorer drops a
 * sender's packets past 300 in any one second, so a burst stays well under that (the rest is
 * headroom for the sender's CRDT traffic). It is also far under the 512 sends a scene gets per tick.
 */
export const BURST_SIZE = 250
/** Padding per message: about 230 bytes on the wire, far under the 13,269-byte cap. */
export const PAD = 'order '.repeat(32)
/** Pause between bursts, so two never share one sender's one-second window. */
export const GAP_SECONDS = 2.5
/** A burst missing messages is judged this long after its last arrival. */
export const QUIET_SECONDS = 2
/** Complete bursts each way, all in order, before the scene says FIXED. */
export const BURSTS_FOR_FIXED = 20
/** The client stops after this many bursts each way. */
export const MAX_BURSTS = 40
export const SHOWN_BURSTS = 6

// session: random per client run, so a reloaded client's burst numbers don't collide.
const numbered = {
  session: Schemas.Int,
  burst: Schemas.Int,
  index: Schemas.Int,
  total: Schemas.Int,
  pad: Schemas.String
}
export const Messages = {
  up: Schemas.Map(numbered),
  downRequest: Schemas.Map({ session: Schemas.Int, burst: Schemas.Int, total: Schemas.Int }),
  down: Schemas.Map(numbered)
}
export const room = registerMessages(Messages)

export type BurstResult = {
  burst: number
  total: number
  /** Distinct messages that arrived. */
  received: number
  /** Pairs that arrived in the opposite order to the one they were sent in. */
  inversions: number
  /** Messages that arrived after a higher-numbered one. */
  late: number
  /** First inversion seen, e.g. "128 before 59". */
  sample: string
}

export type DirectionStats = {
  session: number
  bursts: BurstResult[]
  complete: number
  incomplete: number
  /** Bursts with at least one inversion. */
  disordered: number
  inversions: number
}

export function emptyStats(session: number): DirectionStats {
  return { session, bursts: [], complete: 0, incomplete: 0, disordered: 0, inversions: 0 }
}

/** Judges one burst from the indices in arrival order. */
export function judge(burst: number, total: number, arrivals: number[]): BurstResult {
  let inversions = 0
  let late = 0
  let sample = ''
  let highest = -1
  for (let i = 0; i < arrivals.length; i++) {
    for (let j = i + 1; j < arrivals.length; j++) if (arrivals[i] > arrivals[j]) inversions++
    if (arrivals[i] < highest) {
      late++
      if (!sample) sample = `${highest} before ${arrivals[i]}`
    }
    highest = Math.max(highest, arrivals[i])
  }
  return { burst, total, received: new Set(arrivals).size, inversions, late, sample }
}

export function record(stats: DirectionStats, result: BurstResult) {
  stats.bursts.push(result)
  if (stats.bursts.length > SHOWN_BURSTS) stats.bursts.shift()
  if (result.received === result.total) stats.complete++
  else stats.incomplete++
  if (result.inversions > 0) stats.disordered++
  stats.inversions += result.inversions
}

export function describe(result: BurstResult): string {
  const order = result.inversions
    ? `${result.inversions} inversions, ${result.late} late (${result.sample})`
    : 'in order'
  return `#${result.burst}: ${result.received}/${result.total}, ${order}`
}

/** Written by the server only: the client -> server results, keyed by sender address. */
export const UpResults = engine.defineComponent('scene-message-order::UpResults', { json: Schemas.String })
export const UP_RESULTS_SYNC_ID = 1
/** The server keeps results for this many senders, so the synced value stays small. */
export const MAX_SENDERS = 8

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}..${address.slice(-4)}` : address
}
