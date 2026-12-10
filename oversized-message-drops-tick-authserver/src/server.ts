import { engine } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
import {
  BUDGET_SENDS,
  installTickProbe,
  missingSmall,
  OVERSIZED_INDEX,
  pad,
  PREFIX,
  room,
  RUN,
  SERVER_REPORT_SYNC_ID,
  ServerReport,
  ServerReportComponent,
  SMALL
} from './protocol'

const REPUBLISH_SECONDS = 5

export function runServer() {
  const probe = installTickProbe()
  const report: ServerReport = {
    up: {},
    downSession: 0,
    downTickFinished: { [RUN.downOversize]: null, [RUN.downBudget]: null }
  }
  const entity = engine.addEntity()
  ServerReportComponent.create(entity, { json: JSON.stringify(report) })
  let synced = false
  let dirty = false

  // what each player session sent in each run
  const received = new Map<string, number[]>()
  room.onMessage('probe', (data) => {
    const key = `${data.session}:${data.run}`
    const list = received.get(key) ?? []
    list.push(data.index)
    received.set(key, list)
  })
  room.onMessage('probeDone', (data) => {
    if (report.up[data.run]?.session === data.session) return
    const key = `${data.session}:${data.run}`
    const arrivals = { ...data, received: received.get(key) ?? [] }
    received.delete(key)
    report.up[data.run] = arrivals
    console.log(
      `${PREFIX} server got ${arrivals.received.length} of ${data.total} from run ${data.run}; ` +
        `small ones missing: ${missingSmall(arrivals).length}`
    )
    dirty = true
  })

  // The server's bursts towards the player that asked, each in a tick of its own.
  type Step = { at: number; run: () => void }
  let steps: Step[] = []
  let seconds = 0
  let burstThisTick = false
  const burstTicks: Record<number, number> = {}
  const burst = (to: string, session: number, run: number, total: number, oversized: number) => {
    burstThisTick = true
    burstTicks[run] = probe.current()
    for (let index = 0; index < total; index++)
      void room.send('probe', { session, run, index, pad: pad(index, oversized) }, { to: [to] })
  }
  const done = (to: string, session: number, run: number, total: number, oversized: number) => () =>
    void room.send('probeDone', { session, run, total, oversized }, { to: [to] })
  room.onMessage('downRequest', (data, context) => {
    const to = context?.from
    if (!to || steps.length > 0 || report.downSession === data.session) return
    console.log(`${PREFIX} server sending its two bursts to ${to}`)
    report.downSession = data.session
    report.downTickFinished = { [RUN.downOversize]: null, [RUN.downBudget]: null }
    delete burstTicks[RUN.downOversize]
    delete burstTicks[RUN.downBudget]
    dirty = true
    const s = data.session
    const at = seconds
    steps = [
      { at: at + 0.5, run: () => burst(to, s, RUN.downOversize, SMALL, OVERSIZED_INDEX) },
      { at: at + 1.5, run: done(to, s, RUN.downOversize, SMALL, OVERSIZED_INDEX) },
      { at: at + 2.5, run: () => burst(to, s, RUN.downBudget, BUDGET_SENDS, -1) },
      { at: at + 3.5, run: done(to, s, RUN.downBudget, BUDGET_SENDS, -1) },
      // repeated in case one is lost
      { at: at + 5.5, run: done(to, s, RUN.downOversize, SMALL, OVERSIZED_INDEX) },
      { at: at + 6, run: done(to, s, RUN.downBudget, BUDGET_SENDS, -1) }
    ]
  })

  let sincePublish = 0
  engine.addSystem((dt) => {
    seconds += dt
    sincePublish += dt
    burstThisTick = false
    if (!synced) {
      // throws until the SDK knows the server's own identity
      try {
        syncEntity(entity, [ServerReportComponent.componentId], SERVER_REPORT_SYNC_ID)
        synced = true
      } catch {}
    }
    while (steps.length > 0 && steps[0].at <= seconds) steps.shift()!.run()
    for (const run of [RUN.downOversize, RUN.downBudget]) {
      if (report.downTickFinished[run] !== null || burstTicks[run] === undefined) continue
      const finished = probe.finishedAround(burstTicks[run])
      if (finished === null) continue
      report.downTickFinished[run] = finished
      console.log(`${PREFIX} server's burst tick for run ${run} ${finished ? 'ran to the end' : 'was cut short'}`)
      dirty = true
    }
    // a CRDT update sent in a burst tick would fall past the send budget, so never publish then;
    // republished now and then in case one was lost anyway
    if (burstThisTick || !(dirty || sincePublish >= REPUBLISH_SECONDS)) return
    ServerReportComponent.getMutable(entity).json = JSON.stringify(report)
    dirty = false
    sincePublish = 0
  })
}
