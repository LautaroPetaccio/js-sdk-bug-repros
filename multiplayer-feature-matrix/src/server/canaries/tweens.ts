import {
  EasingFunction,
  engine,
  Material,
  MeshCollider,
  MeshRenderer,
  RaycastResult,
  Transform,
  Tween,
  TweenState,
  TweenStateStatus
} from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { sceneSeconds, seconds, ticks } from '../../clock'
import {
  cast,
  describeOutcome,
  DISTANCE_TOLERANCE,
  issueRay,
  lane,
  LAYER,
  PLUS_X,
  RAY_X,
  RayOutcome,
  readRay
} from '../probe'

// [tweens and write conflicts]
// Components the engine and the scene both write. A move tween: the engine writes the Transform,
// then has to stop. A texture tween: the engine reports progress and must leave the Transform
// alone. A raycast re-issued on one entity: the answer has to be the new one.

const MOVE_MS = 2000
const near = (a: Vector3, b: Vector3) => Vector3.distance(a, b) <= 0.05
const show = (v: Vector3) => `(${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)})`

export async function checkTweens(board: Board) {
  board.pending('tween.move', 'tweening', 30, 'the check did not finish')
  board.pending('tween.write-after-end', 'waiting for the move tween', 40, 'the check did not finish')
  const at = lane(3, 2)
  const from = Vector3.create(4, at.y, at.z)
  const to = Vector3.create(10, at.y, at.z)
  const mover = engine.addEntity()
  Transform.create(mover, { position: from })
  MeshCollider.setBox(mover, LAYER.motion)
  Tween.create(mover, {
    mode: { $case: 'move', move: { start: from, end: to } },
    duration: MOVE_MS,
    easingFunction: EasingFunction.EF_LINEAR
  })

  const startedAt = sceneSeconds()
  const progress = new Set<number>()
  const positions = new Set<string>()
  let completedAfter: number | undefined
  while (sceneSeconds() - startedAt < MOVE_MS / 1000 + 4) {
    await ticks(1)
    const state = TweenState.getOrNull(mover)
    if (state) progress.add(+state.currentTime.toFixed(3))
    positions.add(show(Transform.get(mover).position))
    if (state?.state === TweenStateStatus.TS_COMPLETED) {
      completedAfter = sceneSeconds() - startedAt
      break
    }
  }
  await ticks(3)
  const ended = Vector3.clone(Transform.get(mover).position)
  const ray = await cast({
    origin: Vector3.create(RAY_X, at.y, at.z),
    direction: PLUS_X,
    maxDistance: 14,
    mask: LAYER.motion
  })
  const collider = `collider: ${describeOutcome(ray)} (${(to.x - 0.5 - RAY_X).toFixed(2)} m if it followed)`
  if (completedAfter === undefined) {
    board.fail(
      'tween.move',
      progress.size === 0
        ? `no TweenState in ${MOVE_MS / 1000 + 4} s; Transform at ${show(ended)}`
        : `TweenState never reached completed (${progress.size} progress values); Transform at ${show(ended)}`
    )
  } else {
    board.verdict(
      'tween.move',
      near(ended, to) && (progress.size >= 3 || positions.size >= 3),
      `completed after ${completedAfter.toFixed(2)} s, ${progress.size} progress values, ${positions.size} positions; ` +
        `Transform ended at ${show(ended)}${near(ended, to) ? ', the target' : `, target ${show(to)}`}; ${collider}`
    )
  }

  // The Tween component is left attached: a finished tween must not keep claiming the Transform.
  const written = Vector3.create(6, at.y, at.z)
  Transform.getMutable(mover).position = written
  await ticks(20)
  const kept = Vector3.clone(Transform.get(mover).position)
  const after = await cast({
    origin: Vector3.create(RAY_X, at.y, at.z),
    direction: PLUS_X,
    maxDistance: 14,
    mask: LAYER.motion
  })
  board.verdict(
    'tween.write-after-end',
    near(kept, written),
    near(kept, written)
      ? `wrote ${show(written)} after the tween; still there 20 ticks later; a ray finds the collider: ${describeOutcome(after)} (${(written.x - 0.5 - RAY_X).toFixed(2)} m expected)`
      : `wrote ${show(written)} after the tween; 20 ticks later the Transform reads ${show(kept)}`
  )
}

export async function checkTextureTween(board: Board) {
  board.pending('tween.texture-move', 'tweening', 30, 'the check did not finish')
  const at = lane(3, 2)
  const position = Vector3.create(13, at.y + 1.5, at.z)
  const scale = Vector3.create(1.25, 0.75, 1)
  const entity = engine.addEntity()
  Transform.create(entity, { position, scale })
  MeshRenderer.setPlane(entity)
  Material.setPbrMaterial(entity, {})
  Tween.create(entity, {
    mode: { $case: 'textureMove', textureMove: { start: { x: 0, y: 0 }, end: { x: 1, y: 0 } } },
    duration: 1500,
    easingFunction: EasingFunction.EF_LINEAR
  })

  const startedAt = sceneSeconds()
  let reports = 0
  let completed = false
  let disturbed: string | undefined
  let observed = 0
  while (sceneSeconds() - startedAt < 5 && !completed) {
    await ticks(1)
    observed++
    const state = TweenState.getOrNull(entity)
    if (state) reports++
    completed = state?.state === TweenStateStatus.TS_COMPLETED
    const transform = Transform.get(entity)
    const same =
      Vector3.equals(transform.position, position) &&
      Vector3.equals(transform.scale, scale) &&
      transform.rotation.x === 0 &&
      transform.rotation.y === 0 &&
      transform.rotation.z === 0 &&
      transform.rotation.w === 1
    if (!same && !disturbed) disturbed = `position ${show(transform.position)}, scale ${show(transform.scale)}`
  }
  if (disturbed)
    return board.fail('tween.texture-move', `the Transform was rewritten during a texture tween: ${disturbed}`)
  board.verdict(
    'tween.texture-move',
    reports > 0,
    reports > 0
      ? `TweenState reported on ${reports} of ${observed} ticks${completed ? ' and reached completed' : ', not completed in 5 s'}; Transform exactly as written throughout`
      : `no TweenState for a texture tween in 5 s; Transform exactly as written`
  )
}

export async function checkRaycastReissue(board: Board) {
  const id = 'conflict.raycast-reissue'
  board.pending(id, 'casting', 30, 'the check did not finish')
  const at = lane(3, 2)
  const y = at.y + 1.5
  const target = engine.addEntity()
  Transform.create(target, { position: Vector3.create(8, y, at.z) })
  MeshCollider.setBox(target, LAYER.motion)
  await ticks(5)

  // One entity, three requests: at the box, over the box, at the box from a metre closer.
  const ray = engine.addEntity()
  const requests: Array<{ origin: Vector3; expected: number | 'miss' }> = [
    { origin: Vector3.create(RAY_X, y, at.z), expected: 8 - 0.5 - RAY_X },
    { origin: Vector3.create(RAY_X, y + 1.2, at.z), expected: 'miss' },
    { origin: Vector3.create(RAY_X + 1, y, at.z), expected: 8 - 0.5 - RAY_X - 1 }
  ]
  const got: string[] = []
  let echoed = false
  for (const [index, request] of requests.entries()) {
    const timestamp = issueRay(ray, { origin: request.origin, direction: PLUS_X, maxDistance: 14, mask: LAYER.motion })
    const deadline = sceneSeconds() + 3
    let outcome: RayOutcome | undefined
    let right = false
    while (sceneSeconds() < deadline && !right) {
      await ticks(1)
      outcome = readRay(ray, timestamp)
      if (!outcome) continue
      right =
        request.expected === 'miss'
          ? outcome.kind === 'miss'
          : outcome.kind === 'hit' && Math.abs(outcome.distance - request.expected) <= DISTANCE_TOLERANCE
    }
    const wanted = request.expected === 'miss' ? 'a miss' : `a hit at ${request.expected.toFixed(2)} m`
    if (!right) {
      const previous = index > 0 ? `, the answer to request ${index} was ${got[index - 1]}` : ''
      return board.fail(
        id,
        `request ${index + 1} wanted ${wanted} and read ${outcome ? describeOutcome(outcome) : 'no result'} for 3 s${previous}`
      )
    }
    got.push(describeOutcome(outcome!))
    echoed ||= RaycastResult.getOrNull(ray)?.timestamp === timestamp
    await seconds(0.2)
  }
  board.pass(
    id,
    `three requests on one entity answered in turn: ${got.join(', ')}${echoed ? '' : ' (the engine does not echo the request timestamp)'}`
  )
}
