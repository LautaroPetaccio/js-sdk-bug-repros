// A stand-in for the engine one copy of the scene runs in: a real @dcl/ecs engine that receives
// the scene's CRDT, plays a script (comms state, players, clock) and answers the few components
// an engine answers. It is deliberately small: boxes only, no rotation, enough to tell whether
// each row asks the engine the right question. What a real engine answers is what the rows are for.
import { Engine, Entity, IEngine, Transport } from '@dcl/ecs'
import * as components from '@dcl/ecs/dist/components'

export type Vec3 = { x: number; y: number; z: number }
export type ScriptedPlayer = {
  entity: Entity
  address: string
  name: string
  position: (seconds: number) => Vec3 | null
}

const CANARY_MODEL = { src: 'assets/canary.gltf', sliderOffsetY: 3, slideReach: 1, period: 2 }
const DEFAULT_MODEL_MASK = 3

type Box = { entity: Entity; min: Vec3; max: Vec3; mask: number }

export class ScriptedEngine {
  readonly engine: IEngine = Engine()
  private readonly outbox: Uint8Array[] = []
  private readonly transport: Transport
  private seconds = 0
  private tick = 0
  private readonly answered = new Map<Entity, number>()
  private readonly inside = new Map<string, boolean>()
  private readonly tweens = new Map<Entity, { startedAt: number; key: string }>()
  private readonly animations = new Map<Entity, number>()
  private readonly c

  constructor(
    private readonly players: ScriptedPlayer[],
    private readonly connectAtSeconds: number
  ) {
    const e = this.engine
    this.c = {
      Transform: components.Transform(e),
      RealmInfo: components.RealmInfo(e),
      EngineInfo: components.EngineInfo(e),
      PlayerIdentityData: components.PlayerIdentityData(e),
      AvatarBase: components.AvatarBase(e),
      Raycast: components.Raycast(e),
      RaycastResult: components.RaycastResult(e),
      MeshCollider: components.MeshCollider(e),
      MeshRenderer: components.MeshRenderer(e),
      Material: components.Material(e),
      TextShape: components.TextShape(e),
      TriggerArea: components.TriggerArea(e),
      TriggerAreaResult: components.TriggerAreaResult(e),
      GltfContainer: components.GltfContainer(e),
      GltfContainerLoadingState: components.GltfContainerLoadingState(e),
      Animator: components.Animator(e),
      Tween: components.Tween(e),
      TweenState: components.TweenState(e),
      AvatarAttach: components.AvatarAttach(e),
      VisibilityComponent: components.VisibilityComponent(e),
      AudioSource: components.AudioSource(e),
      AudioStream: components.AudioStream(e),
      VideoPlayer: components.VideoPlayer(e),
      PointerEvents: components.PointerEvents(e),
      PointerEventsResult: components.PointerEventsResult(e)
    }
    this.transport = {
      type: 'scene',
      filter: () => true,
      send: async (message) => {
        const bytes = message as Uint8Array
        if (bytes.byteLength) this.outbox.push(Uint8Array.from(bytes))
      },
      allowReservedEntities: true
    } as Transport
    e.addTransport(this.transport)
    this.script(0)
  }

  /** One engine frame: take the scene's messages, advance the script, return what changed. */
  async frame(fromScene: Uint8Array | undefined, dt: number): Promise<Uint8Array[]> {
    if (fromScene?.byteLength) this.transport.onmessage!(fromScene)
    this.seconds += dt
    this.tick++
    await this.engine.update(dt)
    this.script(dt)
    await this.engine.update(0)
    return this.outbox.splice(0, this.outbox.length)
  }

  /** A pointer press on the entity whose hover text contains `hoverText`. */
  click(hoverText: string): boolean {
    const { c } = this
    for (const [entity, events] of this.engine.getEntitiesWith(c.PointerEvents)) {
      if (!events.pointerEvents.some((event) => event.eventInfo?.hoverText?.includes(hoverText))) continue
      c.PointerEventsResult.addValue(entity, {
        button: 0,
        state: 1,
        timestamp: 1_000_000 + this.tick,
        tickNumber: this.tick,
        hit: {
          entityId: entity,
          length: 1,
          position: undefined,
          globalOrigin: undefined,
          direction: undefined,
          normalHit: undefined
        }
      })
      return true
    }
    return false
  }

  texts(): Array<{ position: Vec3; text: string }> {
    const found: Array<{ position: Vec3; text: string }> = []
    for (const [entity, shape] of this.engine.getEntitiesWith(this.c.TextShape)) {
      const position = this.c.Transform.getOrNull(entity)?.position ?? { x: 0, y: 0, z: 0 }
      found.push({ position: { ...position }, text: shape.text })
    }
    return found
  }

  private script(dt: number) {
    const { c } = this
    const root = this.engine.RootEntity
    c.EngineInfo.createOrReplace(root, {
      frameNumber: this.tick,
      tickNumber: this.tick,
      totalRuntime: this.seconds,
      sceneHidden: false,
      totalRuntimeF64: this.seconds
    })
    const connected = this.seconds >= this.connectAtSeconds
    if (c.RealmInfo.getOrNull(root)?.isConnectedSceneRoom !== connected) {
      c.RealmInfo.createOrReplace(root, {
        baseUrl: 'http://localhost:8000',
        realmName: 'LocalPreview',
        networkId: 1,
        commsAdapter: 'offline',
        isPreview: true,
        isConnectedSceneRoom: connected
      })
    }

    for (const player of this.players) {
      const position = player.position(this.seconds)
      if (!position) {
        if (c.PlayerIdentityData.has(player.entity)) {
          c.PlayerIdentityData.deleteFrom(player.entity)
          c.AvatarBase.deleteFrom(player.entity)
          c.Transform.deleteFrom(player.entity)
        }
        continue
      }
      if (!c.PlayerIdentityData.has(player.entity)) {
        c.PlayerIdentityData.create(player.entity, { address: player.address, isGuest: false })
        c.AvatarBase.create(player.entity, {
          name: player.name,
          bodyShapeUrn: '',
          skinColor: undefined,
          eyesColor: undefined,
          hairColor: undefined
        })
      }
      const current = c.Transform.getOrNull(player.entity)?.position
      if (!current || current.x !== position.x || current.y !== position.y || current.z !== position.z) {
        c.Transform.createOrReplace(player.entity, { position })
      }
    }

    this.loadModels()
    this.playTweens(dt)
    this.fireTriggers()
    this.answerRaycasts()
  }

  // ── Positions ─────────────────────────────────────────────────────────────
  private world(entity: Entity, depth = 0): { position: Vec3; scale: Vec3 } | null {
    const { c } = this
    const attach = c.AvatarAttach.getOrNull(entity)
    if (attach) {
      const player = this.players.find((p) => p.address === (attach.avatarId ?? '').toLowerCase())
      const at = player && c.Transform.getOrNull(player.entity)?.position
      return at ? { position: { ...at }, scale: { x: 1, y: 1, z: 1 } } : null
    }
    const transform = c.Transform.getOrNull(entity)
    if (!transform) return null
    const parent = transform.parent
    if (!parent || depth > 8) return { position: { ...transform.position }, scale: { ...transform.scale } }
    const above = this.world(parent, depth + 1)
    if (!above) return null
    return {
      position: {
        x: above.position.x + transform.position.x * above.scale.x,
        y: above.position.y + transform.position.y * above.scale.y,
        z: above.position.z + transform.position.z * above.scale.z
      },
      scale: {
        x: above.scale.x * transform.scale.x,
        y: above.scale.y * transform.scale.y,
        z: above.scale.z * transform.scale.z
      }
    }
  }

  private boxes(): Box[] {
    const { c } = this
    const boxes: Box[] = []
    const add = (entity: Entity, center: Vec3, size: Vec3, mask: number) => {
      if (mask === 0) return
      boxes.push({
        entity,
        mask,
        min: { x: center.x - size.x / 2, y: center.y - size.y / 2, z: center.z - size.z / 2 },
        max: { x: center.x + size.x / 2, y: center.y + size.y / 2, z: center.z + size.z / 2 }
      })
    }
    for (const [entity, collider] of this.engine.getEntitiesWith(c.MeshCollider)) {
      if (collider.mesh?.$case !== 'box') continue
      const at = this.world(entity)
      if (at) add(entity, at.position, at.scale, collider.collisionMask ?? 3)
    }
    for (const [entity, model] of this.engine.getEntitiesWith(c.GltfContainer)) {
      if (model.src !== CANARY_MODEL.src) continue
      const at = this.world(entity)
      if (!at) continue
      const mask = (model.visibleMeshesCollisionMask ?? 0) | (model.invisibleMeshesCollisionMask ?? DEFAULT_MODEL_MASK)
      add(entity, at.position, at.scale, mask)
      const slide = this.slideOffset(entity)
      add(
        entity,
        {
          x: at.position.x,
          y: at.position.y + CANARY_MODEL.sliderOffsetY * at.scale.y,
          z: at.position.z + slide * at.scale.z
        },
        at.scale,
        mask
      )
    }
    return boxes
  }

  private slideOffset(entity: Entity): number {
    const startedAt = this.animations.get(entity)
    if (startedAt === undefined) return 0
    // A triangle wave: rest, +reach at a quarter, -reach at three quarters, rest.
    const phase = ((this.seconds - startedAt) % CANARY_MODEL.period) / CANARY_MODEL.period
    const wave = phase < 0.25 ? phase * 4 : phase < 0.75 ? 2 - phase * 4 : phase * 4 - 4
    return CANARY_MODEL.slideReach * wave
  }

  private loadModels() {
    const { c } = this
    for (const [entity, model] of this.engine.getEntitiesWith(c.GltfContainer)) {
      if (model.src === CANARY_MODEL.src && !c.GltfContainerLoadingState.has(entity)) {
        c.GltfContainerLoadingState.create(entity, {
          currentState: 4,
          nodePaths: ['static_collider', 'slider_collider'],
          meshNames: ['box_collider'],
          materialNames: [],
          skinNames: [],
          animationNames: ['slide']
        })
      }
      const playing = c.Animator.getOrNull(entity)?.states.some((state) => state.clip === 'slide' && state.playing)
      if (playing && !this.animations.has(entity)) this.animations.set(entity, this.seconds)
      if (!playing) this.animations.delete(entity)
    }
    for (const [entity] of this.engine.getEntitiesWith(c.GltfContainerLoadingState)) {
      if (!c.GltfContainer.has(entity)) c.GltfContainerLoadingState.deleteFrom(entity)
    }
  }

  // ── Tweens ────────────────────────────────────────────────────────────────
  private playTweens(_dt: number) {
    const { c } = this
    for (const [entity, tween] of this.engine.getEntitiesWith(c.Tween)) {
      const key = JSON.stringify(tween)
      let playing = this.tweens.get(entity)
      if (!playing || playing.key !== key) {
        playing = { startedAt: this.seconds, key }
        this.tweens.set(entity, playing)
      }
      const progress = Math.min((this.seconds - playing.startedAt) / (tween.duration / 1000), 1)
      const state = c.TweenState.getOrNull(entity)
      if (state?.state === 1 && progress >= 1) continue
      if (tween.mode?.$case === 'move' && tween.mode.move.start && tween.mode.move.end) {
        const { start, end } = tween.mode.move
        const transform = c.Transform.getMutableOrNull(entity)
        if (transform) {
          transform.position = {
            x: start.x + (end.x - start.x) * progress,
            y: start.y + (end.y - start.y) * progress,
            z: start.z + (end.z - start.z) * progress
          }
        }
      }
      c.TweenState.createOrReplace(entity, { state: progress >= 1 ? 1 : 0, currentTime: progress })
    }
    for (const entity of [...this.tweens.keys()]) {
      if (c.Tween.has(entity)) continue
      this.tweens.delete(entity)
      c.TweenState.deleteFrom(entity)
    }
  }

  // ── Trigger areas ─────────────────────────────────────────────────────────
  private fireTriggers() {
    const { c } = this
    for (const [area] of this.engine.getEntitiesWith(c.TriggerArea)) {
      const at = this.world(area)
      if (!at) continue
      for (const player of this.players) {
        const position = c.Transform.getOrNull(player.entity)?.position
        const key = `${area}:${player.entity}`
        const inside =
          !!position &&
          Math.abs(position.x - at.position.x) <= at.scale.x / 2 &&
          Math.abs(position.y - at.position.y) <= at.scale.y / 2 &&
          Math.abs(position.z - at.position.z) <= at.scale.z / 2
        if (inside === (this.inside.get(key) ?? false)) continue
        this.inside.set(key, inside)
        c.TriggerAreaResult.addValue(area, {
          triggeredEntity: area,
          triggeredEntityPosition: at.position,
          triggeredEntityRotation: { x: 0, y: 0, z: 0, w: 1 },
          eventType: inside ? 0 : 2,
          timestamp: this.tick,
          trigger: {
            entity: player.entity,
            layers: 4,
            position: position ?? { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 }
          }
        })
      }
    }
  }

  // ── Raycasts ──────────────────────────────────────────────────────────────
  private answerRaycasts() {
    const { c } = this
    let boxes: Box[] | undefined
    for (const [entity, ray] of this.engine.getEntitiesWith(c.Raycast)) {
      const stamp = ray.timestamp ?? 0
      if (this.answered.get(entity) === stamp && c.RaycastResult.has(entity)) continue
      this.answered.set(entity, stamp)
      const origin = this.world(entity)?.position
      const direction = ray.direction?.$case === 'globalDirection' ? ray.direction.globalDirection : undefined
      if (!origin || !direction) continue
      boxes ??= this.boxes()
      const mask = ray.collisionMask ?? 3
      let best: { length: number; entity: Entity } | undefined
      for (const box of boxes) {
        if ((box.mask & mask) === 0) continue
        const length = intersect(origin, direction, box)
        if (length !== undefined && length <= ray.maxDistance && (!best || length < best.length)) {
          best = { length, entity: box.entity }
        }
      }
      c.RaycastResult.createOrReplace(entity, {
        timestamp: stamp,
        globalOrigin: origin,
        direction,
        tickNumber: this.tick,
        hits: best
          ? [
              {
                length: best.length,
                entityId: best.entity,
                position: {
                  x: origin.x + direction.x * best.length,
                  y: origin.y + direction.y * best.length,
                  z: origin.z + direction.z * best.length
                },
                globalOrigin: origin,
                direction,
                normalHit: { x: 0, y: 0, z: 0 }
              }
            ]
          : []
      })
    }
    for (const entity of [...this.answered.keys()]) if (!c.Raycast.has(entity)) this.answered.delete(entity)
  }
}

/** Distance along the ray to an axis-aligned box, or undefined when it misses. */
function intersect(origin: Vec3, direction: Vec3, box: Box): number | undefined {
  let near = -Infinity
  let far = Infinity
  for (const axis of ['x', 'y', 'z'] as const) {
    if (Math.abs(direction[axis]) < 1e-9) {
      if (origin[axis] < box.min[axis] || origin[axis] > box.max[axis]) return undefined
      continue
    }
    const a = (box.min[axis] - origin[axis]) / direction[axis]
    const b = (box.max[axis] - origin[axis]) / direction[axis]
    near = Math.max(near, Math.min(a, b))
    far = Math.min(far, Math.max(a, b))
  }
  if (near > far || far < 0) return undefined
  return near >= 0 ? near : undefined
}
