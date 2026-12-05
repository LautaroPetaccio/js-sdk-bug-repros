import { engine, Entity, EntityUtils, MeshCollider, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { ticks } from '../../clock'
import { HIGH_ENTITY_NUMBER, HighEntity } from '../../protocol'
import { syncWhenReady } from '../publish'
import { Expectation, expectRays, lane, laneRay, LAYER, RAY_X, summarize } from '../probe'

// [entity tables]
// Entity numbers far above what a small scene ever reaches, and a number handed out a second
// time. This runs last: afterwards every new entity reuses a released number at a higher version,
// which would otherwise be a second variable in every other row.
//
// The SDK only moves to a new number while no released one is free, so the numbers are raised by
// holding entities, not by creating and deleting them in a loop.

const PER_TICK = 2000
/** One filler in this many gets a Transform, so the engine has entities all the way up. */
const VISIBLE_EVERY = 50

const numberOf = (entity: Entity) => EntityUtils.fromEntityId(entity)[0]
const versionOf = (entity: Entity) => EntityUtils.fromEntityId(entity)[1]

export async function checkEntityTables(board: Board) {
  board.pending('entities.reuse-clean', 'deleting an entity', 60, 'the check did not finish')
  board.pending('entities.high-ids', 'waiting for the reuse check', 120, 'the check did not finish')
  board.pending('entities.high-raycast', 'waiting for the high entity', 150, 'the check did not finish')

  await new Promise<void>((done) => {
    board.run('entities.reuse-clean', async () => {
      try {
        await checkReuse(board)
      } finally {
        done()
      }
    })
  })
  await new Promise<void>((done) => {
    board.run(['entities.high-ids', 'entities.high-raycast'], async () => {
      try {
        await checkHighNumbers(board)
      } finally {
        done()
      }
    })
  })
}

/** A deleted entity's number comes back at the next version: with nothing of its past on it. */
async function checkReuse(board: Board) {
  const id = 'entities.reuse-clean'
  // In front of the box of the core raycast row, which is what a ray finds once the ghost is gone.
  const at = lane(0, 0)
  const behind = 8 - 0.5 - RAY_X
  const ghost = engine.addEntity()
  Transform.create(ghost, { position: Vector3.create(4, at.y, at.z) })
  MeshCollider.setBox(ghost, LAYER.core)
  HighEntity.create(ghost, { entityNumber: numberOf(ghost), entityVersion: versionOf(ghost) })
  const ray = (name: string, distance: number, entity?: Entity): Expectation => ({
    name,
    spec: laneRay(at, LAYER.core),
    expect: { distance, entity }
  })

  const before = await expectRays([ray('the entity before deletion', 4 - 0.5 - RAY_X, ghost)], 4)
  if (!before.ok) return board.fail(id, `before deleting it: ${summarize(before, '')}`)

  engine.removeEntity(ghost)
  await ticks(3)

  // The SDK hands out a released number before a new one, and nothing else here deletes entities,
  // so the next entity made is the one. It has to be taken before another probe takes it.
  let reused: Entity | undefined
  const passedOver: Entity[] = []
  for (let i = 0; i < 20 && reused === undefined; i++) {
    const candidate = engine.addEntity()
    if (numberOf(candidate) === numberOf(ghost)) reused = candidate
    else passedOver.push(candidate)
  }
  if (reused === undefined) {
    return board.na(
      id,
      `the SDK did not hand number ${numberOf(ghost)} out again in 20 new entities, so there is nothing to compare`
    )
  }
  const label = `number ${numberOf(ghost)} came back as version ${versionOf(reused)}`
  const stale = [
    Transform.has(reused) && 'Transform',
    MeshCollider.has(reused) && 'MeshCollider',
    HighEntity.has(reused) && 'a custom component'
  ].filter(Boolean)
  if (stale.length) return board.fail(id, `${label} still carrying ${stale.join(', ')}`)

  // Placed where the old one stood but with no collider: the engine must not remember one.
  Transform.create(reused, { position: Vector3.create(4, at.y, at.z) })
  await ticks(3)
  const empty = await expectRays([ray('the reused entity, no collider', behind)], 4)
  if (!empty.ok)
    return board.fail(
      id,
      `${label} and the engine still collides with the deleted entity's shape: ${summarize(empty, '')}`
    )
  MeshCollider.setBox(reused, LAYER.core)
  Transform.getMutable(reused).position.x = 5
  const fresh = await expectRays([ray('the reused entity with a new collider', 5 - 0.5 - RAY_X, reused)], 4)
  MeshCollider.deleteFrom(reused)
  board.verdict(
    id,
    fresh.ok,
    summarize(fresh, `${label} with no components, no leftover collider, and takes a new one`)
  )
}

async function checkHighNumbers(board: Board) {
  const startedAt = Date.now()
  const fillers: Entity[] = []
  let highest = 0
  let tickCount = 0
  let high: Entity | undefined
  while (high === undefined) {
    for (let i = 0; i < PER_TICK && high === undefined; i++) {
      const entity = engine.addEntity()
      highest = Math.max(highest, numberOf(entity))
      if (numberOf(entity) >= HIGH_ENTITY_NUMBER) {
        high = entity
        break
      }
      if (fillers.length % VISIBLE_EVERY === 0) Transform.create(entity, { position: Vector3.create(8, 19, 8) })
      fillers.push(entity)
    }
    tickCount++
    board.note('entities.high-ids', `holding ${fillers.length} entities, highest number ${highest}`)
    await ticks(1)
    if (tickCount > 200)
      return board.fail('entities.high-ids', `entity numbers stopped at ${highest} after ${fillers.length} entities`)
  }
  const climbMs = Date.now() - startedAt

  // In front of the box the moved-collider row left at x = 4.
  const at = lane(0, 1)
  Transform.create(high, { position: Vector3.create(2.5, at.y, at.z) })
  MeshCollider.setBox(high, LAYER.core)
  HighEntity.create(high, { entityNumber: numberOf(high), entityVersion: versionOf(high) })
  syncWhenReady(high, [HighEntity.componentId, Transform.componentId])
  await ticks(2)
  const read = HighEntity.getOrNull(high)
  const where = Transform.getOrNull(high)?.position
  const readable = read?.entityNumber === numberOf(high) && where?.x === 2.5
  const expectation: Expectation = {
    name: `entity number ${numberOf(high)}`,
    spec: laneRay(at, LAYER.core),
    expect: { distance: 2.5 - 0.5 - RAY_X, entity: high }
  }
  const hit = await expectRays([expectation], 4)

  // Released in steps as well: the engine is told about a delete for every number below.
  const held = fillers.length
  const releaseFrom = Date.now()
  let releaseTicks = 0
  while (fillers.length > 0) {
    for (const entity of fillers.splice(0, PER_TICK)) engine.removeEntity(entity)
    releaseTicks++
    await ticks(1)
  }
  const releaseMs = Date.now() - releaseFrom
  const stillReadable = HighEntity.getOrNull(high)?.entityNumber === numberOf(high)
  const stillHit = await expectRays([expectation], 4)

  board.verdict(
    'entities.high-ids',
    readable && stillReadable,
    `reached entity number ${numberOf(high)} in ${tickCount} ticks (${climbMs} ms); its components ${readable ? 'read back' : 'do NOT read back'}; ` +
      `the ${held} entities held to get there deleted in ${releaseTicks} ticks (${releaseMs} ms), after which it ${stillReadable ? 'still reads back' : 'no longer reads back'}`
  )
  if (!hit.ok) return board.fail('entities.high-raycast', summarize(hit, ''))
  board.verdict(
    'entities.high-raycast',
    stillHit.ok,
    stillHit.ok
      ? `entity number ${numberOf(high)} hit at ${(2.5 - 0.5 - RAY_X).toFixed(2)} m, before and after everything below it was deleted`
      : `hit before the entities below it were deleted; afterwards: ${summarize(stillHit, '')}`
  )
}
