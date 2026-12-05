import { errorText } from '../clock'
import { PREFIX } from '../board'

// Checks that share the physics world or load the tick run one at a time, in the order they were
// queued, so a failing row can be read on its own.

type Step = { name: string; run: () => Promise<void> }
const queue: Step[] = []
let running = false
let current = 'starting'

export const currentActivity = () => current

export function enqueue(name: string, run: () => Promise<void>) {
  queue.push({ name, run })
  if (!running) void drain()
}

async function drain() {
  running = true
  while (queue.length > 0) {
    const step = queue.shift()!
    current = step.name
    try {
      await step.run()
    } catch (error) {
      console.error(`${PREFIX} server step "${step.name}" threw ${errorText(error)}`)
    }
  }
  current = 'idle'
  running = false
}
