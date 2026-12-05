import { engine } from '@dcl/sdk/ecs'
import { Board, Status } from '../board'
import { BULK_SIZES } from '../catalog'
import { seconds, ticks, until } from '../clock'
import { checkPattern, formatBytes, makePattern } from '../pattern'
import {
  BigPayload,
  BLOB_LADDER,
  BulkCounter,
  CONNECT_TIMEOUT_SECONDS,
  HIGH_ENTITY_NUMBER,
  HighEntity,
  PAYLOAD_BYTES,
  PAYLOAD_TEXT,
  room,
  SYNC_MESSAGE_CAP_BYTES
} from '../protocol'
import type { Readout } from './readout'

// The client half of the engine canaries: the rows only a receiver can judge.

const LADDER_STEP_SECONDS = 6
const BULK_TIMEOUT_SECONDS = 20

export type ServerRows = (id: string) => { status: Status; detail: string } | undefined

export function startClientCanaries(board: Board, serverRow: ServerRows, readout: Readout) {
  readout.onChurnClick(() => void room.send('churnRequest', {}))

  startMessageLimits(board)
  startPayloadCheck(board)
  startBulkCheck(board)
  startHighEntityCheck(board, serverRow)
}

// ── [binary bridge] the largest message, each way ───────────────────────────
// The SDK neither caps nor splits a message; the room's transport decides. The ladder climbs
// until a size is not answered, which is the limit to report, not a failure of this row. Wrong
// bytes at any size are.
function startMessageLimits(board: Board) {
  const waiting = 'waiting for the room and the smaller round trips'
  board.pending('bridge.msg-limit-up', waiting)
  board.pending('bridge.msg-limit-down', waiting)

  const acks = new Map<number, { ok: boolean; detail: string }>()
  const data = new Map<number, number[]>()
  room.onMessage('blobAck', (message) => acks.set(message.id, message))
  room.onMessage('blobData', (message) => data.set(message.id, message.bytes))
  // Ids far from the ones the core rows use on the same two messages.
  let nextId = 1_000_000

  type Step = (size: number) => Promise<{ ok: boolean; detail: string } | undefined>

  async function climb(id: string, direction: string, step: Step) {
    const sizes = [16 * 1024, ...BLOB_LADDER]
    board.pending(id, 'climbing', (sizes.length + 2) * (LADDER_STEP_SECONDS + 2), 'the ladder never finished')
    let largest = 0
    for (const size of sizes) {
      board.note(
        id,
        `trying ${formatBytes(size)}; ${largest ? `${formatBytes(largest)} arrived intact` : 'nothing confirmed yet'}`
      )
      const answer = await step(size)
      if (answer === undefined) {
        // An oversized packet must cost that packet, not the connection.
        await seconds(1)
        const alive = await step(16)
        const after = alive?.ok
          ? 'the room still answers afterwards'
          : 'and the room has NOT answered a 16 B message since'
        const verdict = `largest ${direction} intact: ${largest ? formatBytes(largest) : 'none'}; ${formatBytes(size)} was not answered in ${LADDER_STEP_SECONDS} s; ${after}`
        return board.verdict(id, largest >= 16 * 1024 && !!alive?.ok, verdict)
      }
      if (!answer.ok) return board.fail(id, `${formatBytes(size)} arrived damaged: ${answer.detail}`)
      largest = size
      await seconds(0.5)
    }
    board.pass(id, `${formatBytes(largest)} ${direction} intact, the largest size tried: no limit found`)
  }

  const up: Step = async (size) => {
    const mine = nextId++
    void room.send('blob', { id: mine, echo: false, bytes: makePattern(size) })
    return (await until(() => acks.has(mine), LADDER_STEP_SECONDS)) ? acks.get(mine) : undefined
  }
  const down: Step = async (size) => {
    const mine = nextId++
    void room.send('blobRequest', { id: mine, size })
    if (!(await until(() => data.has(mine), LADDER_STEP_SECONDS))) return undefined
    const bytes = data.get(mine)!
    data.delete(mine)
    return checkPattern(bytes, size)
  }

  void (async () => {
    await until(() => room.isReady(), 3600)
    // Last of the client's own traffic: after the core message rows and the bulk rows, so a
    // transport that reacts badly to an oversized packet cannot take those down with it.
    await until(() => !board.isPending('msg.burst-down'), 120)
    await until(() => BULK_SIZES.every((count) => !board.isPending(`bulk.sync-${count}`)), 240)
    await seconds(1)
    board.run('bridge.msg-limit-up', () => climb('bridge.msg-limit-up', 'to the server', up))
    await until(() => !board.isPending('bridge.msg-limit-up'), 120)
    await seconds(1)
    board.run('bridge.msg-limit-down', () => climb('bridge.msg-limit-down', 'from the server', down))
  })()
}

// ── [binary bridge] a large value in a synced component ─────────────────────
function startPayloadCheck(board: Board) {
  const id = 'bridge.component-payload'
  board.pending(id, 'waiting for the component', CONNECT_TIMEOUT_SECONDS + 20, 'the component never arrived')
  board.run(id, async () => {
    const find = () => {
      for (const [, payload] of engine.getEntitiesWith(BigPayload)) return payload
      return undefined
    }
    if (!(await until(() => find() !== undefined, 3600))) return
    const payload = find()!
    const bytes = checkPattern(payload.bytes, PAYLOAD_BYTES)
    const textOk = payload.text === PAYLOAD_TEXT
    board.verdict(
      id,
      bytes.ok && textOk,
      bytes.ok && textOk
        ? `${formatBytes(PAYLOAD_BYTES)} of bytes and ${PAYLOAD_TEXT.length} characters of text intact (the SDK drops a synced value over ${formatBytes(SYNC_MESSAGE_CAP_BYTES)})`
        : `${bytes.ok ? 'bytes intact' : `bytes: ${bytes.detail}`}; text ${textOk ? 'intact' : `differs (${payload.text.length} characters, expected ${PAYLOAD_TEXT.length})`}`
    )
  })
}

// ── [many updates in one tick] ──────────────────────────────────────────────
function startBulkCheck(board: Board) {
  for (const count of BULK_SIZES) board.pending(`bulk.sync-${count}`, 'waiting for the room')
  const started = new Map<number, { generation: number; at: number }>()
  room.onMessage('bulkStarted', (message) =>
    started.set(message.count, { generation: message.generation, at: Date.now() })
  )

  const tally = (count: number, generation: number) => {
    let known = 0
    let current = 0
    for (const [, counter] of engine.getEntitiesWith(BulkCounter)) {
      if (counter.index >= count) continue
      known++
      if (counter.generation === generation) current++
    }
    return { known, current }
  }

  async function check(count: number) {
    const id = `bulk.sync-${count}`
    board.pending(
      id,
      'waiting for the entities',
      45,
      `fewer than ${count} of the server's bulk entities reached this client`
    )
    if (!(await until(() => tally(count, -1).known >= count, 44))) return
    started.delete(count)
    board.pending(id, 'asked the server to write', BULK_TIMEOUT_SECONDS + 15, 'the server never said it wrote')
    void room.send('bulkRequest', { count })
    if (!(await until(() => started.has(count), BULK_TIMEOUT_SECONDS + 14))) return
    const { generation, at } = started.get(count)!
    const complete = await until(() => tally(count, generation).current === count, BULK_TIMEOUT_SECONDS)
    const seen = tally(count, generation)
    board.verdict(
      id,
      complete,
      complete
        ? `all ${count} values at generation ${generation}, ${Date.now() - at} ms after the server said it wrote them`
        : `${seen.current} of ${count} values reached generation ${generation} in ${BULK_TIMEOUT_SECONDS} s`
    )
  }

  void (async () => {
    await until(() => room.isReady(), 3600)
    await seconds(3)
    for (const count of BULK_SIZES) {
      board.run(`bulk.sync-${count}`, () => check(count))
      await until(() => !board.isPending(`bulk.sync-${count}`), 120)
      await ticks(10)
    }
  })()
}

// ── [entity tables] ─────────────────────────────────────────────────────────
function startHighEntityCheck(board: Board, serverRow: ServerRows) {
  const id = 'entities.high-sync'
  board.pending(id, 'the server runs its entity-table check last')
  board.run(id, async () => {
    const find = () => {
      for (const [entity, high] of engine.getEntitiesWith(HighEntity)) {
        if (high.entityNumber >= HIGH_ENTITY_NUMBER) return { entity, high }
      }
      return undefined
    }
    const serverDone = () => {
      const status = serverRow('entities.high-ids')?.status
      return status === 'PASS' || status === 'FAIL'
    }
    if (!(await until(() => find() !== undefined || serverDone(), 3600))) return
    if (!find()) {
      board.pending(
        id,
        'the server has its high-numbered entity; waiting for it here',
        15,
        'the server made the entity and it never arrived here'
      )
      if (!(await until(() => find() !== undefined, 14))) return
    }
    const { entity, high } = find()!
    board.pass(
      id,
      `the server's entity number ${high.entityNumber} (version ${high.entityVersion}) arrived, as local entity ${entity}`
    )
  })
}
