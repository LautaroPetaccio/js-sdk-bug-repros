import { Animator, engine, GltfContainerLoadingState, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { seconds } from '../../clock'
import { CANARY_MODEL } from '../../generated-assets'
import { cast, lane, LAYER } from '../probe'
import { modelContainer, modelReady } from './colliders'

// [animation on the server]
// Nothing on a headless server looks at an animation, but colliders ride on animated nodes. The
// model's upper cube swings 1 m either way along z every 2 s; a ray along z has to see it move.

const SAMPLE_SECONDS = 0.1

export async function checkAnimation(board: Board) {
  board.na(
    'anim.node-transform',
    'this @dcl/sdk build has no component that exposes a glTF node transform to the scene'
  )
  board.na('anim.clip-report', 'the Animator of this @dcl/sdk build reports no clip state and no end event')

  board.pending('anim.model-loaded', 'loading', 20, 'the model never reported a loading state')
  board.pending('anim.collider-moves', 'waiting for the model', 40, 'the check did not finish')
  // Beside the lanes, with the swinging cube 3 m above it.
  const at = { y: 14, z: lane(3, 1).z }
  const origin = Vector3.create(13, at.y, at.z)
  const entity = engine.addEntity()
  Transform.create(entity, { position: origin })
  modelContainer(entity, LAYER.motion)
  Animator.create(entity, { states: [{ clip: CANARY_MODEL.clip, playing: true, loop: true }] })

  const problem = await modelReady(entity)
  const state = GltfContainerLoadingState.getOrNull(entity)
  if (problem) {
    board.fail('anim.model-loaded', problem)
  } else {
    const clips = state?.animationNames.length
      ? `animations: ${state.animationNames.join(', ')}`
      : 'no animation names reported'
    const nodes = state?.nodePaths.length ? `nodes: ${state.nodePaths.join(', ')}` : 'no node paths reported'
    board.pass('anim.model-loaded', `finished loading; ${nodes}; ${clips}`)
  }

  // From 4 m short of the swinging cube's rest position, looking along its travel. The reach is
  // the same both ways, so the range is the same whichever way the engine turns the model's z.
  const start = at.z - 4
  const nearest = at.z - CANARY_MODEL.slideReach - 0.5 - start
  const farthest = nearest + 2 * CANARY_MODEL.slideReach
  const samples = Math.round((2 * CANARY_MODEL.slidePeriodSeconds + 0.4) / SAMPLE_SECONDS)
  const distances: number[] = []
  let unanswered = 0
  for (let i = 0; i < samples; i++) {
    const outcome = await cast(
      {
        origin: Vector3.create(origin.x, at.y + CANARY_MODEL.sliderOffsetY, start),
        direction: Vector3.create(0, 0, 1),
        maxDistance: 7,
        mask: LAYER.motion
      },
      1
    )
    if (outcome.kind === 'hit') distances.push(outcome.distance)
    else unanswered++
    await seconds(SAMPLE_SECONDS)
  }

  if (distances.length < samples / 2) {
    return board.fail(
      'anim.collider-moves',
      `only ${distances.length} of ${samples} rays along the cube's path hit anything`
    )
  }
  const low = Math.min(...distances)
  const high = Math.max(...distances)
  let turns = 0
  for (let i = 2; i < distances.length; i++) {
    const before = distances[i - 1] - distances[i - 2]
    const after = distances[i] - distances[i - 1]
    if (before * after < 0 && Math.abs(before) > 0.02 && Math.abs(after) > 0.02) turns++
  }
  const range = `${low.toFixed(2)} to ${high.toFixed(2)} m over ${distances.length} samples (the clip covers ${nearest.toFixed(2)} to ${farthest.toFixed(2)} m)`
  if (high - low < 0.1) {
    return board.fail('anim.collider-moves', `the collider never moved: hit at ${range}`)
  }
  const covers = high - low >= 2 * CANARY_MODEL.slideReach * 0.75 && low < nearest + 0.5 && high > farthest - 0.5
  board.verdict(
    'anim.collider-moves',
    covers && turns >= 2,
    `hit distance swung ${range}, turning ${turns} time(s)${unanswered ? `; ${unanswered} rays got no hit` : ''}`
  )
}
