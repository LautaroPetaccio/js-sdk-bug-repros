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
/** Slower than this between two updates is standing still, or setting off after a pause. */
const WALKING_METRES_PER_SECOND = 0.5
const TELEPORT_METRES = 3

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
  // Judged from the server's own position updates of the followed player, only while it moves.
  // The time between two updates counts as walking when the second one covered it at the player's
  // own pace: at least walking pace, and at least half the median pace of the walking counted so
  // far. A stream that stalls mid-walk catches up in one long step at that pace, a gap; the first
  // update after a pause (or after a lost stop packet) covers its time far slower, so it is left
  // out. Steps of 3 m or more are teleports and, like pauses, end a stretch.
  let walkingMs = 0
  let intervals = 0
  let stretches = 0
  let largestGap = { ms: 0, metres: 0, longestTickMs: 0 }
  let walking = false
  let lastAt: number | undefined
  const paces: number[] = []
  // The server's recent tick times, to tell a stalled server from a stalled stream.
  const ticks: number[] = []
  onTick(() => {
    ticks.push(Date.now())
    if (ticks.length > 600) ticks.splice(0, 300)
    if (!followed || board.get('player.cadence').status === 'PASS') return
    const player = players.get(followed)
    if (!player) return
    let changed = false
    for (const step of player.steps) {
      if (lastAt !== undefined && step.at <= lastAt) continue
      const intervalMs = lastAt === undefined ? 0 : step.at - lastAt
      lastAt = step.at
      if (intervalMs <= 0) continue
      const pace = step.metres / (intervalMs / 1000)
      const ownPace = paces.length ? median(paces) / 2 : 0
      if (step.metres >= TELEPORT_METRES || pace < Math.max(WALKING_METRES_PER_SECOND, ownPace)) {
        walking = false
        continue
      }
      if (!walking) stretches++
      walking = true
      walkingMs += intervalMs
      intervals++
      paces.push(pace)
      if (paces.length > 200) paces.splice(0, 100)
      if (intervalMs > largestGap.ms) {
        largestGap = { ms: intervalMs, metres: step.metres, longestTickMs: longestTick(step.at - intervalMs, step.at) }
      }
      changed = true
    }
    if (!changed) return
    const rate = intervals / (walkingMs / 1000)
    const summary =
      `${shortAddress(followed)} walking for ${(walkingMs / 1000).toFixed(1)} s in ${stretches} stretch(es): ` +
      `${intervals} position updates, ${rate.toFixed(1)}/s, largest gap while walking ${largestGap.ms} ms ` +
      `over ${largestGap.metres.toFixed(2)} m (longest server tick in it ${largestGap.longestTickMs} ms)`
    if (walkingMs < WALKING_SECONDS_NEEDED * 1000) return board.note('player.cadence', summary)
    board.verdict(
      'player.cadence',
      rate >= MIN_UPDATES_PER_SECOND && largestGap.ms <= MAX_UPDATE_GAP_MS,
      `${summary} (limits ${MIN_UPDATES_PER_SECOND}/s, ${MAX_UPDATE_GAP_MS} ms)`
    )
  })

  function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }

  // The longest gap between two server ticks from `from` to `to`.
  function longestTick(from: number, to: number): number {
    let longest = 0
    for (let i = 1; i < ticks.length; i++) {
      if (ticks[i] <= from || ticks[i - 1] >= to) continue
      longest = Math.max(longest, ticks[i] - ticks[i - 1])
    }
    return longest
  }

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
