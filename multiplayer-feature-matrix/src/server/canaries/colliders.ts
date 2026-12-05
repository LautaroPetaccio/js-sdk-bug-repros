import {
  Animator,
  ColliderLayer,
  engine,
  Entity,
  GltfContainer,
  GltfContainerLoadingState,
  LoadingState,
  MeshCollider,
  Transform,
  VisibilityComponent
} from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { seconds, ticks, until } from '../../clock'
import { CANARY_MODEL } from '../../generated-assets'
import { MAX_TICK_GAP_MS, MIN_TICK_HZ } from '../../protocol'
import {
  cast,
  describeOutcome,
  Expectation,
  expectRays,
  lane,
  laneRay,
  LAYER,
  RAY_X,
  RaySpec,
  summarize
} from '../probe'
import { enqueue } from '../sequence'
import { describeWindow, tickWindow } from '../tickmeter'
import { quietTickRate } from './pace'

// [colliders]
// The same questions asked of a primitive box and of the generated model, whose static cube is a
// unit cube too, so both share the arithmetic: a cube at x with scale s is hit from RAY_X at
// x - s/2 - RAY_X, by any ray within s/2 of its centre and by none outside. The model's second
// cube rests three of its own units above the first, out of every ray's way.

const INSTANCES = 50
const INSTANCE_SCALE = 0.4
const INSTANCE_PITCH = 0.6
/** Rows of model instances are spaced so that each one's upper cube lands between two rows. */
const MODEL_ROW_PITCH = 0.8
const MODEL_LOAD_SECONDS = 10

type Kind = {
  name: 'box' | 'model'
  create(position: Vector3, scale: number, mask: number): Entity
  setMask(entity: Entity, mask: number): void
  remove(entity: Entity): void
  /** Resolves when the engine says the collider can be there; never rejects. */
  ready(entity: Entity): Promise<string>
}

const box: Kind = {
  name: 'box',
  create(position, scale, mask) {
    const entity = engine.addEntity()
    Transform.create(entity, { position, scale: Vector3.create(scale, scale, scale) })
    MeshCollider.setBox(entity, mask)
    return entity
  },
  setMask: (entity, mask) => MeshCollider.setBox(entity, mask),
  remove: (entity) => MeshCollider.deleteFrom(entity),
  ready: async () => {
    await ticks(2)
    return ''
  }
}

export function modelContainer(entity: Entity, mask: number) {
  // The cubes are named *_collider, which makes them invisible collision meshes; the visible mask
  // is set as well, so an engine that draws them still collides on the same layer.
  GltfContainer.createOrReplace(entity, {
    src: CANARY_MODEL.src,
    visibleMeshesCollisionMask: mask,
    invisibleMeshesCollisionMask: mask
  })
}

export async function modelReady(entity: Entity): Promise<string> {
  const loaded = await until(() => {
    const state = GltfContainerLoadingState.getOrNull(entity)?.currentState
    return state !== undefined && state !== LoadingState.LOADING && state !== LoadingState.UNKNOWN
  }, MODEL_LOAD_SECONDS)
  const state = GltfContainerLoadingState.getOrNull(entity)?.currentState
  await ticks(3)
  if (!loaded) return `no loading state after ${MODEL_LOAD_SECONDS} s`
  if (state === LoadingState.NOT_FOUND) return 'model not found'
  if (state === LoadingState.FINISHED_WITH_ERROR) return 'model finished with an error'
  return ''
}

const model: Kind = {
  name: 'model',
  create(position, scale, mask) {
    const entity = engine.addEntity()
    Transform.create(entity, { position, scale: Vector3.create(scale, scale, scale) })
    modelContainer(entity, mask)
    // Held still, so the upper cube stays centred over the static one.
    Animator.create(entity, { states: [{ clip: CANARY_MODEL.clip, playing: false, loop: true }] })
    return entity
  },
  setMask: (entity, mask) => modelContainer(entity, mask),
  remove: (entity) => GltfContainer.deleteFrom(entity),
  ready: modelReady
}

/** Centre ray, a ray just inside the edge and one just outside, for a cube at `x` with scale `s`. */
function cubeRays(at: { y: number; z: number }, mask: number, x: number, s: number, entity: Entity): Expectation[] {
  const distance = x - s / 2 - RAY_X
  return [
    { name: `scale ${s} centre`, spec: laneRay(at, mask), expect: { distance, entity } },
    {
      name: `scale ${s}, ${(s / 2 - 0.1).toFixed(2)} m off centre`,
      spec: laneRay(at, mask, 14, s / 2 - 0.1),
      expect: { distance, entity }
    },
    {
      name: `scale ${s}, ${(s / 2 + 0.1).toFixed(2)} m off centre`,
      spec: laneRay(at, mask, 14, s / 2 + 0.1),
      expect: 'miss'
    }
  ]
}

async function checkScale(board: Board, kind: Kind, column: number, mask: number) {
  const scale1 = `collider.${kind.name}.scale1`
  const rescale = `collider.${kind.name}.rescale`
  board.pending(scale1, 'casting', 40, 'the check did not finish')
  board.pending(rescale, 'waiting for the scale 1 check', 60, 'the check did not finish')
  const at = lane(0, column)
  const x = 8
  const entity = kind.create(Vector3.create(x, at.y, at.z), 1, mask)
  const problem = await kind.ready(entity)

  const first = await expectRays(cubeRays(at, mask, x, 1, entity), 4)
  const loadNote = problem ? ` (${problem})` : ''
  board.verdict(
    scale1,
    first.ok,
    summarize(first, `hit at ${(x - 0.5 - RAY_X).toFixed(2)} m, edge respected`) + loadNote
  )

  const steps: string[] = []
  for (const scale of [2, 0.5]) {
    Transform.getMutable(entity).scale = Vector3.create(scale, scale, scale)
    const verdict = await expectRays(cubeRays(at, mask, x, scale, entity), 4)
    if (!verdict.ok) {
      board.fail(
        rescale,
        `after ${steps.length ? `${steps.join(', ')}, then ` : ''}scale ${scale}: ${summarize(verdict, '')}`
      )
      return
    }
    steps.push(`scale ${scale}: hit at ${(x - scale / 2 - RAY_X).toFixed(2)} m, edge respected`)
  }
  board.pass(rescale, steps.join('; '))
}

async function checkInstances(board: Board, kind: Kind, firstZ: number, x: number, mask: number) {
  const id = `collider.${kind.name}.instances`
  board.pending(id, 'placing', 60, 'the check did not finish')
  const row = lane(1, 0)
  const expectations: Expectation[] = []
  const distance = x - INSTANCE_SCALE / 2 - RAY_X
  let last: Entity | undefined
  for (let i = 0; i < INSTANCES; i++) {
    const y = row.y - 1.2 + (kind.name === 'model' ? MODEL_ROW_PITCH : INSTANCE_PITCH) * Math.floor(i / 10)
    const z = firstZ + INSTANCE_PITCH * (i % 10)
    last = kind.create(Vector3.create(x, y, z), INSTANCE_SCALE, mask)
    const spec: RaySpec = {
      origin: Vector3.create(RAY_X, y, z),
      direction: Vector3.create(1, 0, 0),
      maxDistance: distance + 0.5,
      mask
    }
    expectations.push({ name: `instance ${i + 1}`, spec, expect: { distance, entity: last } })
    // The gap between two neighbours: shapes that kept the unit size would fill it.
    if (i === 0) {
      expectations.push({
        name: 'the gap between two instances',
        spec: { ...spec, origin: Vector3.create(RAY_X, y, z + INSTANCE_PITCH / 2) },
        expect: 'miss'
      })
    }
  }
  const problem = await kind.ready(last!)
  await seconds(0.5)
  const verdict = await expectRays(expectations, 5)
  board.verdict(
    id,
    verdict.ok,
    summarize(
      verdict,
      `all ${INSTANCES} at scale ${INSTANCE_SCALE} hit at ${distance.toFixed(2)} m, the gap between them is empty`
    ) + (problem ? ` (${problem})` : '')
  )
}

async function checkReadd(board: Board, kind: Kind, column: number) {
  const id = `collider.${kind.name}.readd`
  board.pending(id, 'casting', 60, 'the check did not finish')
  const at = lane(2, column)
  const mask = LAYER.toggles
  const entity = kind.create(Vector3.create(8, at.y, at.z), 1, mask)
  await kind.ready(entity)
  const hit: Expectation = { name: 'collider present', spec: laneRay(at, mask), expect: { distance: 6.5, entity } }
  const present = await expectRays([hit], 4)
  if (!present.ok) return board.fail(id, `before removing it: ${summarize(present, '')}`)
  kind.remove(entity)
  const gone = await expectRays([{ ...hit, name: 'collider removed', expect: 'miss' }], 4)
  if (!gone.ok) return board.fail(id, `after removing it: ${summarize(gone, '')}`)
  kind.setMask(entity, mask)
  await kind.ready(entity)
  const back = await expectRays([{ ...hit, name: 'collider re-added' }], 6)
  board.verdict(id, back.ok, summarize(back, 'hit, removed: miss, added again: hit at 6.50 m'))

  if (kind.name !== 'model') return
  // Hidden is not removed: what matters is that it is hit once shown again.
  const hideShow = 'collider.model.hide-show'
  board.pending(hideShow, 'hiding', 30, 'the check did not finish')
  VisibilityComponent.createOrReplace(entity, { visible: false })
  await seconds(0.5)
  const hidden = await cast(laneRay(at, mask))
  VisibilityComponent.createOrReplace(entity, { visible: true })
  const shown = await expectRays([{ ...hit, name: 'shown again' }], 4)
  board.verdict(
    hideShow,
    shown.ok,
    summarize(shown, `while hidden: ${describeOutcome(hidden)}; shown again: hit at 6.50 m`)
  )
}

async function checkMask(board: Board, kind: Kind, column: number) {
  const id = `collider.${kind.name}.mask`
  board.pending(id, 'casting', 60, 'the check did not finish')
  const at = lane(2, column)
  const mask = LAYER.toggles
  const entity = kind.create(Vector3.create(8, at.y, at.z), 1, ColliderLayer.CL_NONE)
  await kind.ready(entity)
  const hit: Expectation = { name: 'mask enabled', spec: laneRay(at, mask), expect: { distance: 6.5, entity } }
  const off = await expectRays([{ ...hit, name: 'mask 0', expect: 'miss' }], 2)
  if (!off.ok) return board.fail(id, `with mask 0: ${summarize(off, '')}`)
  kind.setMask(entity, mask)
  const on = await expectRays([hit], 6)
  board.verdict(id, on.ok, summarize(on, 'mask 0: miss; mask enabled: hit at 6.50 m'))
}

async function checkDegenerate(board: Board) {
  const id = 'collider.degenerate'
  board.pending(id, 'adding', 30, 'the check did not finish')
  const at = lane(3, 0)
  const mask = LAYER.toggles
  box.create(Vector3.create(10, at.y, at.z), 1, mask)
  const degenerate = engine.addEntity()
  Transform.create(degenerate, { position: Vector3.create(6, at.y, at.z) })
  const addedAt = Date.now()
  MeshCollider.setCylinder(degenerate, 0, 0, mask)
  await seconds(3)
  const window = tickWindow(addedAt)
  const beyond = await cast(laneRay(at, mask))
  // Taken out again: an engine that warns about it does so on every frame it exists.
  MeshCollider.deleteFrom(degenerate)
  const atRate = window.hz >= MIN_TICK_HZ && window.maxGapMs <= MAX_TICK_GAP_MS
  const quiet = quietTickRate()
  board.verdict(
    id,
    atRate && beyond.kind !== 'no-result',
    `3 s with it in the scene: ${describeWindow(window)}${quiet === undefined ? '' : ` (${quiet.toFixed(1)} ticks/s when quiet)`}; ` +
      `a ray through it: ${describeOutcome(beyond)} (a box waits at 8.50 m)`
  )
}

export function startColliderCanary(board: Board) {
  const guard = (ids: string[], check: () => Promise<void>) => async () => {
    await new Promise<void>((done) => {
      board.run(ids, async () => {
        try {
          await check()
        } finally {
          done()
        }
      })
    })
  }
  const rows = (name: string, suffixes: string[]) => suffixes.map((suffix) => `collider.${name}.${suffix}`)

  enqueue(
    'box collider at three scales',
    guard(rows('box', ['scale1', 'rescale']), () => checkScale(board, box, 2, LAYER.boxScale))
  )
  enqueue(
    'model collider at three scales',
    guard(rows('model', ['scale1', 'rescale']), () => checkScale(board, model, 3, LAYER.modelScale))
  )
  enqueue(
    '50 box colliders',
    guard(rows('box', ['instances']), () => checkInstances(board, box, 1.5, 8, LAYER.boxInstances))
  )
  enqueue(
    '50 model colliders',
    guard(rows('model', ['instances']), () => checkInstances(board, model, 8.5, 6, LAYER.modelInstances))
  )
  enqueue(
    'box collider removed and re-added',
    guard(rows('box', ['readd']), () => checkReadd(board, box, 0))
  )
  enqueue(
    'box collider mask',
    guard(rows('box', ['mask']), () => checkMask(board, box, 1))
  )
  enqueue(
    'model collider removed, hidden',
    guard(rows('model', ['readd', 'hide-show']), () => checkReadd(board, model, 2))
  )
  enqueue(
    'model collider mask',
    guard(rows('model', ['mask']), () => checkMask(board, model, 3))
  )
  enqueue(
    'zero-radius cylinder',
    guard(['collider.degenerate'], () => checkDegenerate(board))
  )
}
