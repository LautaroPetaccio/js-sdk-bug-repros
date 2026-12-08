import { engine, Schemas } from '@dcl/sdk/ecs'
import { registerMessages } from '@dcl/sdk/network'

// Everything both sides have to agree on: the synced components the server owns, the messages,
// the fixed ids of the synced entities, and the limits each row is judged against.

// ── Limits ──────────────────────────────────────────────────────────────────
/** A client must hear from the server within this long of starting. */
export const CONNECT_TIMEOUT_SECONDS = 30
/** One message round trip, including its retries. */
export const MESSAGE_TIMEOUT_SECONDS = 15
export const MESSAGE_RETRY_SECONDS = 4
export const BURST_SIZE = 50
export const HEARTBEAT_SECONDS = 1
/** A heartbeat older than this means the server went silent. */
export const HEARTBEAT_STALE_SECONDS = 6
export const HELLO_SECONDS = 2
/** How far a player has to walk before the position rows judge what the server saw. */
export const WALK_METRES = 3
/** A server ticking slower than this, or pausing longer than MAX_TICK_GAP_MS, fails the tick rows. */
export const MIN_TICK_HZ = 5
export const MAX_TICK_GAP_MS = 1000
/** The SDK drops any single synced component update larger than this (LIVEKIT_MAX_SIZE). */
export const SYNC_MESSAGE_CAP_BYTES = 12 * 1024
/**
 * The engine refuses any single scene binary message larger than this (13 KiB less its own
 * framing), on purpose. Counted on what the scene hands to sendBinary, envelope included.
 */
export const BINARY_MESSAGE_CAP_BYTES = 13 * 1024 - 1 - 42
/** Room left for the envelope around a blob's bytes (type, event name, timestamp, fields). */
export const BLOB_HEADROOM_BYTES = 64
/** The largest blob payload that still fits under the cap. */
export const BLOB_FIT_BYTES = BINARY_MESSAGE_CAP_BYTES - BLOB_HEADROOM_BYTES
/** Sizes tried, in order, up to and just past the cap. The last one is expected to be refused. */
export const BLOB_LADDER = [4 * 1024, 8 * 1024, 12 * 1024, BLOB_FIT_BYTES, 13 * 1024]
/** A payload well over the cap, sent next to a small one to see the small one still arrive. */
export const OVERSIZE_BYTES = 16 * 1024
export const PAYLOAD_BYTES = 6 * 1024
export const PAYLOAD_TEXT = 'payload éñ 漢字 \u{1F600} | '.repeat(64)
export const HIGH_ENTITY_NUMBER = 40000

// ── World layout ────────────────────────────────────────────────────────────
export const PAD = { x: 4, z: 5, size: 3 }
export const CHURN_BUTTON = { x: 12, y: 1, z: 5 }
export const MOVER = { y: 1, z: 9, centerX: 8, reach: 3 }
export const GUARDED_VALUE = 'owned by the server'

export function insidePad(position: { x: number; z: number }): boolean {
  return Math.abs(position.x - PAD.x) < PAD.size / 2 && Math.abs(position.z - PAD.z) < PAD.size / 2
}

// ── Synced components, all written by the server only ───────────────────────
export const ServerStatus = engine.defineComponent('mp-matrix::ServerStatus', {
  startedAt: Schemas.Double,
  tick: Schemas.Int,
  uptimeMs: Schemas.Double,
  sequence: Schemas.Int,
  players: Schemas.Int,
  tickHz: Schemas.Float,
  maxGapMs: Schemas.Int,
  worstGapMs: Schemas.Int,
  rejectedWrites: Schemas.Int,
  guardedValue: Schemas.String,
  sceneId: Schemas.String,
  realm: Schemas.String,
  activity: Schemas.String
})

/** One server row. One small entity per row, so no update comes near the 12 KiB cap. */
export const RowState = engine.defineComponent('mp-matrix::RowState', {
  id: Schemas.String,
  status: Schemas.String,
  detail: Schemas.String,
  revision: Schemas.Int
})

/** The value a client tries to overwrite for the authority rows. */
export const Guarded = engine.defineComponent('mp-matrix::Guarded', { value: Schemas.String })

/** Marks the entity whose Transform the server moves. */
export const Mover = engine.defineComponent('mp-matrix::Mover', { step: Schemas.Int })

export type RosterEntry = {
  address: string
  name: string
  entity: number
  position: [number, number, number] | null
  travelled: number
  seconds: number
}
export const Roster = engine.defineComponent('mp-matrix::Roster', { json: Schemas.String })

export type Departure = { address: string; at: number; stayedSeconds: number; serverStartedAt: number }
export const Departures = engine.defineComponent('mp-matrix::Departures', { json: Schemas.String })

export const BulkCounter = engine.defineComponent('mp-matrix::BulkCounter', {
  index: Schemas.Int,
  generation: Schemas.Int
})

export const BigPayload = engine.defineComponent('mp-matrix::BigPayload', {
  bytes: Schemas.Array(Schemas.Byte),
  text: Schemas.String
})

export const HighEntity = engine.defineComponent('mp-matrix::HighEntity', {
  entityNumber: Schemas.Int,
  entityVersion: Schemas.Int
})

// Fixed ids for the entities the server syncs, so they are named the same on every participant.
export const SYNC_ID = { status: 1, guarded: 2, mover: 3, roster: 4, departures: 5, payload: 6, rowsBase: 1000 }

// ── Messages ────────────────────────────────────────────────────────────────
export const Messages = {
  // server -> everyone, once a second
  heartbeat: Schemas.Map({ tick: Schemas.Int, uptimeMs: Schemas.Double, startedAt: Schemas.Double }),
  // client -> server, every HELLO_SECONDS: where the client thinks its player is
  hello: Schemas.Map({ position: Schemas.Vector3, walked: Schemas.Float, onPad: Schemas.Boolean }),
  echo: Schemas.Map({ nonce: Schemas.Int, sentAt: Schemas.Double }),
  echoReply: Schemas.Map({ nonce: Schemas.Int, serverAt: Schemas.Double, from: Schemas.String }),
  // client -> server bytes; the server checks them and, when `echo` is set, sends them back
  blob: Schemas.Map({ id: Schemas.Int, echo: Schemas.Boolean, bytes: Schemas.Array(Schemas.Byte) }),
  blobAck: Schemas.Map({ id: Schemas.Int, ok: Schemas.Boolean, detail: Schemas.String }),
  blobRequest: Schemas.Map({ id: Schemas.Int, size: Schemas.Int }),
  blobData: Schemas.Map({ id: Schemas.Int, bytes: Schemas.Array(Schemas.Byte) }),
  // client -> server: answer with an over-cap blobData and then a small one, in the same tick
  blobPairRequest: Schemas.Map({
    bigId: Schemas.Int,
    bigSize: Schemas.Int,
    smallId: Schemas.Int,
    smallSize: Schemas.Int
  }),
  burstUp: Schemas.Map({ run: Schemas.Int, index: Schemas.Int, total: Schemas.Int }),
  burstUpReport: Schemas.Map({
    run: Schemas.Int,
    received: Schemas.Int,
    inOrder: Schemas.Boolean,
    detail: Schemas.String
  }),
  burstDownRequest: Schemas.Map({ run: Schemas.Int, total: Schemas.Int }),
  burstDown: Schemas.Map({ run: Schemas.Int, index: Schemas.Int, total: Schemas.Int }),
  // client -> server: "I just wrote to the Guarded value"
  tamper: Schemas.Map({ value: Schemas.String }),
  // client -> server: write `count` BulkCounter updates in one tick
  bulkRequest: Schemas.Map({ count: Schemas.Int }),
  bulkStarted: Schemas.Map({ count: Schemas.Int, generation: Schemas.Int }),
  // client -> server: run the opt-in memory churn
  churnRequest: Schemas.Map({})
}

// Registered at import, before either side adds a handler.
export const room = registerMessages(Messages)

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}..${address.slice(-4)}` : address
}
