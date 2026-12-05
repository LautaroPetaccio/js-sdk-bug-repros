import { engine, Entity, MeshRenderer, RealmInfo, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import * as network from '@dcl/sdk/network'
import { isStateSyncronized } from '@dcl/sdk/network'
import { Board } from '../board'
import { BLOB_SIZES } from '../catalog'
import { onTick, sceneSeconds, seconds, ticks, until } from '../clock'
import { checkPattern, formatBytes, makePattern } from '../pattern'
import {
  BURST_SIZE,
  CONNECT_TIMEOUT_SECONDS,
  Departure,
  Departures,
  Guarded,
  HEARTBEAT_STALE_SECONDS,
  HELLO_SECONDS,
  insidePad,
  MESSAGE_RETRY_SECONDS,
  MESSAGE_TIMEOUT_SECONDS,
  Mover,
  room,
  Roster,
  RosterEntry,
  ServerStatus,
  shortAddress,
  WALK_METRES
} from '../protocol'

export type Heartbeat = { tick: number; uptimeMs: number; startedAt: number; receivedAt: number }

export type ClientFacts = {
  /** The player's own address, once the explorer has reported it. */
  address: () => string
  lastHeartbeat: () => Heartbeat | undefined
  status: () => ReturnType<typeof ServerStatus.getOrNull>
  restarts: () => number
  walked: () => number
}

function first<T>(component: { getOrNull(entity: Entity): T | null }, entities: Iterable<[Entity, unknown]>): T | null {
  for (const [entity] of entities) return component.getOrNull(entity)
  return null
}

export function startClientCore(board: Board, address: () => string): ClientFacts {
  const startedAt = Date.now()
  const sinceStart = () => ((Date.now() - startedAt) / 1000).toFixed(1)
  const readStatus = () => first(ServerStatus, engine.getEntitiesWith(ServerStatus))

  let heartbeat: Heartbeat | undefined
  let restarts = 0
  room.onMessage('heartbeat', (data) => {
    if (heartbeat && heartbeat.startedAt !== data.startedAt) restarts++
    heartbeat = { tick: data.tick, uptimeMs: data.uptimeMs, startedAt: data.startedAt, receivedAt: Date.now() }
  })

  const comms = () =>
    RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom ? 'in the scene room' : 'not in the scene room'

  // ── 1. Server is running at all ───────────────────────────────────────────
  board.pending('server.heartbeat', 'listening', CONNECT_TIMEOUT_SECONDS)
  board.pending('server.state-sync', 'waiting for the initial state', CONNECT_TIMEOUT_SECONDS)
  let firstHeartbeatAfter: string | undefined
  let lastSequence = -1
  let lastSequenceAt = 0
  let syncedAfter: string | undefined

  // ── 2. Server-to-client state ─────────────────────────────────────────────
  const stateTimeout = CONNECT_TIMEOUT_SECONDS + 15
  board.pending('state.entity', 'waiting for the server entities', stateTimeout)
  board.pending('state.update', 'waiting for a change', stateTimeout)
  board.pending('state.motion', 'waiting for the mover', stateTimeout)
  let firstSequence: number | undefined
  let sequenceChanges = 0
  const moverXs: number[] = []
  let moverUpdates = 0

  let sinceSlow = 0
  onTick((dt) => {
    sinceSlow += dt
    if (sinceSlow < 0.25) return
    sinceSlow = 0
    const now = Date.now()
    const status = readStatus()

    if (status && status.sequence !== lastSequence) {
      if (firstSequence === undefined) firstSequence = status.sequence
      else sequenceChanges++
      lastSequence = status.sequence
      lastSequenceAt = now
    }

    const heardAt = Math.max(heartbeat?.receivedAt ?? 0, lastSequenceAt)
    if (heardAt > 0) {
      firstHeartbeatAfter ??= sinceStart()
      const late =
        Number(firstHeartbeatAfter) > CONNECT_TIMEOUT_SECONDS ? `, over the ${CONNECT_TIMEOUT_SECONDS} s limit` : ''
      const via = [heartbeat && 'message', lastSequenceAt > 0 && 'synced state'].filter(Boolean).join(' and ')
      const tick = heartbeat?.tick ?? status?.tick ?? 0
      const uptime = Math.round((heartbeat?.uptimeMs ?? status?.uptimeMs ?? 0) / 1000)
      const silentFor = (now - heardAt) / 1000
      if (silentFor > HEARTBEAT_STALE_SECONDS) {
        board.fail('server.heartbeat', `server silent for ${silentFor.toFixed(0)} s; last tick ${tick}, ${comms()}`)
      } else {
        board.pass(
          'server.heartbeat',
          `tick ${tick}, up ${uptime} s, by ${via}; first after ${firstHeartbeatAfter} s${late}`
        )
      }
    } else {
      board.note('server.heartbeat', `no heartbeat message and no synced status after ${sinceStart()} s; ${comms()}`)
    }

    if (isStateSyncronized()) {
      syncedAfter ??= sinceStart()
      board.pass('server.state-sync', `state received after ${syncedAfter} s`)
    } else {
      board.note('server.state-sync', `no state from the server after ${sinceStart()} s; ${comms()}`)
    }

    let moverSeen = false
    for (const [entity] of engine.getEntitiesWith(Mover)) {
      const transform = Transform.getOrNull(entity)
      if (!transform) continue
      moverSeen = MeshRenderer.has(entity)
      const x = +transform.position.x.toFixed(2)
      if (moverXs[moverXs.length - 1] !== x) {
        moverXs.push(x)
        moverUpdates++
        if (moverXs.length > 40) moverXs.shift()
      }
    }
    if (status && moverSeen)
      board.pass('state.entity', `status entity and the moving box arrived after ${syncedAfter ?? sinceStart()} s`)
    else
      board.note(
        'state.entity',
        `status ${status ? 'present' : 'missing'}, moving box ${moverSeen ? 'present' : 'missing'}; ${comms()}`
      )

    if (sequenceChanges >= 2) board.pass('state.update', `status sequence went ${firstSequence} -> ${lastSequence}`)
    else board.note('state.update', `${sequenceChanges} change(s) to the status seen so far`)

    const range = moverXs.length ? Math.max(...moverXs) - Math.min(...moverXs) : 0
    if (moverUpdates >= 5 && range >= 1)
      board.pass('state.motion', `box moved across ${range.toFixed(1)} m in ${moverUpdates} updates`)
    else board.note('state.motion', `${moverUpdates} position update(s), range ${range.toFixed(1)} m`)
  })

  // ── 3. Client-to-server messages and back ─────────────────────────────────
  const messageIds = ['msg.echo', ...BLOB_SIZES.map((size) => `msg.blob-${size}`), 'msg.burst-up', 'msg.burst-down']
  for (const id of messageIds) {
    board.pending(
      id,
      'waiting for the room',
      CONNECT_TIMEOUT_SECONDS + MESSAGE_TIMEOUT_SECONDS,
      'the room never became ready, so nothing was sent'
    )
  }
  void (async () => {
    await until(() => room.isReady(), 3600)
    board.run('msg.echo', checkEcho)
    await until(() => !board.isPending('msg.echo'), MESSAGE_TIMEOUT_SECONDS + 10)
    for (const size of BLOB_SIZES) {
      board.run(`msg.blob-${size}`, () => checkBlob(size))
      await until(() => !board.isPending(`msg.blob-${size}`), MESSAGE_TIMEOUT_SECONDS + 1)
    }
    board.run('msg.burst-up', checkBurstUp)
    await until(() => !board.isPending('msg.burst-up'), MESSAGE_TIMEOUT_SECONDS + 1)
    board.run('msg.burst-down', checkBurstDown)
  })()

  const echoReplies = new Map<number, { serverAt: number; from: string; receivedAt: number }>()
  room.onMessage('echoReply', (data) =>
    echoReplies.set(data.nonce, { serverAt: data.serverAt, from: data.from, receivedAt: Date.now() })
  )
  let nonce = 0

  async function checkEcho() {
    const wanted = 5
    board.pending('msg.echo', 'pinging', MESSAGE_TIMEOUT_SECONDS + 5, `fewer than ${wanted} echoes came back`)
    const latencies: number[] = []
    let from = ''
    let sent = 0
    const deadline = sceneSeconds() + MESSAGE_TIMEOUT_SECONDS
    while (latencies.length < wanted && sceneSeconds() < deadline) {
      const mine = ++nonce
      const sentAt = Date.now()
      sent++
      void room.send('echo', { nonce: mine, sentAt })
      if (await until(() => echoReplies.has(mine), MESSAGE_RETRY_SECONDS)) {
        const reply = echoReplies.get(mine)!
        latencies.push(reply.receivedAt - sentAt)
        from = reply.from
      }
      board.note('msg.echo', `${latencies.length} of ${sent} answered`)
      await seconds(0.3)
    }
    if (latencies.length < wanted)
      return board.fail('msg.echo', `${latencies.length} of ${sent} echoes answered in ${MESSAGE_TIMEOUT_SECONDS} s`)
    latencies.sort((a, b) => a - b)
    board.pass(
      'msg.echo',
      `${wanted} of ${sent} answered; round trip ${latencies[0]} / ${latencies[2]} / ${latencies[wanted - 1]} ms (min / median / max); ` +
        `the server names you ${shortAddress(from)}`
    )
  }

  const blobAcks = new Map<number, { ok: boolean; detail: string }>()
  const blobData = new Map<number, number[]>()
  room.onMessage('blobAck', (data) => blobAcks.set(data.id, { ok: data.ok, detail: data.detail }))
  room.onMessage('blobData', (data) => blobData.set(data.id, data.bytes))
  let blobId = 0

  async function checkBlob(size: number) {
    const id = `msg.blob-${size}`
    board.pending(id, 'sending', MESSAGE_TIMEOUT_SECONDS, 'no answer from the server')
    const bytes = makePattern(size)
    const deadline = sceneSeconds() + MESSAGE_TIMEOUT_SECONDS - 1
    let attempts = 0
    while (sceneSeconds() < deadline) {
      const mine = ++blobId
      const sentAt = Date.now()
      attempts++
      void room.send('blob', { id: mine, echo: true, bytes })
      const answered = await until(() => blobAcks.has(mine) && blobData.has(mine), MESSAGE_RETRY_SECONDS)
      const ack = blobAcks.get(mine)
      const back = blobData.get(mine)
      blobData.delete(mine)
      if (!answered) {
        board.note(id, `attempt ${attempts}: ${ack ? 'the server got it but its echo did not arrive' : 'no answer'}`)
        continue
      }
      const echo = checkPattern(back!, size)
      const tries = attempts > 1 ? `, on attempt ${attempts}` : ''
      if (!ack!.ok) return board.fail(id, `the server received it wrong: ${ack!.detail}`)
      if (!echo.ok) return board.fail(id, `the server received it intact but the echo came back wrong: ${echo.detail}`)
      return board.pass(id, `${formatBytes(size)} exact both ways in ${Date.now() - sentAt} ms${tries}`)
    }
    board.fail(id, `${attempts} attempts, no complete answer in ${MESSAGE_TIMEOUT_SECONDS} s`)
  }

  const burstReports = new Map<number, { received: number; inOrder: boolean; detail: string }>()
  room.onMessage('burstUpReport', (data) => burstReports.set(data.run, data))
  let burstRun = 0

  async function checkBurstUp() {
    board.pending('msg.burst-up', 'sending', MESSAGE_TIMEOUT_SECONDS, 'the server never reported on the burst')
    const run = ++burstRun
    for (let index = 0; index < BURST_SIZE; index++) void room.send('burstUp', { run, index, total: BURST_SIZE })
    if (!(await until(() => burstReports.has(run), MESSAGE_TIMEOUT_SECONDS - 1))) return
    const report = burstReports.get(run)!
    board.verdict(
      'msg.burst-up',
      report.inOrder && report.received === BURST_SIZE,
      `server counted ${report.received} of ${BURST_SIZE}: ${report.detail}`
    )
  }

  const burstsDown = new Map<number, number[]>()
  room.onMessage('burstDown', (data) => {
    if (!burstsDown.has(data.run)) burstsDown.set(data.run, [])
    burstsDown.get(data.run)!.push(data.index)
  })

  async function checkBurstDown() {
    board.pending('msg.burst-down', 'asking', MESSAGE_TIMEOUT_SECONDS, 'the burst from the server never completed')
    const run = ++burstRun
    void room.send('burstDownRequest', { run, total: BURST_SIZE })
    await until(() => (burstsDown.get(run)?.length ?? 0) >= BURST_SIZE, MESSAGE_TIMEOUT_SECONDS - 2)
    await ticks(2)
    const got = burstsDown.get(run) ?? []
    const firstBad = got.findIndex((value, index) => value !== index)
    const ok = got.length === BURST_SIZE && firstBad === -1
    board.verdict(
      'msg.burst-down',
      ok,
      ok
        ? `all ${BURST_SIZE} in order`
        : firstBad !== -1
          ? `${got.length} arrived; position ${firstBad} holds message ${got[firstBad]}`
          : `${got.length} of ${BURST_SIZE} arrived`
    )
  }

  // ── 4. Server authority ───────────────────────────────────────────────────
  board.pending('authority.reverted', 'waiting for the server value', stateTimeout, 'the server value never arrived')
  board.run('authority.reverted', async () => {
    const findGuarded = () => {
      for (const [entity] of engine.getEntitiesWith(Guarded)) return entity
      return undefined
    }
    if (!(await until(() => findGuarded() !== undefined && room.isReady(), 3600))) return
    await seconds(2)
    const entity = findGuarded()!
    const before = Guarded.get(entity).value
    const mine = `overwritten by ${shortAddress(address() || 'a client')}`
    const wroteAt = Date.now()
    Guarded.getMutable(entity).value = mine
    void room.send('tamper', { value: mine })
    board.pending('authority.reverted', 'wrote the value; waiting for the server to undo it', 10)
    const reverted = await until(() => Guarded.getOrNull(entity)?.value === before, 9)
    const status = readStatus()
    if (reverted) {
      await seconds(1.5)
      const refused = readStatus()?.rejectedWrites ?? 0
      return board.pass(
        'authority.reverted',
        `put back to "${before}" after ${Date.now() - wroteAt} ms; the server counts ${refused} refused write(s)`
      )
    }
    const accepted = status?.guardedValue === mine
    board.fail(
      'authority.reverted',
      accepted
        ? 'the server accepted the write: its own value is now the client one'
        : `the local value is still the client one after 9 s; the server holds "${status?.guardedValue ?? 'unknown'}" and sent no correction`
    )
  })

  // ── 5. Players as seen by the server ──────────────────────────────────────
  let walked = 0
  let lastPosition: Vector3 | undefined
  onTick(() => {
    const position = Transform.getOrNull(engine.PlayerEntity)?.position
    if (!position) return
    if (lastPosition) {
      const step = Vector3.distance(position, lastPosition)
      // A teleport is not a walk.
      if (step > 0.01 && step < 3) walked += step
    }
    lastPosition = Vector3.clone(position)
  })

  let sinceHello = HELLO_SECONDS
  onTick((dt) => {
    sinceHello += dt
    if (sinceHello < HELLO_SECONDS || !room.isReady() || !lastPosition) return
    sinceHello = 0
    void room.send('hello', { position: lastPosition, walked, onPad: insidePad(lastPosition) })
  })

  board.pending('players.seen', 'waiting for the room', CONNECT_TIMEOUT_SECONDS + 20, 'the room never became ready')
  board.pending('players.position', `walk ${WALK_METRES} m`)
  board.pending('players.departure', 'needs a second player to leave, or leave and come back yourself')
  let readyAt: number | undefined
  let walkArmed = false
  let sinceRoster = 0
  onTick((dt) => {
    sinceRoster += dt
    if (sinceRoster < 0.5) return
    sinceRoster = 0
    const me = address()

    const rosterJson = first(Roster, engine.getEntitiesWith(Roster))?.json
    let mine: RosterEntry | undefined
    if (rosterJson && me) {
      try {
        mine = (JSON.parse(rosterJson) as RosterEntry[]).find((entry) => entry.address === me)
      } catch {}
    }

    if (room.isReady() && readyAt === undefined) {
      readyAt = sceneSeconds()
      if (board.isPending('players.seen')) board.pending('players.seen', 'waiting to appear on the server roster', 20)
    }
    if (mine) {
      board.pass(
        'players.seen',
        `the server has you as entity ${mine.entity}${mine.name ? `, "${mine.name}"` : ''}, ${shortAddress(me)}`
      )
    } else if (readyAt !== undefined) {
      board.note(
        'players.seen',
        `${me ? shortAddress(me) : 'your address (still unknown here)'} is not on the server roster`
      )
    }

    const serverWalked = mine?.travelled ?? 0
    const where = mine?.position ? `(${mine.position.map((v) => v.toFixed(1)).join(', ')})` : 'no position'
    if (mine && serverWalked >= WALK_METRES) {
      board.pass('players.position', `the server saw you walk ${serverWalked.toFixed(1)} m and has you at ${where}`)
    } else if (walked >= WALK_METRES && !walkArmed) {
      walkArmed = true
      board.pending('players.position', 'you walked far enough; waiting for the server to see it', 10)
    } else if (walkArmed) {
      board.note(
        'players.position',
        `you walked ${walked.toFixed(1)} m; the server saw ${serverWalked.toFixed(1)} m and has you at ${where}`
      )
    } else {
      board.note(
        'players.position',
        `walk ${WALK_METRES} m: ${walked.toFixed(1)} m so far, the server saw ${serverWalked.toFixed(1)} m`
      )
    }

    const departuresJson = first(Departures, engine.getEntitiesWith(Departures))?.json
    if (departuresJson) {
      try {
        const departures = JSON.parse(departuresJson) as Departure[]
        const last = departures[departures.length - 1]
        if (last) {
          const who = last.address === me ? 'you' : shortAddress(last.address)
          board.pass(
            'players.departure',
            `${departures.length} on the log; last: ${who} at ${new Date(last.at).toISOString()} after ${last.stayedSeconds} s`
          )
        }
      } catch {}
    }
  })

  // ── 7. The server clock, client half ──────────────────────────────────────
  const clock = network as unknown as { getServerTime?: () => number | undefined }
  if (typeof clock.getServerTime !== 'function') {
    board.na('service.server-time', 'this @dcl/sdk build has no getServerTime')
  } else {
    board.pending(
      'service.server-time',
      'waiting for the first clock reply',
      CONNECT_TIMEOUT_SECONDS + 15,
      'getServerTime stayed undefined'
    )
    onTick(() => {
      if (!board.isPending('service.server-time')) return
      const now = clock.getServerTime!()
      if (now !== undefined)
        board.pass(
          'service.server-time',
          `server time ${new Date(now).toISOString()}, ${(now - Date.now()).toFixed(0)} ms from the local clock`
        )
    })
  }

  return {
    address,
    lastHeartbeat: () => heartbeat,
    status: readStatus,
    restarts: () => restarts,
    walked: () => walked
  }
}
