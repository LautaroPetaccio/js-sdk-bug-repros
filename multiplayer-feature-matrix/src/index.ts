import { isServer } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'
import { Board, PREFIX } from './board'
import { installClock } from './clock'
import { runClient } from './client'
import { runServer } from './server'

// One scene, two roles. With `authoritativeMultiplayer` set, the hosting backend runs this same
// bundle in a headless engine as the authoritative server, and every explorer runs it as a client.
// Each side works through its own rows (src/catalog.ts lists them all); the server publishes its
// verdicts as synced state, so one player standing in the scene reads both halves on the board.
//
// Every verdict is also logged once, on the side that reached it, as
//   [mp-matrix] <side> <PASS|FAIL|N/A> <section>/<row> [<guard>] - <detail>

export let board: Board | undefined

export async function main() {
  installClock()
  // The SDK resolves the role with this same call; asking again here just waits for the answer.
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  console.log(`${PREFIX} running as the ${server ? 'authoritative server' : 'client'}`)
  board = server ? runServer() : runClient()
}
