import { Entity } from '@dcl/sdk/ecs'
import { Board } from '../board'
import { BURST_SIZE, Guarded, GUARDED_VALUE, room, shortAddress } from '../protocol'
import { checkPattern, makePattern } from '../pattern'
import { onTick, sceneSeconds } from '../clock'

/** Row 3, server half: answer echoes, check and return binary payloads, count bursts. */
export function startMessageChecks(board: Board, startedAt: number, onAnyMessage: (from: string) => void) {
  board.pending('msg.receive', 'needs a client: no message has arrived yet')

  const heard = (from: string | undefined): string => {
    const address = (from ?? '').toLowerCase()
    if (board.isPending('msg.receive') || board.get('msg.receive').status === 'FAIL') {
      const after = ((Date.now() - startedAt) / 1000).toFixed(0)
      board.pass('msg.receive', `first message from ${shortAddress(address)}, ${after} s after the server started`)
    }
    onAnyMessage(address)
    return address
  }
  const reply = (to: string) => (to ? { to: [to] } : undefined)

  room.onMessage('echo', (data, context) => {
    const from = heard(context?.from)
    void room.send('echoReply', { nonce: data.nonce, serverAt: Date.now(), from }, reply(from))
  })

  room.onMessage('blob', (data, context) => {
    const from = heard(context?.from)
    const verdict = checkPattern(data.bytes, data.bytes.length)
    void room.send('blobAck', { id: data.id, ok: verdict.ok, detail: verdict.detail }, reply(from))
    if (data.echo) void room.send('blobData', { id: data.id, bytes: data.bytes }, reply(from))
  })

  room.onMessage('blobRequest', (data, context) => {
    const from = heard(context?.from)
    void room.send('blobData', { id: data.id, bytes: makePattern(data.size) }, reply(from))
  })

  // Back to back in one handler, so both leave in the same tick: the over-cap one first.
  room.onMessage('blobPairRequest', (data, context) => {
    const from = heard(context?.from)
    void room.send('blobData', { id: data.bigId, bytes: makePattern(data.bigSize) }, reply(from))
    void room.send('blobData', { id: data.smallId, bytes: makePattern(data.smallSize) }, reply(from))
  })

  // A burst is judged when its last message arrives, or two seconds after its first one.
  type Burst = {
    from: string
    run: number
    total: number
    received: number
    expected: number
    firstBad: number
    deadline: number
  }
  const bursts = new Map<string, Burst>()
  const report = (burst: Burst) => {
    bursts.delete(`${burst.from}:${burst.run}`)
    const inOrder = burst.firstBad === -1 && burst.received === burst.total
    const detail =
      burst.firstBad !== -1
        ? `message ${burst.firstBad} arrived out of order`
        : burst.received === burst.total
          ? `all ${burst.total} in order`
          : `${burst.received} of ${burst.total} arrived`
    void room.send('burstUpReport', { run: burst.run, received: burst.received, inOrder, detail }, reply(burst.from))
  }
  room.onMessage('burstUp', (data, context) => {
    const from = heard(context?.from)
    const key = `${from}:${data.run}`
    let burst = bursts.get(key)
    if (!burst) {
      burst = {
        from,
        run: data.run,
        total: data.total,
        received: 0,
        expected: 0,
        firstBad: -1,
        deadline: sceneSeconds() + 2
      }
      bursts.set(key, burst)
    }
    if (data.index !== burst.expected && burst.firstBad === -1) burst.firstBad = data.index
    burst.expected = data.index + 1
    burst.received++
    if (data.index === burst.total - 1) report(burst)
  })
  onTick(() => {
    for (const burst of bursts.values()) if (sceneSeconds() >= burst.deadline) report(burst)
  })

  room.onMessage('burstDownRequest', (data, context) => {
    const from = heard(context?.from)
    const total = Math.min(data.total, BURST_SIZE * 4)
    for (let index = 0; index < total; index++)
      void room.send('burstDown', { run: data.run, index, total }, reply(from))
  })

  return { heard }
}

/**
 * Row 4, server half. The SDK accepts a client's write to a synced component unless the scene
 * refuses it in validateBeforeChange; a refused write is answered with the server's own value.
 */
export function startAuthorityCheck(board: Board, guarded: Entity, heard: (from: string | undefined) => string) {
  let rejected = 0
  let lastFrom = ''
  board.pending('authority.reject', 'needs a client: nobody has tried to write the value yet')

  Guarded.validateBeforeChange((change) => {
    rejected++
    lastFrom = change.senderAddress
    return false
  })

  room.onMessage('tamper', (_data, context) => {
    const from = heard(context?.from)
    if (rejected > 0) return
    board.pending(
      'authority.reject',
      `${shortAddress(from)} says it wrote the value; waiting for the write`,
      8,
      `${shortAddress(from)} says it wrote the value, but no write reached validateBeforeChange`
    )
  })

  let sinceCheck = 0
  onTick((dt) => {
    sinceCheck += dt
    if (sinceCheck < 1) return
    sinceCheck = 0
    const value = Guarded.get(guarded).value
    if (value !== GUARDED_VALUE) {
      board.fail('authority.reject', `the server's value was changed to "${value.slice(0, 40)}" by a client`)
    } else if (rejected > 0) {
      board.pass('authority.reject', `refused ${rejected} write(s), last from ${shortAddress(lastFrom)}; value intact`)
    }
  })

  return { rejectedWrites: () => rejected }
}
