import { AvatarAnchorPointType, AvatarAttach, AvatarBase, engine, Entity, MeshCollider, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { onTick, seconds, until } from '../../clock'
import { shortAddress, WALK_METRES } from '../../protocol'
import { Players, TrackedPlayer } from '../players'
import { cast, describeOutcome, LAYER, RayOutcome } from '../probe'

// [players and parenting]
// What follows a player around on the server: an entity parented to the player's entity, an
// entity attached with AvatarAttach, the stream of position updates, and the profile.

const ABOVE = 3.5
const BOX = 0.5
const PROFILE_SECONDS = 15
const MOVED_METRES = 2
const MIN_UPDATES_PER_SECOND = 5
const MAX_UPDATE_GAP_MS = 500
const WALKING_SECONDS_NEEDED = 4

export function startPlayerCanary(board: Board, players: Players) {
  // Made at start, so they do not land on entity numbers recycled by the entity-table canary.
  const parented = engine.addEntity()
  const anchor = engine.addEntity()
  const attached = engine.addEntity()

  board.pending('player.parented', 'needs a player')
  board.pending('player.avatar-attach', 'needs a player')
  board.pending('player.cadence', `needs a player to walk for ${WALKING_SECONDS_NEEDED} s`)
  board.pending('player.profile', 'needs a player')

  let followed: string | undefined
  players.events.onJoin.push((player) => {
    if (followed) return
    followed = player.address
    board.run(['player.parented', 'player.avatar-attach'], () => follow(player))
  })

  /** A ray straight down onto where the box should be, from `ABOVE + 2` over the player. */
  const rayAbove = (position: Vector3, mask: number) =>
    cast({
      origin: Vector3.create(position.x, position.y + ABOVE + 2, position.z),
      direction: Vector3.create(0, -1, 0),
      maxDistance: 4,
      mask
    })

  async function follow(player: TrackedPlayer) {
    const who = shortAddress(player.address)
    Transform.createOrReplace(parented, {
      parent: player.entity,
      position: Vector3.create(0, ABOVE, 0),
      scale: Vector3.create(BOX, BOX, BOX)
    })
    MeshCollider.setBox(parented, LAYER.players)
    AvatarAttach.createOrReplace(anchor, {
      avatarId: player.address,
      anchorPointId: AvatarAnchorPointType.AAPT_POSITION
    })
    Transform.createOrReplace(anchor, {})
    Transform.createOrReplace(attached, {
      parent: anchor,
      position: Vector3.create(0, ABOVE, 0),
      scale: Vector3.create(BOX, BOX, BOX)
    })
    MeshCollider.setBox(attached, LAYER.toggles)

    const rows: Array<{ id: string; mask: number; entity: Entity }> = [
      { id: 'player.parented', mask: LAYER.players, entity: parented },
      { id: 'player.avatar-attach', mask: LAYER.toggles, entity: attached }
    ]
    for (const row of rows) board.pending(row.id, `following ${who}: waiting for its position`)
    if (!(await until(() => !!players.get(player.address)?.position, 3600))) return
    await seconds(1)
    const first = Vector3.clone(players.get(player.address)!.position!)
    const atFirst = new Map<string, RayOutcome>()
    for (const row of rows) {
      atFirst.set(row.id, await rayAbove(first, row.mask))
      board.pending(
        row.id,
        `over ${who} where it joined: ${describeOutcome(atFirst.get(row.id)!)}; now walk ${MOVED_METRES} m and stand still`
      )
    }

    // Still, and at least MOVED_METRES from where the first ray was cast.
    const settled = () => {
      const current = players.get(player.address)
      if (!current?.position || Vector3.distance(current.position, first) < MOVED_METRES) return false
      const lastMove = current.moves[current.moves.length - 1] ?? 0
      return Date.now() - lastMove > 700
    }
    if (!(await until(settled, 3600))) return
    const second = Vector3.clone(players.get(player.address)!.position!)
    const apart = Vector3.distance(first, second).toFixed(1)
    for (const row of rows) {
      const here = await rayAbove(second, row.mask)
      const behind = await rayAbove(first, row.mask)
      const was = atFirst.get(row.id)!
      const ok = was.kind === 'hit' && here.kind === 'hit' && behind.kind === 'miss'
      board.verdict(
        row.id,
        ok,
        ok
          ? `over ${who} at both places ${apart} m apart (${describeOutcome(here)}), and gone from the first`
          : `where it joined: ${describeOutcome(was)}; ${apart} m on: ${describeOutcome(here)}; back at the first place: ${describeOutcome(behind)} (wanted hit, hit, miss)`
      )
    }
  }

  // A client that walked by its own account starts the clock on the server having seen it move.
  let armed = false
  players.events.onHello.push((address, hello) => {
    if (address !== followed || armed || hello.walked < WALK_METRES) return
    armed = true
    for (const id of ['player.parented', 'player.avatar-attach']) {
      if (!board.isPending(id)) continue
      board.pending(
        id,
        board.get(id).detail,
        25,
        `${shortAddress(address)} walked ${hello.walked.toFixed(1)} m by its own account; the server never saw it settle ${MOVED_METRES} m from where it joined`
      )
    }
  })

  // ── Position cadence ──────────────────────────────────────────────────────
  // Judged over the stretches in which the client says it was walking: between two hellos its
  // own distance grew by a walking pace. Only the server's updates inside those stretches count.
  let walkingMs = 0
  let updates = 0
  let largestGapMs = 0
  players.events.onHello.push((address, hello, previous) => {
    if (!previous || board.get('player.cadence').status === 'PASS') return
    const player = players.get(address)
    const stretchMs = hello.at - previous.at
    if (!player || stretchMs <= 0 || stretchMs > 5000) return
    if ((hello.walked - previous.walked) / (stretchMs / 1000) < 1) return
    const inside = player.moves.filter((at) => at >= previous.at && at <= hello.at)
    walkingMs += stretchMs
    updates += inside.length
    if (inside.length < 2) largestGapMs = Math.max(largestGapMs, stretchMs)
    for (let i = 1; i < inside.length; i++) largestGapMs = Math.max(largestGapMs, inside[i] - inside[i - 1])
    const rate = updates / (walkingMs / 1000)
    const summary = `${shortAddress(address)} walking for ${(walkingMs / 1000).toFixed(0)} s: ${rate.toFixed(1)} position updates/s, largest gap ${largestGapMs} ms`
    if (walkingMs < WALKING_SECONDS_NEEDED * 1000) return board.note('player.cadence', summary)
    board.verdict(
      'player.cadence',
      rate >= MIN_UPDATES_PER_SECOND && largestGapMs <= MAX_UPDATE_GAP_MS,
      `${summary} (limits ${MIN_UPDATES_PER_SECOND}/s, ${MAX_UPDATE_GAP_MS} ms)`
    )
  })

  // ── Profile ───────────────────────────────────────────────────────────────
  const firstHeard = new Map<string, number>()
  players.events.onHello.push((address, hello) => {
    if (firstHeard.has(address)) return
    firstHeard.set(address, hello.at)
    if (board.isPending('player.profile') && board.get('player.profile').deadline === undefined) {
      board.pending('player.profile', `waiting for the profile of ${shortAddress(address)}`, PROFILE_SECONDS)
    }
  })
  onTick(() => {
    if (!board.isPending('player.profile')) return
    for (const player of players.list()) {
      const name = AvatarBase.getOrNull(player.entity)?.name
      const heardAt = firstHeard.get(player.address)
      const delay =
        heardAt === undefined
          ? 'before its first message'
          : `${Math.max(0, (player.joinedAt - heardAt) / 1000).toFixed(1)} s after its first message`
      if (name)
        return board.pass('player.profile', `${shortAddress(player.address)} identified ${delay}; name "${name}"`)
      board.note(
        'player.profile',
        `${shortAddress(player.address)} identified ${delay}; no name yet (no AvatarBase on its entity)`
      )
    }
  })
}
