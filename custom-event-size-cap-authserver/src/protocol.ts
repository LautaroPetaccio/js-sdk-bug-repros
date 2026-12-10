import { engine, Schemas } from '@dcl/sdk/ecs'
import { registerMessages } from '@dcl/sdk/network'

export const PREFIX = '[custom-event-size-cap-authserver]'

/**
 * Payload sizes tried each way. The engine refuses one scene message over 13,269 bytes, so 13,205 B
 * is the largest here that fits in one message and 16 KiB the first that does not. The largest
 * leaves 64 bytes for the event's envelope, so the encoded event stays within the SDK's 128 KiB limit.
 */
export const SIZES = [
  { label: '4 KiB', bytes: 4 * 1024 },
  { label: '12 KiB', bytes: 12 * 1024 },
  { label: '13,205 B', bytes: 13205 },
  { label: '16 KiB', bytes: 16 * 1024 },
  { label: '64 KiB', bytes: 64 * 1024 },
  { label: '128 KiB', bytes: 128 * 1024 - 64 }
]
/** Each event is sent in a tick of its own, so one refused send can't take another with it. */
export const SEND_GAP_SECONDS = 1
/** How long a side waits for the last event of a direction before calling the rest lost. */
export const ARRIVAL_TIMEOUT_SECONDS = 10

// session: random per client run, so a reloaded client's results don't mix with the last run's.
const sized = {
  session: Schemas.Int,
  index: Schemas.Int,
  size: Schemas.Int,
  sum: Schemas.Int64,
  data: Schemas.String
}
export const Messages = {
  up: Schemas.Map(sized),
  downRequest: Schemas.Map({ session: Schemas.Int }),
  down: Schemas.Map(sized)
}
export const room = registerMessages(Messages)

/** 'pending', 'intact', 'lost', or what went wrong ('corrupt: ...', 'refused: ...'). */
export type Status = string

/** Written by the server only: client -> server results keyed by sender address. */
export const UpResults = engine.defineComponent('custom-event-size-cap::UpResults', { json: Schemas.String })
export const UP_RESULTS_SYNC_ID = 1
export type UpState = { beat: number; clients: Record<string, { session: number; statuses: Status[] }> }
/** The server keeps results for this many senders, so the synced value stays small. */
export const MAX_SENDERS = 8

/** ASCII payload, so its UTF-8 length is its length. */
export function makePayload(size: number, session: number): string {
  let state = (size ^ session ^ 0x9e3779b9) >>> 0 || 1
  const chars = new Array<string>(size)
  for (let i = 0; i < size; i++) {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    chars[i] = String.fromCharCode(97 + (state % 26))
  }
  return chars.join('')
}

/** FNV-1a over the payload's char codes. */
export function checksum(data: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ (data.charCodeAt(i) & 0xff), 0x01000193) >>> 0
  return hash
}

/** 'intact' when `data` has the declared size and checksum. */
export function check(data: { size: number; sum: number; data: string }): Status {
  if (data.data.length !== data.size) return `corrupt: ${data.data.length} bytes instead of ${data.size}`
  const sum = checksum(data.data)
  if (sum !== data.sum) return `corrupt: checksum ${sum.toString(16)} instead of ${data.sum.toString(16)}`
  return 'intact'
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}..${address.slice(-4)}` : address
}
