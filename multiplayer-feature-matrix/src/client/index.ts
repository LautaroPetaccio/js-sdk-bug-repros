import { engine, PlayerIdentityData, RealmInfo } from '@dcl/sdk/ecs'
import { myProfile } from '@dcl/sdk/network'
import { getRealm, getSceneInformation } from '~system/Runtime'
import { Board, formatRow, PREFIX, Status } from '../board'
import { ROWS } from '../catalog'
import { onTick, sceneSeconds } from '../clock'
import { RowState, shortAddress } from '../protocol'
import { startClientCanaries } from './canaries'
import { startClientCore } from './core'
import { buildReadout, ShownRow, shownFromBoard } from './readout'

const BOARD_DUMP_SECONDS = [90, 300]
const STATUSES: Status[] = ['PASS', 'FAIL', 'PENDING', 'N/A']

export function runClient(): Board {
  console.log(`${PREFIX} client started at ${new Date().toISOString()}`)
  const board = new Board('client')
  const readout = buildReadout()

  const address = () =>
    (PlayerIdentityData.getOrNull(engine.PlayerEntity)?.address ?? myProfile.userId ?? '').toLowerCase()
  const facts = startClientCore(board, address)

  // What this explorer says about the scene it is running, for the header.
  let scene = 'reading...'
  let realm = 'reading...'
  void getSceneInformation({}).then(
    (info) => {
      let world = ''
      try {
        world = JSON.parse(info.metadataJson)?.worldConfiguration?.name ?? ''
      } catch {}
      scene = `${info.urn || '(no id)'}${world ? `, world ${world}` : ''}`
    },
    () => (scene = '(not readable)')
  )
  void getRealm({}).then(
    ({ realmInfo }) =>
      (realm = realmInfo ? `${realmInfo.realmName}${realmInfo.isPreview ? ' (preview)' : ''}` : '(none)'),
    () => (realm = '(not readable)')
  )

  // The server's rows, as they arrive in synced state. Each is logged once per verdict here too,
  // so a client console alone shows both halves.
  const serverDefs = ROWS.filter((row) => row.side === 'server')
  const serverRows = new Map<string, { status: Status; detail: string }>()
  startClientCanaries(board, (id) => serverRows.get(id), readout)

  const dumps = [...BOARD_DUMP_SECONDS]
  let sinceRender = 1
  onTick((dt) => {
    sinceRender += dt
    if (sinceRender < 0.5) return
    sinceRender = 0

    for (const [, state] of engine.getEntitiesWith(RowState)) {
      if (!STATUSES.includes(state.status as Status)) continue
      const known = serverRows.get(state.id)
      const status = state.status as Status
      if (known?.status !== status && status !== 'PENDING') {
        const def = serverDefs.find((row) => row.id === state.id)
        if (def) console.log(formatRow({ ...def, status, detail: state.detail }, 'server (seen by client)'))
      }
      serverRows.set(state.id, { status, detail: state.detail })
    }

    const status = facts.status()
    const heartbeat = facts.lastHeartbeat()
    const startedAt = heartbeat?.startedAt ?? status?.startedAt
    const serverLine = startedAt
      ? `server: started ${new Date(startedAt).toISOString()}, up ${Math.round((heartbeat?.uptimeMs ?? status?.uptimeMs ?? 0) / 1000)} s, ` +
        `tick ${heartbeat?.tick ?? status?.tick}` +
        (status
          ? `, ${status.tickHz.toFixed(1)} ticks/s (gap ${status.maxGapMs} ms, worst ${status.worstGapMs} ms), sees ${status.players} player(s), now: ${status.activity}`
          : ', no synced status')
      : 'server: nothing heard from it yet'
    const comms = RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom
      ? 'in the scene room'
      : 'not in the scene room'
    readout.setHeader([
      `multiplayer feature matrix - rendered by the client ${shortAddress(address()) || '(address unknown)'}, ${comms}, ${Math.round(sceneSeconds())} s in`,
      `scene ${scene} | realm ${realm}${status?.sceneId ? ` | the server says: scene ${status.sceneId}, realm ${status.realm || '?'}` : ''}`,
      `${serverLine}${facts.restarts() ? ` | SERVER RESTARTED ${facts.restarts()} time(s) since you entered` : ''}`
    ])

    const shown: ShownRow[] = board.rows.map(shownFromBoard)
    for (const def of serverDefs) {
      const row = serverRows.get(def.id)
      shown.push(
        row
          ? { def, status: row.status, detail: row.detail }
          : { def, status: 'WAITING', detail: 'no report from the server yet' }
      )
    }
    readout.show(shown)

    if (dumps.length > 0 && sceneSeconds() >= dumps[0]) {
      const reason = `${dumps.shift()} s after start`
      board.dump(reason)
      console.log(
        `${PREFIX} server board as this client has it (${reason}): ${serverRows.size} of ${serverDefs.length} rows reported`
      )
      for (const def of serverDefs) {
        const row = serverRows.get(def.id)
        if (row)
          console.log(formatRow({ ...def, status: row.status, detail: row.detail }, 'server (seen by client) board'))
      }
    }
  })

  return board
}
