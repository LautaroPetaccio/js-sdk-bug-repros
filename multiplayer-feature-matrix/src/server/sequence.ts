import { errorText, seconds } from '../clock'
import { PREFIX } from '../board'

// Checks that share the physics world or load the tick run one at a time, in the order they were
// queued, so a failing row can be read on its own. Each step has a budget: one that never returns
// (a host call that never answers) is left behind, and the steps after it still get their turn.

const DEFAULT_BUDGET_SECONDS = 60

type Step = { name: string; budgetSeconds: number; run: () => Promise<void> }
const queue: Step[] = []
let running = false
let current = 'starting'

export const currentActivity = () => current

export function enqueue(name: string, run: () => Promise<void>, budgetSeconds = DEFAULT_BUDGET_SECONDS) {
  queue.push({ name, run, budgetSeconds })
  if (!running) void drain()
}

async function drain() {
  running = true
  while (queue.length > 0) {
    const step = queue.shift()!
    current = step.name
    const finished = step.run().then(
      () => true,
      (error) => {
        console.error(`${PREFIX} server step "${step.name}" threw ${errorText(error)}`)
        return true
      }
    )
    const inTime = await Promise.race([finished, seconds(step.budgetSeconds).then(() => false)])
    if (!inTime) {
      console.log(
        `${PREFIX} server step "${step.name}" did not finish in ${step.budgetSeconds} s; moving on without it`
      )
    }
  }
  current = 'idle'
  running = false
}
