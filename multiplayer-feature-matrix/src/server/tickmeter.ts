import { onTick } from '../clock'

// Wall-clock time of every server tick for the last minute. The tick-rate rows, and every canary
// that has to show the server kept its pace while something else happened, read from here.

const KEEP_MS = 60_000
const stamps: number[] = []
let head = 0
let total = 0
let worstGapMs = 0
let dtSeconds = 0

export function installTickMeter() {
  onTick((dt) => {
    const now = Date.now()
    if (total > 0) worstGapMs = Math.max(worstGapMs, now - stamps[stamps.length - 1])
    stamps.push(now)
    total++
    dtSeconds += dt
    while (stamps[head] < now - KEEP_MS) head++
    if (head > 4096) {
      stamps.splice(0, head)
      head = 0
    }
  })
}

export type TickWindow = { ticks: number; hz: number; maxGapMs: number; seconds: number }

/** Ticks between two wall-clock times. The gap that ends on the first tick in the window counts. */
export function tickWindow(fromMs: number, toMs: number = Date.now()): TickWindow {
  let ticks = 0
  let maxGapMs = 0
  for (let i = head; i < stamps.length; i++) {
    const at = stamps[i]
    if (at < fromMs || at > toMs) continue
    ticks++
    if (i > 0) maxGapMs = Math.max(maxGapMs, at - Math.max(stamps[i - 1], fromMs))
  }
  // A window that ends long after its last tick is a stall still in progress.
  const last = stamps[stamps.length - 1] ?? fromMs
  if (toMs - Math.max(last, fromMs) > maxGapMs) maxGapMs = toMs - Math.max(last, fromMs)
  const seconds = Math.max((toMs - fromMs) / 1000, 0.001)
  return { ticks, hz: ticks / seconds, maxGapMs, seconds }
}

export const totalTicks = () => total
export const worstGapSinceStart = () => worstGapMs
export const totalDtSeconds = () => dtSeconds

export function describeWindow(window: TickWindow): string {
  return `${window.hz.toFixed(1)} ticks/s, largest gap ${Math.round(window.maxGapMs)} ms`
}
