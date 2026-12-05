import { engine } from '@dcl/sdk/ecs'

// Scene time, counted from the ticks the engine gives this scene. Every timeout in the matrix is
// driven from here rather than from setTimeout, so a host with broken timers still turns a
// PENDING row into a FAIL.

let elapsedSeconds = 0
let tickCount = 0
let installed = false

type Waiter = { atSeconds?: number; atTick?: number; resolve: () => void }
const waiters: Waiter[] = []
const everyTick: Array<(dt: number) => void> = []

export function installClock() {
  if (installed) return
  installed = true
  engine.addSystem((dt: number) => {
    elapsedSeconds += dt
    tickCount++
    for (const callback of everyTick) callback(dt)
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]
      const due =
        (waiter.atSeconds !== undefined && elapsedSeconds >= waiter.atSeconds) ||
        (waiter.atTick !== undefined && tickCount >= waiter.atTick)
      if (!due) continue
      waiters.splice(i, 1)
      waiter.resolve()
    }
  })
}

export const sceneSeconds = () => elapsedSeconds
export const sceneTicks = () => tickCount

/** Runs `callback` on every tick, before any waiter is released. */
export function onTick(callback: (dt: number) => void) {
  everyTick.push(callback)
}

export function seconds(amount: number): Promise<void> {
  return new Promise((resolve) => waiters.push({ atSeconds: elapsedSeconds + amount, resolve }))
}

export function ticks(amount: number): Promise<void> {
  return new Promise((resolve) => waiters.push({ atTick: tickCount + amount, resolve }))
}

/** Polls `done` once per tick; resolves true when it holds, false once `timeoutSeconds` have passed. */
export async function until(done: () => boolean, timeoutSeconds: number): Promise<boolean> {
  const deadline = elapsedSeconds + timeoutSeconds
  for (;;) {
    if (done()) return true
    if (elapsedSeconds >= deadline) return false
    await ticks(1)
  }
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}
