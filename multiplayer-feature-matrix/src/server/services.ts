import { engine, RealmInfo } from '@dcl/sdk/ecs'
import * as network from '@dcl/sdk/network'
import { getRealm, getSceneInformation } from '~system/Runtime'
import { getHeaders, signedFetch } from '~system/SignedFetch'
import { Board } from '../board'
import { errorText, onTick, until } from '../clock'
import { Departure, shortAddress } from '../protocol'
import type { DepartureStore, Players } from './players'

// Row 7. Each service is asked once, on its own; whatever it throws or returns becomes the row's
// text. A deployment without the service fails that row and nothing else.

const SERVICE_TIMEOUT_SECONDS = 25
const ROOM_TIMEOUT_SECONDS = 60
/** Public, unauthenticated, small, and served by Decentraland. */
export const PUBLIC_PROBE_URL = 'https://peer.decentraland.org/about'
/** A syntactically valid address nobody owns, so the player rows need no player. */
const PROBE_PLAYER = '0x00000000000000000000000000000000000000a1'
const DEPARTURES_KEY = 'mp-matrix:departures'
const ENV_PROBE = 'MP_MATRIX_PROBE'

type ServerModule = typeof import('@dcl/sdk/server')

/** JSON with object keys sorted: storage keeps values as jsonb, which does not keep key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x
  )
}

export type Services = { store: DepartureStore; sceneId: () => string; realm: () => string }

export function startServiceChecks(board: Board, startedAt: number): Services {
  // Loaded here, on the server only: the module refuses to run anywhere else.
  const server: Promise<ServerModule | null> = import('@dcl/sdk/server').catch((error) => {
    console.error(`[mp-matrix] @dcl/sdk/server failed to load: ${errorText(error)}`)
    return null
  })
  let sceneId = ''
  let realm = ''

  const timed = async <T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> => {
    const from = Date.now()
    const value = await work()
    return { value, ms: Date.now() - from }
  }

  const begin = (id: string, what: string) =>
    board.pending(
      id,
      `asking ${what}`,
      SERVICE_TIMEOUT_SECONDS,
      `${what} did not answer in ${SERVICE_TIMEOUT_SECONDS} s`
    )

  begin('service.storage-world', 'the storage service')
  board.run('service.storage-world', async () => {
    const module = await server
    if (!module) return board.fail('service.storage-world', '@dcl/sdk/server did not load')
    const key = `mp-matrix:probe:${startedAt}`
    const value = { probe: startedAt, text: 'round trip' }
    const { value: steps, ms } = await timed(async () => {
      const stored = await module.Storage.set(key, value)
      const read = await module.Storage.get(key, { fresh: true })
      const deleted = await module.Storage.delete(key)
      const after = await module.Storage.get(key, { fresh: true })
      return { stored, read, deleted, after }
    })
    const problems = [
      steps.stored !== true && `set resolved ${JSON.stringify(steps.stored)}`,
      canonical(steps.read) !== canonical(value) && `get returned ${JSON.stringify(steps.read)}`,
      steps.deleted !== true && `delete resolved ${JSON.stringify(steps.deleted)}`,
      steps.after !== null && `get after delete returned ${JSON.stringify(steps.after)}`
    ].filter(Boolean)
    board.verdict(
      'service.storage-world',
      problems.length === 0,
      problems.length ? problems.join('; ') : `set, get, delete, get in ${ms} ms`
    )
  })

  begin('service.storage-player', 'the storage service')
  board.run('service.storage-player', async () => {
    const module = await server
    if (!module) return board.fail('service.storage-player', '@dcl/sdk/server did not load')
    const key = `mp-matrix:probe:${startedAt}`
    const { value: steps, ms } = await timed(async () => {
      const stored = await module.Storage.player.set(PROBE_PLAYER, key, 7)
      const read = await module.Storage.player.get(PROBE_PLAYER, key, { fresh: true })
      const deleted = await module.Storage.player.delete(PROBE_PLAYER, key)
      const after = await module.Storage.player.get(PROBE_PLAYER, key, { fresh: true })
      return { stored, read, deleted, after }
    })
    const problems = [
      steps.stored !== true && `set resolved ${JSON.stringify(steps.stored)}`,
      steps.read !== 7 && `get returned ${JSON.stringify(steps.read)}`,
      steps.deleted !== true && `delete resolved ${JSON.stringify(steps.deleted)}`,
      steps.after !== null && `get after delete returned ${JSON.stringify(steps.after)}`
    ].filter(Boolean)
    board.verdict(
      'service.storage-player',
      problems.length === 0,
      problems.length ? problems.join('; ') : `set, get, delete, get in ${ms} ms`
    )
  })

  begin('service.env-var', 'the storage service')
  board.run('service.env-var', async () => {
    const module = await server
    if (!module) return board.fail('service.env-var', '@dcl/sdk/server did not load')
    const { value, ms } = await timed(() => module.EnvVar.get(ENV_PROBE))
    // EnvVar.get resolves '' both for a variable that is not set and for a request that failed.
    if (value) board.pass('service.env-var', `${ENV_PROBE} read in ${ms} ms (${value.length} characters)`)
    else
      board.na(
        'service.env-var',
        `${ENV_PROBE} read as empty in ${ms} ms: unset, or the request failed (the API returns '' for both)`
      )
  })

  begin('service.fetch', PUBLIC_PROBE_URL)
  board.run('service.fetch', async () => {
    if (typeof fetch !== 'function') return board.fail('service.fetch', 'this runtime has no fetch')
    const { value: response, ms } = await timed(() => fetch(PUBLIC_PROBE_URL))
    const body = await response.text()
    board.verdict('service.fetch', response.ok, `HTTP ${response.status}, ${body.length} characters in ${ms} ms`)
  })

  begin('service.signed-fetch', PUBLIC_PROBE_URL)
  board.run('service.signed-fetch', async () => {
    const request = { url: PUBLIC_PROBE_URL, init: { method: 'GET', headers: {} } }
    const signer = await getHeaders(request).then(
      ({ headers }) => {
        // Only the signer's address is shown; the chain itself is a credential.
        const first = Object.entries(headers).find(([name]) => name.toLowerCase() === 'x-identity-auth-chain-0')?.[1]
        try {
          return first
            ? `signed by ${shortAddress(String(JSON.parse(first).payload).toLowerCase())}`
            : 'no auth chain in the headers'
        } catch {
          return 'an auth chain that does not parse'
        }
      },
      (error) => `getHeaders threw ${errorText(error)}`
    )
    const { value: response, ms } = await timed(() => signedFetch(request))
    board.verdict(
      'service.signed-fetch',
      response.ok && signer.startsWith('signed by'),
      `HTTP ${response.status} in ${ms} ms, ${signer}`
    )
  })

  begin('service.scene-info', 'the runtime')
  board.run('service.scene-info', async () => {
    const info = await getSceneInformation({})
    let title = ''
    let world = ''
    try {
      const metadata = JSON.parse(info.metadataJson)
      title = metadata?.display?.title ?? ''
      world = metadata?.worldConfiguration?.name ?? ''
    } catch {
      title = '(metadata does not parse)'
    }
    sceneId = info.urn
    const ok = info.urn.length > 0 && info.content.length > 0
    board.verdict(
      'service.scene-info',
      ok,
      `id ${info.urn || '(empty)'}, "${title}"${world ? `, world ${world}` : ''}, ${info.content.length} files`
    )
  })

  begin('service.realm', 'the runtime')
  board.run('service.realm', async () => {
    const { realmInfo } = await getRealm({})
    if (!realmInfo) return board.fail('service.realm', 'getRealm returned no realm')
    realm = realmInfo.realmName
    const where = `${realmInfo.realmName || '(unnamed)'} at ${realmInfo.baseUrl}${realmInfo.isPreview ? ' (preview)' : ''}`
    // The realm is only half of it: a server that never joins the scene's room serves nobody.
    board.pending(
      'service.realm',
      `${where}; waiting to join the scene room`,
      ROOM_TIMEOUT_SECONDS,
      `${where}; the server never joined the scene room`
    )
    const joined = await until(
      () => !!RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom,
      ROOM_TIMEOUT_SECONDS + 3600
    )
    if (joined)
      board.pass(
        'service.realm',
        `${where}; in the scene room ${((Date.now() - startedAt) / 1000).toFixed(1)} s after starting`
      )
  })

  return {
    sceneId: () => sceneId,
    realm: () => realm,
    store: {
      load: async () => {
        const module = await server
        if (!module) return null
        return module.Storage.get<Departure[]>(DEPARTURES_KEY, { fresh: true }).catch(() => null)
      },
      save: async (departures) => {
        const module = await server
        await module?.Storage.set(DEPARTURES_KEY, departures).catch(() => false)
      }
    }
  }
}

// ── The server clock ────────────────────────────────────────────────────────
// Not in every build: the functions are looked up at run time, and the row is N/A without them.
type ClockApi = { getPlayerLatency?: (address: string) => number | undefined }

export function startServerClockCheck(board: Board, players: Players) {
  const clock = network as unknown as ClockApi
  if (typeof clock.getPlayerLatency !== 'function') {
    board.na('service.player-latency', 'this @dcl/sdk build has no getPlayerLatency')
    return
  }
  board.pending('service.player-latency', 'needs a player: no latency to read yet')
  let armed = false
  onTick(() => {
    if (board.get('service.player-latency').status === 'PASS') return
    for (const player of players.list()) {
      const latency = clock.getPlayerLatency!(player.address)
      if (latency !== undefined) {
        board.pass('service.player-latency', `${shortAddress(player.address)} at ${latency.toFixed(0)} ms`)
        return
      }
      if (!armed) {
        armed = true
        board.pending(
          'service.player-latency',
          `waiting for ${shortAddress(player.address)}`,
          15,
          'a player is present and getPlayerLatency stayed undefined'
        )
      }
    }
  })
}
