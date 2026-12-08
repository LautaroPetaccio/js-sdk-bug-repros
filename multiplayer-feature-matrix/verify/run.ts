// Headless run of the built scene: bin/index.js is evaluated twice, once as the authoritative
// server and once as a client, each in its own vm context with its own clock, a scripted engine
// (verify/host.ts) and a simulated room between them that only hands messages over on tick
// boundaries, the way sendBinary does, and refuses a message over the engine's cap without
// dropping the rest of its tick. A scripted player joins, walks over the pad and leaves.
//
// It proves the wiring: roles, synced state, messages, authority, the player rows, timeouts. The
// rows that need a real engine or a real platform are answered by the stand-in or not at all;
// the table at the end says which. Exit code 1 when a row that must pass here does not.
import fs from 'fs'
import path from 'path'
import vm from 'vm'
import type { Entity } from '@dcl/ecs'
import { ScriptedEngine, ScriptedPlayer, Vec3 } from './host'

const ROOT = path.join(__dirname, '..')
const BUNDLE = fs.readFileSync(path.join(ROOT, 'bin', 'index.js'), 'utf8')
const SCENE_JSON = fs.readFileSync(path.join(ROOT, 'scene.json'), 'utf8')
const SERVER_ID = 'authoritative-server'
const SERVER_ADDRESS = '0x2222222222222222222222222222222222222222'
const CLIENT_ID = '0x1111111111111111111111111111111111111111'
const TICK_MS = 33
const CONNECT_AT_SECONDS = 0.5
const CLIENT_JOINS_AT_MS = 3_000
const CLIENT_LEAVES_AT_MS = Number(process.env.CLIENT_SECONDS ?? 150) * 1000
const DURATION_MS = CLIENT_LEAVES_AT_MS + 15_000
const LINK_MS = 25
/** The engine refuses one scene binary message over this, and only that message. */
const MESSAGE_CAP_BYTES = 13 * 1024 - 1 - 42
const CHURN_CLICK_AT_MS = 110_000
const VERBOSE = !!process.env.VERBOSE
// A negative control: a host that ticks the scene but never runs its own tasks. The event-loop
// canaries must fail, and everything queued behind them must still reach a verdict.
const NO_HOST_TASKS = !!process.env.NO_HOST_TASKS
const PREFIX = '[mp-matrix]'

// ── The player's script: stand, walk to the pad, wait, walk off ──────────────
const PATH: Array<{ at: number; to: Vec3 }> = [
  { at: 0, to: { x: 8, y: 0, z: 2 } },
  { at: 20, to: { x: 8, y: 0, z: 2 } },
  { at: 23, to: { x: 4, y: 0, z: 5 } },
  { at: 31, to: { x: 4, y: 0, z: 5 } },
  { at: 34, to: { x: 9, y: 0, z: 8 } },
  { at: 60, to: { x: 9, y: 0, z: 8 } },
  { at: 66, to: { x: 3, y: 0, z: 10 } }
]

function walk(seconds: number): Vec3 {
  let from = PATH[0]
  for (const step of PATH) {
    if (seconds < step.at) {
      const t = (seconds - from.at) / Math.max(step.at - from.at, 0.001)
      return {
        x: from.to.x + (step.to.x - from.to.x) * t,
        y: 0,
        z: from.to.z + (step.to.z - from.to.z) * t
      }
    }
    from = step
  }
  return from.to
}

// ── The room ────────────────────────────────────────────────────────────────
function frame(sender: string, bytes: Uint8Array) {
  const name = Buffer.from(sender, 'utf8')
  const out = new Uint8Array(1 + name.length + bytes.length)
  out[0] = name.length
  out.set(name, 1)
  out.set(bytes, 1 + name.length)
  return out
}

class Sim {
  now = 0
  participants: Participant[] = []
  messages = 0
  largestMessage = 0
  refused = 0

  route(from: Participant, bytes: Uint8Array, address: string[]) {
    this.messages++
    if (bytes.length > MESSAGE_CAP_BYTES) {
      this.refused++
      return
    }
    this.largestMessage = Math.max(this.largestMessage, bytes.length)
    // In an authoritative scene the explorer sends every client message to the server, whatever the address.
    const recipients = from.isServer
      ? this.participants.filter(
          (p) =>
            !p.isServer && p.joined && (!address.length || address.some((a) => a.toLowerCase() === p.id.toLowerCase()))
        )
      : this.participants.filter((p) => p.isServer)
    for (const to of recipients) to.inbox.push({ at: this.now + LINK_MS, bytes: frame(from.id, bytes) })
  }
}

// ── A stand-in storage service, speaking the routes @dcl/sdk/server uses ─────
const stored = new Map<string, string>()

function storageRequest(url: string, method: string, body: string | undefined) {
  const { pathname } = new URL(url)
  const reply = (status: number, payload?: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 404 ? 'Not Found' : status < 300 ? 'OK' : 'Error',
    headers: {},
    body: payload === undefined ? '' : JSON.stringify(payload)
  })
  if (!/^\/(values|players\/[^/]+\/values)\/[^/]+$/.test(pathname)) return reply(404)
  if (method === 'PUT') {
    stored.set(pathname, JSON.stringify(JSON.parse(body ?? '{}').value))
    return reply(200, {})
  }
  if (method === 'DELETE') {
    stored.delete(pathname)
    return reply(204)
  }
  return stored.has(pathname) ? reply(200, { value: JSON.parse(stored.get(pathname)!) }) : reply(404)
}

// ── One copy of the scene ───────────────────────────────────────────────────
class Participant {
  inbox: { at: number; bytes: Uint8Array }[] = []
  next = 0
  joined = false
  readonly lines: string[] = []
  readonly errors: string[] = []
  readonly host: ScriptedEngine
  private readonly exports: { onStart(): Promise<void>; onUpdate(dt: number): Promise<void> }
  private readonly ContextUint8Array: Uint8ArrayConstructor
  private started = false

  constructor(
    private readonly sim: Sim,
    readonly id: string,
    readonly isServer: boolean,
    players: ScriptedPlayer[]
  ) {
    this.host = new ScriptedEngine(players, CONNECT_AT_SECONDS)
    const say =
      (sink: string[]) =>
      (...args: unknown[]) => {
        const line = args
          .map((arg) => (typeof arg === 'string' ? arg : arg instanceof Error ? String(arg.stack) : safeJson(arg)))
          .join(' ')
        sink.push(line)
        if (VERBOSE) console.log(`${isServer ? 'S' : 'C'} ${(sim.now / 1000).toFixed(2)} ${line}`)
      }
    const context = vm.createContext({
      console: {
        log: say(this.lines),
        info: say(this.lines),
        debug: say(this.lines),
        warn: say(this.lines),
        error: say(this.errors)
      },
      TextEncoder,
      TextDecoder,
      WebAssembly,
      __wall: () => sim.now + 1_800_000_000_000
    })
    vm.runInContext(
      `{ const RealDate = Date
         globalThis.Date = class extends RealDate {
           constructor(...args) { args.length ? super(...args) : super(__wall()) }
           static now() { return __wall() }
         } }`,
      context
    )
    this.ContextUint8Array = vm.runInContext('Uint8Array', context)
    const toContext = (bytes: Uint8Array) => new this.ContextUint8Array(bytes)

    const modules: Record<string, Record<string, (body: any) => Promise<unknown>>> = {
      '~system/EngineApi': {
        isServer: async () => ({ isServer }),
        crdtGetState: async () => ({ hasEntities: false, data: (await this.host.frame(undefined, 0)).map(toContext) }),
        crdtSendToRenderer: async (body: { data: Uint8Array }) => ({
          data: (await this.host.frame(Uint8Array.from(body.data), TICK_MS / 1000)).map(toContext)
        }),
        sendBatch: async () => ({ events: [] }),
        subscribe: async () => ({}),
        unsubscribe: async () => ({})
      },
      '~system/CommunicationsController': {
        sendBinary: async (request: { peerData: { data: Uint8Array[]; address: string[] }[] }) => {
          for (const message of request.peerData) {
            for (const data of message.data) sim.route(this, Uint8Array.from(data), [...message.address])
          }
          const ready = this.inbox.filter((m) => m.at <= sim.now)
          this.inbox = this.inbox.filter((m) => m.at > sim.now)
          return { data: ready.map((m) => toContext(m.bytes)) }
        }
      },
      '~system/UserIdentity': {
        getUserData: async () => ({
          data: {
            userId: isServer ? SERVER_ADDRESS : id,
            displayName: 'verify',
            publicKey: id,
            hasConnectedWeb3: true,
            version: 1
          }
        })
      },
      '~system/Runtime': {
        getRealm: async () => ({
          realmInfo: {
            baseUrl: 'http://localhost:8000',
            realmName: 'LocalPreview',
            networkId: 1,
            commsAdapter: 'offline',
            isPreview: true
          }
        }),
        getSceneInformation: async () => ({
          urn: 'b64-headless-verify',
          baseUrl: 'http://localhost:8000/content/contents/',
          metadataJson: SCENE_JSON,
          content: [{ file: 'bin/index.js', hash: 'b64-index' }]
        }),
        readFile: async (body: { fileName: string }) => {
          const file = path.join(ROOT, body.fileName)
          if (!file.startsWith(ROOT) || !fs.existsSync(file)) throw new Error(`file not found: ${body.fileName}`)
          return { content: toContext(fs.readFileSync(file)), hash: 'b64-file' }
        }
      },
      '~system/SignedFetch': {
        signedFetch: async (body: { url: string; init?: { method?: string; body?: string } }) => {
          if (!body.url.startsWith('http://localhost:8000/')) throw new Error('the headless runner has no network')
          return storageRequest(body.url, body.init?.method ?? 'GET', body.init?.body)
        },
        getHeaders: async () => ({
          headers: {
            'x-identity-auth-chain-0': JSON.stringify({ type: 'SIGNER', payload: SERVER_ADDRESS, signature: '' })
          }
        })
      }
    }
    const require = (name: string) => {
      const known = modules[name]
      if (!name.startsWith('~system/')) throw new Error(`the scene required ${name}`)
      return new Proxy(known ?? {}, {
        get: (target, key: string) =>
          target[key] ??
          (async () => Promise.reject(new Error(`${name}.${key} is not available in the headless runner`)))
      })
    }
    const module = { exports: {} as Participant['exports'] }
    vm.runInContext(`(function (require, module, exports) {${BUNDLE}\n})`, context, { filename: 'bin/index.js' })(
      require,
      module,
      module.exports
    )
    this.exports = module.exports
  }

  async update() {
    if (!this.started) {
      this.started = true
      await this.exports.onStart()
    }
    await this.exports.onUpdate(TICK_MS / 1000)
  }
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

// ── What this run can and cannot show ───────────────────────────────────────
type Verdict = { status: string; detail: string }
const ROW_LINE = /^\[mp-matrix\] (server|client) (PASS|FAIL|N\/A)\s+(\S+)(?: \[[^\]]+\])? - (.*)$/

function verdicts(lines: string[], side: string): Map<string, Verdict> {
  const rows = new Map<string, Verdict>()
  for (const line of lines) {
    const match = line.match(ROW_LINE)
    if (match && match[1] === side) rows.set(match[3], { status: match[2], detail: match[4] })
  }
  return rows
}

/** Rows that depend on nothing but the SDK, the two copies of the scene and the room between them. */
const WIRING: Record<string, string[]> = {
  client: [
    'core/server.heartbeat',
    'core/server.state-sync',
    'core/state.entity',
    'core/state.update',
    'core/state.motion',
    'core/msg.echo',
    'core/msg.blob-16',
    'core/msg.blob-1024',
    'core/msg.blob-12288',
    'core/msg.burst-up',
    'core/msg.burst-down',
    'core/authority.reverted',
    'core/players.seen',
    'core/players.position',
    'canary/bridge.msg-limit-up',
    'canary/bridge.msg-limit-down',
    'canary/bridge.oversize-up',
    'canary/bridge.oversize-down',
    'canary/bridge.component-payload',
    'canary/bulk.sync-10',
    'canary/bulk.sync-500',
    'canary/bulk.sync-2000',
    'canary/entities.high-sync'
  ],
  server: [
    'core/state.publish',
    'core/msg.receive',
    'core/authority.reject',
    'core/players.join',
    'core/players.position',
    'core/players.leave',
    'core/longevity.tick-rate',
    'canary/host.wasm-instantiate',
    'canary/host.wasm-compile',
    'canary/host.microtasks',
    'canary/host.timer',
    'canary/pace.rate',
    'canary/pace.dt-drift',
    'canary/pace.timer-1s',
    'canary/pace.timer-5s',
    'canary/bulk.write-10',
    'canary/bulk.write-500',
    'canary/bulk.write-2000',
    'canary/entities.high-ids',
    'canary/player.profile',
    'canary/player.cadence',
    'canary/memory.churn'
  ]
}

/**
 * Rows the stand-in engine or the stand-in storage answers. They must pass too: that shows each
 * row asks its question correctly and accepts a right answer. It says nothing about a real engine.
 */
const STAND_IN: Record<string, string[]> = {
  client: [],
  server: [
    'core/physics.trigger-enter',
    'core/physics.trigger-exit',
    'core/physics.raycast',
    'core/physics.collider-moved',
    'core/service.storage-world',
    'core/service.storage-player',
    'core/service.scene-info',
    'core/service.realm',
    'canary/pace.engine-info',
    'canary/bridge.readfile-64k',
    'canary/bridge.readfile-2m',
    'canary/bulk.raycast-10',
    'canary/bulk.raycast-500',
    'canary/bulk.raycast-2000',
    'canary/entities.high-raycast',
    'canary/entities.reuse-clean',
    'canary/collider.box.scale1',
    'canary/collider.box.rescale',
    'canary/collider.box.instances',
    'canary/collider.box.readd',
    'canary/collider.box.mask',
    'canary/collider.model.scale1',
    'canary/collider.model.rescale',
    'canary/collider.model.instances',
    'canary/collider.model.readd',
    'canary/collider.model.hide-show',
    'canary/collider.model.mask',
    'canary/collider.degenerate',
    'canary/anim.model-loaded',
    'canary/anim.collider-moves',
    'canary/tween.move',
    'canary/tween.texture-move',
    'canary/tween.write-after-end',
    'canary/conflict.raycast-reissue',
    'canary/player.parented',
    'canary/player.avatar-attach',
    'canary/media.components'
  ]
}

async function main() {
  const sim = new Sim()
  const avatar = (entity: number): ScriptedPlayer => ({
    entity: entity as Entity,
    address: CLIENT_ID,
    name: 'verify',
    position: (seconds) => walk(seconds)
  })
  // On the server the player exists from the moment the client joins until it leaves.
  const onServer: ScriptedPlayer = {
    ...avatar(256),
    position: () =>
      sim.now >= CLIENT_JOINS_AT_MS && sim.now < CLIENT_LEAVES_AT_MS
        ? walk((sim.now - CLIENT_JOINS_AT_MS) / 1000)
        : null
  }
  const server = new Participant(sim, SERVER_ID, true, [onServer])
  const client = new Participant(sim, CLIENT_ID, false, [avatar(1)])
  sim.participants = [server, client]
  client.next = CLIENT_JOINS_AT_MS
  let clicked = false

  for (;;) {
    const clientActive = client.next < CLIENT_LEAVES_AT_MS
    const p = clientActive && client.next < server.next ? client : server
    if (p.next > DURATION_MS) break
    sim.now = p.next
    if (p === client) client.joined = true
    else if (!clientActive) client.joined = false
    // The player clicks the memory-churn button once everything unattended has had its turn.
    if (p === client && !clicked && sim.now >= CHURN_CLICK_AT_MS) clicked = client.host.click('memory churn')
    await p.update()
    // An engine drains the scene's promise jobs and runs its host tasks between ticks. Without
    // this the WebAssembly rows time out, which is the failure they exist to catch.
    if (!NO_HOST_TASKS) await new Promise((resolve) => setImmediate(resolve))
    p.next += TICK_MS
  }

  let failed = 0
  let asserted = 0
  for (const participant of [client, server]) {
    const side = participant.isServer ? 'server' : 'client'
    const rows = verdicts(participant.lines, side)
    console.log(`\n${side.toUpperCase()} rows, as the ${side} logged them:`)
    const dumped = participant.lines.filter((line) => line.startsWith(`${PREFIX} ${side} board `))
    const order = dumped
      .map((line) => line.match(/board \S+\s+(\S+)/)?.[1])
      .filter((id): id is string => !!id && id.includes('/'))
    const ids = [...new Set([...order, ...rows.keys()])]
    for (const id of ids) {
      const row = rows.get(id) ?? { status: 'PENDING', detail: 'no verdict by the end of the run' }
      const kind = WIRING[side].includes(id) ? 'wiring' : STAND_IN[side].includes(id) ? 'stand-in' : 'none'
      if (kind !== 'none') {
        asserted++
        if (row.status !== 'PASS') failed++
      }
      const mark = kind === 'none' ? ' ' : row.status !== 'PASS' ? 'x' : kind === 'wiring' ? '+' : '~'
      console.log(`  ${mark} ${row.status.padEnd(7)} ${id.padEnd(34)} ${row.detail}`)
    }
    const escaped = participant.errors.filter((line) => !line.includes('Failed to fetch environment variable'))
    if (escaped.length) {
      console.log(`  console.error on the ${side} (${escaped.length}):`)
      for (const line of escaped.slice(0, 8)) console.log(`    ${line.split('\n')[0].slice(0, 200)}`)
    }
  }

  console.log('\nTHE BOARD, as the client drew it:')
  const texts = client.host
    .texts()
    .filter((t) => /^(PASS|FAIL|PENDING|N\/A|\.\.\.) /.test(t.text) || t.text.includes('feature matrix'))
  // North wall first (left to right, top to bottom), then the east wall.
  const wall = (t: { position: Vec3 }) => (t.position.x > 15 ? 1 : 0)
  const column = (t: { position: Vec3 }) => (wall(t) === 0 ? (t.position.x < 8 ? 0 : 1) : t.position.z > 8 ? 0 : 1)
  texts.sort((a, b) => wall(a) - wall(b) || column(a) - column(b) || b.position.y - a.position.y)
  for (const t of texts) console.log(`  ${t.text.replace(/\n/g, '\n  ')}`)

  console.log(
    `\n${sim.messages} room messages, largest delivered ${sim.largestMessage} bytes, ${sim.refused} refused over the ${MESSAGE_CAP_BYTES} B cap; ${(DURATION_MS / 1000).toFixed(0)} simulated seconds.`
  )
  console.log(
    '  + needs only the SDK, the two copies of the scene and the room   ~ answered by the stand-in engine or storage'
  )
  console.log('  unmarked: needs a real platform, a second player, or an API this build lacks; not judged here')
  console.log(
    failed === 0
      ? `OK: all ${asserted} marked rows pass.`
      : `FAILED: ${failed} of the ${asserted} marked rows did not pass (marked x).`
  )
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  process.exit(2)
})
