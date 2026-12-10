import { engine } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
import { onTick, sceneSeconds } from './clock'
import {
  BURST_SIZE,
  describe,
  DirectionStats,
  emptyStats,
  judge,
  MAX_SENDERS,
  PAD,
  PREFIX,
  QUIET_SECONDS,
  record,
  room,
  shortAddress,
  UP_RESULTS_SYNC_ID,
  UpResults
} from './protocol'

type Open = { from: string; session: number; burst: number; total: number; arrivals: number[]; lastAt: number }
type DownJob = { to: string; session: number; burst: number; total: number }

export function runServer() {
  console.log(`${PREFIX} running as the authoritative server`)

  // Client -> server: counted here, published as synced state.
  const resultsEntity = engine.addEntity()
  UpResults.create(resultsEntity, { json: '{}' })
  let synced = false
  const results = new Map<string, DirectionStats>()
  const publish = () => {
    UpResults.getMutable(resultsEntity).json = JSON.stringify(Object.fromEntries(results))
  }

  const open = new Map<string, Open>()
  const finished = new Set<string>()
  const finish = (burst: Open) => {
    const key = `${burst.from}:${burst.session}:${burst.burst}`
    open.delete(key)
    finished.add(key)
    let stats = results.get(burst.from)
    if (!stats || stats.session !== burst.session) {
      if (!stats && results.size >= MAX_SENDERS) results.delete(results.keys().next().value!)
      stats = emptyStats(burst.session)
      results.set(burst.from, stats)
    }
    const result = judge(burst.burst, burst.total, burst.arrivals)
    record(stats, result)
    publish()
    console.log(`${PREFIX} server: client -> server from ${shortAddress(burst.from)} ${describe(result)}`)
  }

  room.onMessage('up', (data, context) => {
    const from = (context?.from ?? '').toLowerCase()
    const key = `${from}:${data.session}:${data.burst}`
    if (finished.has(key)) return
    let burst = open.get(key)
    if (!burst) {
      burst = { from, session: data.session, burst: data.burst, total: data.total, arrivals: [], lastAt: 0 }
      open.set(key, burst)
    }
    burst.arrivals.push(data.index)
    burst.lastAt = sceneSeconds()
    if (new Set(burst.arrivals).size === burst.total) finish(burst)
  })

  // Server -> client: at most one burst leaves per tick, so two requests never share the
  // scene's per-tick send budget.
  const jobs: DownJob[] = []
  room.onMessage('downRequest', (data, context) => {
    const to = (context?.from ?? '').toLowerCase()
    if (!to) return
    jobs.push({ to, session: data.session, burst: data.burst, total: Math.min(data.total, BURST_SIZE) })
  })

  onTick(() => {
    if (!synced) {
      try {
        // Throws until the SDK has resolved the server's own profile.
        syncEntity(resultsEntity, [UpResults.componentId], UP_RESULTS_SYNC_ID)
        synced = true
      } catch {}
    }
    for (const burst of [...open.values()]) if (sceneSeconds() - burst.lastAt >= QUIET_SECONDS) finish(burst)
    const job = jobs.shift()
    if (!job) return
    for (let index = 0; index < job.total; index++)
      void room.send(
        'down',
        { session: job.session, burst: job.burst, index, total: job.total, pad: PAD },
        { to: [job.to] }
      )
    console.log(`${PREFIX} server: sent burst #${job.burst} of ${job.total} to ${shortAddress(job.to)}`)
  })
}
