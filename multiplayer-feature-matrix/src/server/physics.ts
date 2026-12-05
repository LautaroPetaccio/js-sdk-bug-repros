import { engine, MeshCollider, PlayerIdentityData, Transform, TriggerArea, triggerAreaEventsSystem } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../board'
import { seconds } from '../clock'
import { PAD, shortAddress } from '../protocol'
import { Players } from './players'
import { expectRays, lane, laneRay, LAYER, RAY_X, summarize } from './probe'
import { enqueue } from './sequence'

const TRIGGER_TIMEOUT_SECONDS = 8

/** Row 6: a trigger area over the pad, a raycast at a known collider, and a collider the server moves. */
export function startPhysicsChecks(board: Board, players: Players) {
  startTriggerCheck(board, players)
  enqueue('raycast at a known collider', () => checkRaycast(board))
  enqueue('moved collider', () => checkMovedCollider(board))
}

function startTriggerCheck(board: Board, players: Players) {
  const area = engine.addEntity()
  Transform.create(area, {
    position: Vector3.create(PAD.x, PAD.size / 2, PAD.z),
    scale: Vector3.create(PAD.size, PAD.size, PAD.size)
  })
  board.pending('physics.trigger-enter', 'needs a player to step on the blue pad')
  board.pending('physics.trigger-exit', 'needs a player to step on the blue pad and off again')
  board.run(['physics.trigger-enter', 'physics.trigger-exit'], () => {
    TriggerArea.setBox(area)

    const who = (entity: number | undefined) => {
      const identity = entity === undefined ? null : PlayerIdentityData.getOrNull(entity as never)
      return identity ? shortAddress(identity.address.toLowerCase()) : `entity ${entity}`
    }
    triggerAreaEventsSystem.onTriggerEnter(area, (event) => {
      board.pass('physics.trigger-enter', `enter event for ${who(event.trigger?.entity)}`)
    })
    triggerAreaEventsSystem.onTriggerExit(area, (event) => {
      board.pass('physics.trigger-exit', `exit event for ${who(event.trigger?.entity)}`)
    })
  })

  // A client that says it is standing on the pad starts the clock on the event the server owes.
  players.events.onHello.push((address, hello, previous) => {
    const stepped = hello.onPad && !previous?.onPad
    const left = !hello.onPad && previous?.onPad
    if (stepped && board.isPending('physics.trigger-enter')) {
      board.pending(
        'physics.trigger-enter',
        `${shortAddress(address)} says it is on the pad; waiting for the enter event`,
        TRIGGER_TIMEOUT_SECONDS,
        `${shortAddress(address)} stood on the pad by its own account and the server got no enter event`
      )
    }
    if (left && board.isPending('physics.trigger-exit')) {
      board.pending(
        'physics.trigger-exit',
        `${shortAddress(address)} says it left the pad; waiting for the exit event`,
        TRIGGER_TIMEOUT_SECONDS,
        `${shortAddress(address)} left the pad by its own account and the server got no exit event`
      )
    }
  })
}

async function checkRaycast(board: Board) {
  board.pending('physics.raycast', 'casting', 20, 'the raycast check did not finish')
  const at = lane(0, 0)
  const box = engine.addEntity()
  Transform.create(box, { position: Vector3.create(8, at.y, at.z) })
  MeshCollider.setBox(box, LAYER.core)

  const expected = 8 - 0.5 - RAY_X
  const verdict = await expectRays(
    [
      { name: 'at the box', spec: laneRay(at, LAYER.core), expect: { distance: expected, entity: box } },
      { name: 'beside the box', spec: laneRay(at, LAYER.core, 14, 1.2), expect: 'miss' }
    ],
    5
  )
  board.verdict(
    'physics.raycast',
    verdict.ok,
    summarize(verdict, `hit the box at ${expected.toFixed(2)} m, missed beside it`)
  )
}

async function checkMovedCollider(board: Board) {
  board.pending('physics.collider-moved', 'moving', 30, 'the moved-collider check did not finish')
  const at = lane(0, 1)
  const box = engine.addEntity()
  Transform.create(box, { position: Vector3.create(6, at.y, at.z) })
  MeshCollider.setBox(box, LAYER.core)

  const found: string[] = []
  for (const x of [6, 11, 4]) {
    Transform.getMutable(box).position.x = x
    const expected = x - 0.5 - RAY_X
    const verdict = await expectRays(
      [{ name: `box at x=${x}`, spec: laneRay(at, LAYER.core), expect: { distance: expected, entity: box } }],
      3
    )
    if (!verdict.ok) {
      board.fail('physics.collider-moved', summarize(verdict, ''))
      return
    }
    found.push(`${expected.toFixed(1)} m`)
    await seconds(0.2)
  }
  board.pass('physics.collider-moved', `moved twice, hit at ${found.join(', then ')} as placed`)
}
