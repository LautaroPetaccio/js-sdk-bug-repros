import { engine, Entity, MeshCollider, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { BULK_SIZES } from '../../catalog'
import { ticks } from '../../clock'
import { BulkCounter, MAX_TICK_GAP_MS, room, shortAddress } from '../../protocol'
import { syncWhenReady } from '../publish'
import { castAll, DISTANCE_TOLERANCE, lane, LAYER, PLUS_X, RAY_X, RaySpec } from '../probe'
import { enqueue } from '../sequence'
import { tickWindow } from '../tickmeter'

// [many updates in one tick]
// Both directions of a full tick. Scene to engine and on to clients: N component writes made in
// one tick, which a client counts. Engine to scene: N raycasts issued in one tick, all of whose
// results have to come back.

const CREATE_PER_TICK = 100
const POOL = Math.max(...BULK_SIZES)

const pool: Entity[] = []

/**
 * The entities the write rows update, made before the quiet window so a client that is already
 * there has them when it asks. Without a fixed id: syncEntity scans every synced entity to check
 * that a fixed id is free.
 */
export async function createBulkPool() {
  while (pool.length < POOL) {
    for (let i = 0; i < CREATE_PER_TICK && pool.length < POOL; i++) {
      const entity = engine.addEntity()
      BulkCounter.create(entity, { index: pool.length, generation: 0 })
      syncWhenReady(entity, [BulkCounter.componentId])
      pool.push(entity)
    }
    await ticks(1)
  }
}

export function startBulkCanary(
  board: Board,
  heard: (from: string | undefined) => string,
  quietWindowOver: Promise<void>
) {
  let generation = 0

  for (const count of BULK_SIZES) board.pending(`bulk.write-${count}`, 'needs a client to ask for the writes')
  room.onMessage('bulkRequest', (data, context) => {
    const from = heard(context?.from)
    if (!BULK_SIZES.includes(data.count as (typeof BULK_SIZES)[number])) return
    const id = `bulk.write-${data.count}`
    board.pending(id, `writing for ${shortAddress(from)}`, 40, 'the write never happened')
    // Not queued behind the other checks: a client is waiting. It only stays out of the quiet window.
    board.run(id, async () => {
      await quietWindowOver
      if (pool.length < data.count) return board.fail(id, `only ${pool.length} bulk entities exist`)
      generation++
      const mine = generation
      const from0 = Date.now()
      for (let i = 0; i < data.count; i++) BulkCounter.getMutable(pool[i]).generation = mine
      const writeMs = Date.now() - from0
      void room.send('bulkStarted', { count: data.count, generation: mine }, from ? { to: [from] } : undefined)
      await ticks(4)
      const after = tickWindow(from0)
      board.verdict(
        id,
        after.maxGapMs <= MAX_TICK_GAP_MS,
        `${data.count} values set to generation ${mine} in one tick (${writeMs} ms); largest tick gap around it ${Math.round(after.maxGapMs)} ms`
      )
    })
  })

  for (const count of BULK_SIZES) {
    enqueue(`${count} raycasts in one tick`, () => checkBulkRaycast(board, count))
  }
}

let wall: Entity | undefined

async function checkBulkRaycast(board: Board, count: number) {
  const id = `bulk.raycast-${count}`
  board.pending(id, 'casting', 40, 'the raycast results never all came back')
  await new Promise<void>((done) => {
    board.run(id, async () => {
      try {
        const at = lane(3, 3)
        if (wall === undefined) {
          wall = engine.addEntity()
          Transform.create(wall, { position: Vector3.create(12, at.y, at.z), scale: Vector3.create(0.5, 2.6, 2.6) })
          MeshCollider.setBox(wall, LAYER.motion)
          await ticks(10)
        }
        const expected = 12 - 0.25 - RAY_X
        const side = Math.ceil(Math.sqrt(count))
        const specs: RaySpec[] = []
        for (let i = 0; i < count; i++) {
          const y = at.y - 1.1 + (2.2 * (i % side)) / Math.max(side - 1, 1)
          const z = at.z - 1.1 + (2.2 * Math.floor(i / side)) / Math.max(side - 1, 1)
          specs.push({ origin: Vector3.create(RAY_X, y, z), direction: PLUS_X, maxDistance: 14, mask: LAYER.motion })
        }
        const { outcomes, ticksTaken, msTaken } = await castAll(specs, 20)
        const answered = outcomes.filter((outcome) => outcome.kind !== 'no-result').length
        const right = outcomes.filter(
          (o) => o.kind === 'hit' && Math.abs(o.distance - expected) <= DISTANCE_TOLERANCE
        ).length
        board.verdict(
          id,
          right === count,
          right === count
            ? `all ${count} results back in ${ticksTaken} tick(s), ${msTaken} ms; every hit at ${expected.toFixed(2)} m`
            : `${answered} of ${count} results after ${ticksTaken} ticks, ${right} of them a hit at ${expected.toFixed(2)} m`
        )
      } finally {
        done()
      }
    })
  })
}
