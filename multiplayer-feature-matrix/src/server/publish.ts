import { engine, Entity } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
import { Board } from '../board'
import { errorText, onTick, sceneSeconds } from '../clock'
import { RowState, SYNC_ID } from '../protocol'

// The server's verdicts reach clients as synced state: one small entity per row. A client that
// joins later gets them with the initial state, which a broadcast message would not give it.

const SYNC_RETRY_SECONDS = 15

type PendingSync = { entity: Entity; componentIds: number[]; id: number | undefined; done?: () => void }
const pendingSyncs: PendingSync[] = []
let synced = 0
let lastError: string | undefined
let gaveUp = false

/**
 * syncEntity throws until the SDK has resolved the server's own profile, so a sync that fails is
 * retried every tick for a while instead of being lost.
 */
export function syncWhenReady(entity: Entity, componentIds: number[], id?: number, done?: () => void) {
  pendingSyncs.push({ entity, componentIds, id, done })
}

function flushSyncs() {
  if (gaveUp) return
  while (pendingSyncs.length > 0) {
    const next = pendingSyncs[0]
    try {
      syncEntity(next.entity, next.componentIds, next.id)
    } catch (error) {
      lastError = errorText(error)
      if (sceneSeconds() > SYNC_RETRY_SECONDS) gaveUp = true
      return
    }
    pendingSyncs.shift()
    synced++
    next.done?.()
  }
}

export function publishRows(board: Board) {
  const entities = new Map<string, Entity>()
  board.rows.forEach((row, index) => {
    const entity = engine.addEntity()
    RowState.create(entity, { id: row.id, status: row.status, detail: row.detail, revision: row.revision })
    entities.set(row.id, entity)
    syncWhenReady(entity, [RowState.componentId], SYNC_ID.rowsBase + index)
  })

  board.onChange((row) => {
    const state = RowState.getMutable(entities.get(row.id)!)
    state.status = row.status
    state.detail = row.detail
    state.revision = row.revision
  })

  board.pending('state.publish', 'syncing the server entities', SYNC_RETRY_SECONDS + 5, 'syncEntity never succeeded')
  onTick(() => {
    flushSyncs()
    if (!board.isPending('state.publish')) return
    if (gaveUp) {
      board.fail('state.publish', `syncEntity kept failing for ${SYNC_RETRY_SECONDS} s: ${lastError}`)
    } else if (pendingSyncs.length === 0 && synced > 0) {
      board.pass(
        'state.publish',
        `syncEntity accepted all ${synced} entities queued so far, ${board.rows.length} of them these rows`
      )
    }
  })
}
