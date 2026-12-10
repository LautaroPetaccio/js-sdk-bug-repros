// Joins the worlds scene host socket as throwaway wallets, prints the host's report, then runs the
// two client-authored checks of dcl-one#4025 (generation bricking and Transform pre-grafting).
//
//   node peer/peer.mjs ws://127.0.0.1:<port>/ws/<scene>      # e.g. /ws/<name>.dcl.eth or /ws/localScene
//
// Run it only against a node you operate: the checks write deliberately bad CRDT to the scene.

import { Wallet } from 'ethers'
import {
  AUTH,
  CRDT,
  INIT,
  LEAPING_GENERATION,
  PROBE_ID,
  TRANSFORM,
  brickBatch,
  decode,
  generationOf,
  graftBatch,
  numberOf,
  pack,
  probe,
  put,
  readReport,
  reuseBatch,
  SPIKE_SIGNAL
} from './protocol.mjs'

const TAG = '[worlds-scene-host-hardening]'
const url = process.argv[2]
if (!url || !/^wss?:\/\/.+\/ws\/[^/]+$/.test(url)) {
  console.error('usage: node peer/peer.mjs ws(s)://<host>/ws/<scene>')
  process.exit(2)
}
const path = new URL(url).pathname
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A simple auth chain (SIGNER, then the request signed by the same key) over the payload the host
// verifies: get:/ws/<scene>:<timestamp>:<metadata>.
async function authFrame(wallet) {
  const timestamp = String(Date.now())
  const metadata = '{}'
  const payload = ['get', path, timestamp, metadata].join(':').toLowerCase()
  const signature = await wallet.signMessage(payload)
  const headers = {
    'x-identity-auth-chain-0': JSON.stringify({ type: 'SIGNER', payload: wallet.address.toLowerCase(), signature: '' }),
    'x-identity-auth-chain-1': JSON.stringify({ type: 'ECDSA_SIGNED_ENTITY', payload, signature }),
    'x-identity-timestamp': timestamp,
    'x-identity-metadata': metadata
  }
  return Buffer.concat([Buffer.from([AUTH]), Buffer.from(JSON.stringify(headers))])
}

async function connect(label) {
  const wallet = Wallet.createRandom()
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  const peer = { label, ws, start: -1, size: 0, received: [], closed: false }
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: no Init within 15 s`)), 15000)
    ws.onopen = async () => ws.send(await authFrame(wallet))
    ws.onerror = () => reject(new Error(`${label}: socket error`))
    ws.onclose = (e) => {
      peer.closed = true
      reject(new Error(`${label}: closed before Init (${e.code} ${e.reason})`))
    }
    ws.onmessage = (event) => {
      const frame = Buffer.from(event.data)
      if (frame[0] === INIT) {
        peer.start = frame.readUInt32BE(1)
        peer.size = frame.readUInt32BE(5)
        peer.received.push(...decode(frame.subarray(13)))
        clearTimeout(timer)
        ws.onclose = () => void (peer.closed = true)
        resolve(peer)
      } else if (frame[0] === CRDT) {
        peer.received.push(...decode(frame.subarray(1)))
      }
    }
  })
  await ready
  console.log(TAG, `${label}: joined as ${wallet.address}, range [${peer.start}, ${peer.start + peer.size})`)
  return peer
}

const send = (peer, batch) => peer.ws.send(Buffer.concat([Buffer.from([CRDT]), batch]))
const close = async (peer) => {
  peer.ws.close()
  for (let i = 0; i < 40 && !peer.closed; i++) await sleep(50)
}

function latestReport(peer) {
  let report = null
  for (const m of peer.received) report = readReport(m) ?? report
  return report
}

const rows = []
function row(name, verdict, detail) {
  rows.push({ name, verdict, detail })
}

async function main() {
  const observer = await connect('observer')

  // Host-side checks the scene runs on its own as it starts.
  for (let i = 0; i < 20; i++) {
    const r = latestReport(observer)
    if (r && r.getHeaders.signed !== null) break
    await sleep(500)
  }
  const report = latestReport(observer)
  if (!report) {
    row('host report', 'NOT MEASURABLE', 'no Report from the host: is the scene hosted with its JS runtime on?')
  } else {
    const s = report.staticCrdt
    row('static main.crdt', s.verdict, `host engine holds main.crdt Markers on entities [${s.seeded.join(', ')}]`)
    const g = report.getHeaders
    row(
      'getHeaders per tick',
      g.verdict,
      g.signed === null ? 'no answer yet' : `${g.signed} of ${g.calls} calls in one tick signed`
    )
  }

  // Generation bricking: the attacker deletes / writes its own numbers at generation 65535 and one
  // past the lead, leaves, and the next player handed that slot tries to use them at generation 0.
  const attacker = await connect('attacker')
  const start = attacker.start
  send(attacker, brickBatch(start))
  await sleep(1000)
  const relayed = observer.received.filter(
    (m) => numberOf(m.entity) >= start && numberOf(m.entity) < start + 3 && generationOf(m.entity) > 0
  )
  await close(attacker)
  await sleep(500)

  const heir = await connect('heir')
  if (heir.start !== start) {
    row('generation brick', 'NOT MEASURABLE', `the next player got range ${heir.start}, not ${start}`)
  } else {
    send(heir, reuseBatch(start))
    await sleep(1000)
    // Whether a reused number is usable shows in the server ENGINE, not the relay: a dead message
    // passes server authority and is still relayed, but the engine ignores it. Read a fresh client's
    // Init snapshot (the engine state) for the heir's writes at generation 0.
    const witness = await connect('witness')
    const reached = [0, 1, 2].filter((i) =>
      witness.received.some(
        (m) => m.type === 'put' && m.componentId === PROBE_ID && m.entity === start + i && generationOf(m.entity) === 0
      )
    )
    await close(witness)
    const lost = [0, 1, 2].filter((i) => !reached.includes(i)).map((i) => start + i)
    const evidence = relayed.map((m) => `${m.type} ${numberOf(m.entity)}@${generationOf(m.entity)}`).join(', ')
    row(
      'generation brick',
      lost.length ? 'BUG REPRODUCED' : 'FIXED',
      `the attacker's bricking was relayed as [${evidence || 'nothing'}]; ` +
        (lost.length
          ? `the next player's writes to ${lost.join(', ')} are ignored by the engine`
          : 'the next player uses all three numbers') +
        ` (65535 on ${start} and ${start + 1}, ${LEAPING_GENERATION} on ${start + 2})`
    )
  }

  // Transform pre-graft: parent an entity to the first number of a client slot nobody holds.
  const holders = [observer, heir].filter((p) => !p.closed)
  const parent = Math.max(...holders.map((p) => p.start)) + heir.size
  if (parent >= 65536) {
    row('Transform pre-graft', 'NOT MEASURABLE', 'no free client slot above the joined players')
  } else {
    send(heir, graftBatch(heir.start, parent))
    await sleep(1000)
    const seen = (n) =>
      observer.received.some((m) => m.type === 'put' && m.componentId === TRANSFORM && numberOf(m.entity) === n)
    const grafted = seen(heir.start + 3)
    const control = seen(heir.start + 4)
    row(
      'Transform pre-graft',
      !control ? 'NOT MEASURABLE' : grafted ? 'BUG REPRODUCED' : 'FIXED',
      `${heir.start + 3} parented to unoccupied ${parent}: ${grafted ? 'relayed' : 'dropped'}; ` +
        `control ${heir.start + 4} parented to ROOT: ${control ? 'relayed' : 'dropped'}`
    )
  }

  // Shared tick budget, last: on a fixed host the scene is stopped. The heir asks for the spike.
  if (report) {
    send(heir, put(pack(heir.start + 5, 0), PROBE_ID, 1, probe(SPIKE_SIGNAL)))
    let r = latestReport(observer)
    for (let i = 0; i < 10 && !r?.tickBudget.survived; i++) {
      await sleep(500)
      r = latestReport(observer)
    }
    const t = r.tickBudget
    if (t.survived) {
      row('shared tick budget', 'BUG REPRODUCED', `the scene ran ${2 * t.spinMsPerPhase} ms of JS in tick ${t.spikeTick} and kept going`)
    } else if (t.spikeTick !== null) {
      row(
        'shared tick budget',
        'FIXED',
        `the scene spun ${t.spinMsPerPhase} ms in onUpdate and in setImmediate at tick ${t.spikeTick} and never reported again ` +
          `(socket ${observer.closed ? 'closed' : 'still open'}; the host logs "tick exceeded wall-clock budget")`
      )
    } else {
      row('shared tick budget', 'NOT MEASURABLE', 'the scene never saw the spike request')
    }
  }

  await close(heir)
  await close(observer)

  console.log('')
  for (const r of rows) console.log(TAG, `${r.verdict.padEnd(15)} ${r.name}: ${r.detail}`)
  const bugs = rows.filter((r) => r.verdict === 'BUG REPRODUCED').length
  console.log(TAG, bugs ? `BUG REPRODUCED: ${bugs} of ${rows.length} checks` : 'FIXED: no check reproduced')
}

main().catch((err) => {
  console.error(TAG, err.message)
  process.exit(1)
})
