import { engine } from '@dcl/sdk/ecs'

// Scene time, counted from the ticks the engine gives this scene. Timeouts run on this rather than
// setTimeout, so they still fire on a host whose timers misbehave.

let elapsedSeconds = 0
let tickCount = 0

type Waiter = { atSeconds?: number; atTick?: number; resolve: () => void }
const waiters: Waiter[] = []
const everyTick: Array<(dt: number) => void> = []

export function installClock() {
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

export function onTick(callback: (dt: number) => void) {
  everyTick.push(callback)
}

export function seconds(amount: number): Promise<void> {
  return new Promise((resolve) => waiters.push({ atSeconds: elapsedSeconds + amount, resolve }))
}

export function ticks(amount: number): Promise<void> {
  return new Promise((resolve) => waiters.push({ atTick: tickCount + amount, resolve }))
}

/** Polls `done` once per tick; true when it holds, false once `timeoutSeconds` have passed. */
export async function until(done: () => boolean, timeoutSeconds: number): Promise<boolean> {
  const deadline = elapsedSeconds + timeoutSeconds
  for (;;) {
    if (done()) return true
    if (elapsedSeconds >= deadline) return false
    await ticks(1)
  }
}
