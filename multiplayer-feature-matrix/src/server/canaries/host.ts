import { Board } from '../../board'
import { errorText } from '../../clock'

// [scene-host event loop]
// A host whose JavaScript engine never runs its background or foreground tasks still ticks the
// scene, so nothing looks wrong until something needs one: WebAssembly compilation is the usual
// first casualty. These rows ask for exactly that work.

/** (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)) */
const ADD_MODULE = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x02,
  0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20,
  0x01, 0x6a, 0x0b
]
const HOST_TIMEOUT_SECONDS = 5

type Wasm = {
  instantiate(source: Uint8Array | object): Promise<any>
  compile(source: Uint8Array): Promise<object>
}
const wasm = (): Wasm | undefined => (globalThis as unknown as { WebAssembly?: Wasm }).WebAssembly

async function instantiateAndAdd(): Promise<number> {
  const { instance } = await wasm()!.instantiate(new Uint8Array(ADD_MODULE))
  return instance.exports.add(2, 3)
}

async function compileAndAdd(): Promise<number> {
  const module = await wasm()!.compile(new Uint8Array(ADD_MODULE))
  const instance = await wasm()!.instantiate(module)
  return instance.exports.add(20, 22)
}

/** 1000 chained reactions, then 100 awaits: only finishes if the microtask queue is drained. */
async function promiseChain(): Promise<number> {
  let chain = Promise.resolve(0)
  for (let i = 0; i < 1000; i++) chain = chain.then((value) => value + 1)
  let total = await chain
  for (let i = 0; i < 100; i++) total += await Promise.resolve(1)
  return total
}

function timer(ms: number): Promise<number> {
  const from = Date.now()
  return new Promise((resolve) => setTimeout(() => resolve(Date.now() - from), ms))
}

export function startHostCanary(board: Board) {
  const begin = (id: string, what: string) =>
    board.pending(id, 'waiting', HOST_TIMEOUT_SECONDS, `${what} did not finish in ${HOST_TIMEOUT_SECONDS} s`)

  if (!wasm()) {
    board.na('host.wasm-instantiate', 'this host has no WebAssembly global')
    board.na('host.wasm-compile', 'this host has no WebAssembly global')
  } else {
    begin('host.wasm-instantiate', 'WebAssembly.instantiate')
    board.run('host.wasm-instantiate', async () => {
      const from = Date.now()
      const sum = await instantiateAndAdd()
      board.verdict(
        'host.wasm-instantiate',
        sum === 5,
        `resolved in ${Date.now() - from} ms; exported add(2, 3) returned ${sum}`
      )
    })
    begin('host.wasm-compile', 'WebAssembly.compile')
    board.run('host.wasm-compile', async () => {
      const from = Date.now()
      const sum = await compileAndAdd()
      board.verdict(
        'host.wasm-compile',
        sum === 42,
        `compiled and instantiated in ${Date.now() - from} ms; add(20, 22) returned ${sum}`
      )
    })
  }

  begin('host.microtasks', 'a chain of 1000 promise reactions and 100 awaits')
  board.run('host.microtasks', async () => {
    const from = Date.now()
    const total = await promiseChain()
    board.verdict('host.microtasks', total === 1100, `${total} of 1100 steps ran, in ${Date.now() - from} ms`)
  })

  if (typeof setTimeout !== 'function') {
    board.fail('host.timer', 'this host has no setTimeout')
  } else {
    begin('host.timer', 'a 0 ms and a 200 ms timer')
    board.run('host.timer', async () => {
      const [soon, later] = await Promise.all([timer(0), timer(200)])
      board.verdict(
        'host.timer',
        later >= 180,
        `the 0 ms timer fired after ${soon} ms, the 200 ms one after ${later} ms`
      )
    })
  }
}

/** The same work again, for canaries that have to show the host still runs its tasks afterwards. */
export async function hostStillWorks(): Promise<{ ok: boolean; detail: string }> {
  try {
    const parts: string[] = []
    if (wasm()) {
      const sum = await instantiateAndAdd()
      if (sum !== 5) return { ok: false, detail: `WebAssembly add(2, 3) returned ${sum}` }
      parts.push('WebAssembly')
    }
    const total = await promiseChain()
    if (total !== 1100) return { ok: false, detail: `the promise chain stopped at ${total}` }
    parts.push('promises')
    if (typeof setTimeout === 'function') {
      await timer(50)
      parts.push('timers')
    }
    return { ok: true, detail: `${parts.join(', ')} still work` }
  } catch (error) {
    return { ok: false, detail: `threw ${errorText(error)}` }
  }
}
