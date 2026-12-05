import { ColliderLayer, engine, Entity, Raycast, RaycastQueryType, RaycastResult, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { sceneSeconds, seconds, ticks } from '../clock'

// Server-side raycasts as awaitable probes. Each cast gets an entity of its own that is never
// reused or deleted, so a probe cannot read another probe's result and no check here depends on
// entity numbers being recycled. The Raycast component is written directly so each request
// carries its own timestamp.

export type RayHit = { kind: 'hit'; distance: number; entity: number | undefined; position?: Vector3 }
export type RayOutcome = RayHit | { kind: 'miss' } | { kind: 'no-result' }

export type RaySpec = {
  origin: Vector3
  direction: Vector3
  maxDistance: number
  mask: number
}

export const RAY_TIMEOUT_SECONDS = 3
export const DISTANCE_TOLERANCE = 0.1

let nextTimestamp = 1

export function issueRay(entity: Entity, spec: RaySpec): number {
  const timestamp = nextTimestamp++
  Transform.createOrReplace(entity, { position: spec.origin })
  Raycast.createOrReplace(entity, {
    timestamp,
    direction: { $case: 'globalDirection', globalDirection: spec.direction },
    maxDistance: spec.maxDistance,
    queryType: RaycastQueryType.RQT_HIT_FIRST,
    continuous: false,
    collisionMask: spec.mask
  })
  return timestamp
}

/** The result for `timestamp`, once the engine has written one. Engines that echo no timestamp match any. */
export function readRay(entity: Entity, timestamp: number): RayOutcome | undefined {
  const result = RaycastResult.getOrNull(entity)
  if (!result) return undefined
  if (result.timestamp !== undefined && result.timestamp !== 0 && result.timestamp !== timestamp) return undefined
  const hit = result.hits[0]
  if (!hit) return { kind: 'miss' }
  return { kind: 'hit', distance: hit.length, entity: hit.entityId, position: hit.position }
}

function retire(entity: Entity) {
  Raycast.deleteFrom(entity)
  RaycastResult.deleteFrom(entity)
}

/** Issues every ray in the same tick and waits until each has a result, or the timeout. */
export async function castAll(
  specs: RaySpec[],
  timeoutSeconds = RAY_TIMEOUT_SECONDS
): Promise<{ outcomes: RayOutcome[]; ticksTaken: number; msTaken: number }> {
  const startedAt = Date.now()
  const deadline = sceneSeconds() + timeoutSeconds
  const rays = specs.map((spec) => {
    const entity = engine.addEntity()
    return { entity, timestamp: issueRay(entity, spec), outcome: undefined as RayOutcome | undefined }
  })
  let ticksTaken = 0
  let missing = rays.length
  while (missing > 0 && sceneSeconds() < deadline) {
    await ticks(1)
    ticksTaken++
    for (const ray of rays) {
      if (ray.outcome) continue
      ray.outcome = readRay(ray.entity, ray.timestamp)
      if (ray.outcome) missing--
    }
  }
  for (const ray of rays) retire(ray.entity)
  return {
    outcomes: rays.map((ray) => ray.outcome ?? { kind: 'no-result' }),
    ticksTaken,
    msTaken: Date.now() - startedAt
  }
}

export async function cast(spec: RaySpec, timeoutSeconds = RAY_TIMEOUT_SECONDS): Promise<RayOutcome> {
  return (await castAll([spec], timeoutSeconds)).outcomes[0]
}

export type Expectation = { name: string; spec: RaySpec; expect: 'miss' | { distance: number; entity?: Entity } }

export function describeOutcome(outcome: RayOutcome): string {
  if (outcome.kind === 'hit') return `hit at ${outcome.distance.toFixed(2)} m`
  return outcome.kind === 'miss' ? 'miss' : 'no result'
}

function mismatch(expectation: Expectation, outcome: RayOutcome): string | undefined {
  const { expect, name } = expectation
  if (expect === 'miss')
    return outcome.kind === 'miss' ? undefined : `${name}: ${describeOutcome(outcome)}, expected a miss`
  if (outcome.kind !== 'hit')
    return `${name}: ${describeOutcome(outcome)}, expected a hit at ${expect.distance.toFixed(2)} m`
  if (Math.abs(outcome.distance - expect.distance) > DISTANCE_TOLERANCE) {
    return `${name}: hit at ${outcome.distance.toFixed(2)} m, expected ${expect.distance.toFixed(2)} m`
  }
  if (expect.entity !== undefined && outcome.entity !== undefined && outcome.entity !== expect.entity) {
    return `${name}: hit entity ${outcome.entity}, expected ${expect.entity}`
  }
  return undefined
}

export type RayVerdict = { ok: boolean; problems: string[]; outcomes: RayOutcome[]; attempts: number }

/**
 * Casts the rays and compares each with what it should find, retrying for `settleSeconds`: a
 * collider the scene has just changed needs a few ticks to be rebuilt, but a stale one never is.
 */
export async function expectRays(expectations: Expectation[], settleSeconds = 2): Promise<RayVerdict> {
  const deadline = sceneSeconds() + settleSeconds
  let attempts = 0
  for (;;) {
    attempts++
    const { outcomes } = await castAll(expectations.map((e) => e.spec))
    const problems = expectations
      .map((expectation, i) => mismatch(expectation, outcomes[i]))
      .filter((problem): problem is string => problem !== undefined)
    if (problems.length === 0 || sceneSeconds() >= deadline)
      return { ok: problems.length === 0, problems, outcomes, attempts }
    await seconds(0.25)
  }
}

export function summarize(verdict: RayVerdict, passText: string): string {
  if (verdict.ok) return verdict.attempts > 1 ? `${passText} (settled on try ${verdict.attempts})` : passText
  const shown = verdict.problems.slice(0, 2).join('; ')
  return verdict.problems.length > 2 ? `${shown}; and ${verdict.problems.length - 2} more` : shown
}

// ── Where the probes live ───────────────────────────────────────────────────
// A grid of lanes above head height, out of reach of avatars. Rays start at x = RAY_X and travel
// along +x. Each check also uses a collision layer of its own.
export const RAY_X = 1
const LANE_Y = [7, 10, 13, 16]
const LANE_Z = [2.5, 5.5, 8.5, 11.5]

export function lane(row: number, column: number): { y: number; z: number } {
  return { y: LANE_Y[row], z: LANE_Z[column] }
}

export const PLUS_X = Vector3.create(1, 0, 0)

/** A ray along +x in a lane, displaced sideways (z) by `offset`. */
export function laneRay(at: { y: number; z: number }, mask: number, maxDistance = 14, offset = 0): RaySpec {
  return { origin: Vector3.create(RAY_X, at.y, at.z + offset), direction: PLUS_X, maxDistance, mask }
}

export const LAYER = {
  core: ColliderLayer.CL_CUSTOM1,
  boxScale: ColliderLayer.CL_CUSTOM2,
  modelScale: ColliderLayer.CL_CUSTOM3,
  boxInstances: ColliderLayer.CL_CUSTOM4,
  modelInstances: ColliderLayer.CL_CUSTOM5,
  toggles: ColliderLayer.CL_CUSTOM6,
  motion: ColliderLayer.CL_CUSTOM7,
  players: ColliderLayer.CL_CUSTOM8
}
