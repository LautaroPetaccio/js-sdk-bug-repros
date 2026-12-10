import { engine } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
import { onTick, sceneSeconds } from './clock'
import {
  check,
  checksum,
  makePayload,
  MAX_SENDERS,
  PREFIX,
  room,
  SEND_GAP_SECONDS,
  shortAddress,
  SIZES,
  Status,
  UP_RESULTS_SYNC_ID,
  UpResults,
  UpState
} from './protocol'

/** Republished this often, so an update lost with a refused send is replaced. */
const BEAT_SECONDS = 2

type DownJob = { to: string; session: number; next: number; at: number }

export function runServer() {
  console.log(`${PREFIX} running as the authoritative server`)

  // Client -> server: checked here, published as synced state.
  const resultsEntity = engine.addEntity()
  UpResults.create(resultsEntity, { json: JSON.stringify({ beat: 0, clients: {} }) })
  let synced = false
  const state: UpState = { beat: 0, clients: {} }
  const publish = () => {
    UpResults.getMutable(resultsEntity).json = JSON.stringify(state)
  }

  room.onMessage('up', (data, context) => {
    const from = (context?.from ?? '').toLowerCase()
    if (!SIZES[data.index]) return
    let client = state.clients[from]
    if (!client || client.session !== data.session) {
      const senders = Object.keys(state.clients)
      if (!client && senders.length >= MAX_SENDERS) delete state.clients[senders[0]]
      client = { session: data.session, statuses: SIZES.map((): Status => 'pending') }
      state.clients[from] = client
    }
    const status = check(data)
    client.statuses[data.index] = status
    publish()
    console.log(`${PREFIX} server: client -> server ${SIZES[data.index].label} from ${shortAddress(from)}: ${status}`)
  })

  // Server -> client: one size per tick, SEND_GAP_SECONDS apart.
  const jobs: DownJob[] = []
  room.onMessage('downRequest', (data, context) => {
    const to = (context?.from ?? '').toLowerCase()
    if (!to) return
    jobs.push({ to, session: data.session, next: 0, at: sceneSeconds() })
  })

  let lastBeat = 0
  onTick(() => {
    if (!synced) {
      try {
        // Throws until the SDK has resolved the server's own profile.
        syncEntity(resultsEntity, [UpResults.componentId], UP_RESULTS_SYNC_ID)
        synced = true
      } catch {}
    }
    if (sceneSeconds() - lastBeat >= BEAT_SECONDS) {
      lastBeat = sceneSeconds()
      state.beat++
      publish()
    }
    const job = jobs[0]
    if (!job || sceneSeconds() < job.at) return
    const size = SIZES[job.next]
    const data = makePayload(size.bytes, job.session)
    const sent = `server -> client ${size.label} to ${shortAddress(job.to)}`
    try {
      room
        .send(
          'down',
          { session: job.session, index: job.next, size: size.bytes, sum: checksum(data), data },
          { to: [job.to] }
        )
        .catch((error) => console.log(`${PREFIX} server: ${sent} refused: ${error}`))
      console.log(`${PREFIX} server: sent ${sent}`)
    } catch (error) {
      console.log(`${PREFIX} server: ${sent} refused: ${error}`)
    }
    job.next++
    job.at = sceneSeconds() + SEND_GAP_SECONDS
    if (job.next >= SIZES.length) jobs.shift()
  })
}
