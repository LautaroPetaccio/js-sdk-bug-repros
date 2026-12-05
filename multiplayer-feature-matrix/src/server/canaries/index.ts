import { Board } from '../../board'
import { Players } from '../players'
import { seconds } from '../../clock'
import { enqueue } from '../sequence'
import { checkAnimation } from './animation'
import { checkReadFile, publishBigPayload } from './bridge'
import { createBulkPool, startBulkCanary } from './bulk'
import { startColliderCanary } from './colliders'
import { checkEntityTables } from './entities'
import { startHostCanary } from './host'
import { checkMedia } from './media'
import { startMemoryCanary } from './memory'
import { measurePace } from './pace'
import { startPlayerCanary } from './players'
import { checkRaycastReissue, checkTextureTween, checkTweens } from './tweens'

// The engine canaries: behaviour of the server engine that a change made for speed could break
// without any feature above noticing. Each row carries the kind of change it guards (see
// src/catalog.ts), so a failing row names its suspect.

/** Queued first: ten quiet seconds, before anything loads the tick. */
export function startQuietCanaries(board: Board): Promise<void> {
  startHostCanary(board)
  publishBigPayload()
  enqueue('creating the bulk entities', createBulkPool)
  // The promise settles when the window is over, or abandoned: nothing waits on it for ever.
  return new Promise((over) => {
    enqueue('tick pacing: 10 quiet seconds', () => measurePace(board).finally(over), 25)
    void seconds(30).then(over)
  })
}

/** Queued after the core physics rows, cheapest first; the entity-table check goes last. */
export function startCanaries(
  board: Board,
  players: Players,
  heard: (from: string | undefined) => string,
  quietWindowOver: Promise<void>
) {
  const step = (name: string, ids: string[], check: () => Promise<void>) =>
    enqueue(name, () => new Promise<void>((done) => board.run(ids, () => check().finally(done))))

  startPlayerCanary(board, players)
  startMemoryCanary(board, heard)
  enqueue('reading the deployed test files', () => checkReadFile(board), 75)
  startColliderCanary(board)
  step('animated collider', ['anim.model-loaded', 'anim.collider-moves'], () => checkAnimation(board))
  step('move tween', ['tween.move', 'tween.write-after-end'], () => checkTweens(board))
  step('texture tween', ['tween.texture-move'], () => checkTextureTween(board))
  step('raycast re-issued on one entity', ['conflict.raycast-reissue'], () => checkRaycastReissue(board))
  step('media components', ['media.components'], () => checkMedia(board))
  startBulkCanary(board, heard, quietWindowOver)
  enqueue('entity numbers past 40000', () => checkEntityTables(board), 180)
}
