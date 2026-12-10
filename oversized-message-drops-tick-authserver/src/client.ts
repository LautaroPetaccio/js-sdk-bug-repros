import { engine, TextShape, Transform } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import {
  Arrivals,
  BUDGET_SENDS,
  installTickProbe,
  listIndices,
  missingSmall,
  OVERSIZED_BYTES,
  OVERSIZED_INDEX,
  pad,
  PREFIX,
  room,
  RUN,
  ServerReport,
  ServerReportComponent,
  SMALL
} from './protocol'

type Check = { label: string; ok: boolean | null; detail: string }

export function runClient() {
  const probe = installTickProbe()
  const board = engine.addEntity()
  Transform.create(board, { position: Vector3.create(8, 2.5, 12) })
  TextShape.create(board, { text: 'WAITING: the scene room', fontSize: 1.4, textColor: Color4.White(), width: 14 })

  // tells this visit's runs apart from an earlier visit's on the server
  const session = 1 + Math.floor(Math.random() * 2_000_000_000)

  // what reached this player from the server's bursts
  const received = new Map<number, number[]>()
  const down: Record<number, Arrivals> = {}
  room.onMessage('probe', (data) => {
    if (data.session !== session) return
    const list = received.get(data.run) ?? []
    list.push(data.index)
    received.set(data.run, list)
  })
  room.onMessage('probeDone', (data) => {
    if (data.session !== session || down[data.run]) return
    down[data.run] = { ...data, received: received.get(data.run) ?? [] }
  })

  let seconds = 0
  let started = -1
  const burstTicks: Record<number, number> = {}
  const burst = (run: number, total: number, oversized: number) => {
    burstTicks[run] = probe.current()
    for (let index = 0; index < total; index++) void room.send('probe', { session, run, index, pad: pad(index, oversized) })
  }
  const upDone = (run: number) => () =>
    void room.send('probeDone', {
      session,
      run,
      total: run === RUN.upOversize ? SMALL : BUDGET_SENDS,
      oversized: run === RUN.upOversize ? OVERSIZED_INDEX : -1
    })
  const askDown = () => void room.send('downRequest', { session })
  // the oversized runs first, so a budget burst that the network throttles cannot hold them up
  const steps: { at: number; run: () => void }[] = [
    { at: 1, run: () => burst(RUN.upOversize, SMALL, OVERSIZED_INDEX) },
    { at: 2, run: upDone(RUN.upOversize) },
    { at: 3, run: askDown },
    { at: 12, run: () => burst(RUN.upBudget, BUDGET_SENDS, -1) },
    { at: 13, run: upDone(RUN.upBudget) }
  ]
  let nextRepeat = 16

  const oversizeCheck = (side: string, arrivals: Arrivals | undefined): Check => {
    const label = `${side}, ${SMALL} messages with #${OVERSIZED_INDEX} at ${OVERSIZED_BYTES / 1024} KiB`
    if (!arrivals) return { label, ok: null, detail: 'waiting for the result' }
    const missing = missingSmall(arrivals)
    const big = arrivals.received.includes(arrivals.oversized) ? 'arrived' : 'dropped'
    const small = SMALL - 1
    if (missing.length === 0) return { label, ok: true, detail: `${small} of ${small} small ones arrived; #${OVERSIZED_INDEX} ${big}` }
    return {
      label,
      ok: false,
      detail: `${small - missing.length} of ${small} small ones arrived; missing ${listIndices(missing)}; #${OVERSIZED_INDEX} ${big}`
    }
  }
  const budgetCheck = (side: string, arrivals: Arrivals | undefined, finished: boolean | null | undefined): Check => {
    const label = `${side}, ${BUDGET_SENDS} sends in one tick`
    const got = arrivals ? `${arrivals.received.length} of ${BUDGET_SENDS} arrived` : 'arrivals pending'
    if (finished === null || finished === undefined || !arrivals) {
      const tick = finished === null || finished === undefined ? 'pending' : finished ? 'ran to the end' : 'was cut short'
      return { label, ok: null, detail: `${got}; sender tick ${tick}` }
    }
    // past the 512 budget the rest is dropped on either build; what differs is the sender's tick
    return { label, ok: finished, detail: `${got}; the sender's tick ${finished ? 'ran to the end' : 'was cut short'}` }
  }
  const finishedCheck = (side: string, finished: boolean | null | undefined): Check => ({
    label: `${side}, the oversized message's tick`,
    ok: finished ?? null,
    detail: finished === null || finished === undefined ? 'pending' : finished ? 'ran to the end' : 'was cut short'
  })

  let lastText = ''
  let logged = false
  engine.addSystem((dt) => {
    seconds += dt
    if (started < 0) {
      if (!room.isReady()) return
      started = seconds
      console.log(`${PREFIX} room ready, sending the player's bursts`)
    }
    while (steps.length > 0 && steps[0].at <= seconds - started) steps.shift()!.run()

    let server: ServerReport | undefined
    for (const [, value] of engine.getEntitiesWith(ServerReportComponent)) server = JSON.parse(value.json)
    const mine = (run: number) => (server?.up[run]?.session === session ? server.up[run] : undefined)
    const serverDown = server?.downSession === session ? server.downTickFinished : undefined
    // anything lost on the way is asked for again
    if (steps.length === 0 && seconds - started >= nextRepeat) {
      nextRepeat += 3
      for (const run of [RUN.upOversize, RUN.upBudget]) if (!mine(run)) upDone(run)()
      if (!serverDown || !down[RUN.downOversize] || !down[RUN.downBudget]) askDown()
    }
    const own = (run: number) => (burstTicks[run] === undefined ? null : probe.finishedAround(burstTicks[run]))
    const checks: Check[] = [
      oversizeCheck('player -> server', mine(RUN.upOversize)),
      finishedCheck('player -> server', own(RUN.upOversize)),
      budgetCheck('player -> server', mine(RUN.upBudget), own(RUN.upBudget)),
      oversizeCheck('server -> player', down[RUN.downOversize]),
      finishedCheck('server -> player', serverDown?.[RUN.downOversize]),
      budgetCheck('server -> player', down[RUN.downBudget], serverDown?.[RUN.downBudget])
    ]

    const failed = checks.filter((c) => c.ok === false)
    const pending = checks.filter((c) => c.ok === null)
    let verdict: string
    if (failed.length > 0)
      verdict = `BUG REPRODUCED: ${failed.length} of ${checks.length} checks show a refused message taking more of its tick with it`
    else if (pending.length > 0)
      verdict = `WAITING: ${server ? '' : 'the server report (is the authoritative server running?); '}${pending.length} of ${checks.length} results pending`
    else verdict = `FIXED: ${checks.length} of ${checks.length} checks pass, only the oversized and over-budget messages were dropped`

    const lines = checks.map((c) => `${c.ok === null ? '..' : c.ok ? 'ok' : 'XX'} ${c.label}: ${c.detail}`)
    const text = `${verdict}\n\n${lines.join('\n')}`
    if (text !== lastText) {
      TextShape.getMutable(board).text = text
      lastText = text
    }
    // logged once, when every check has settled or one has failed for good
    if (!logged && pending.length === 0) {
      logged = true
      console.log(`${PREFIX} ${verdict}`)
      for (const line of lines) console.log(`${PREFIX}   ${line}`)
    }
  })
}
