import { isServer } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'
import { installClock } from './clock'
import { runClient } from './client'
import { runServer } from './server'

// With `authoritativeMultiplayer` set, a headless engine runs this bundle as the server and each
// explorer runs it as a client. The client sends numbered bursts to the server and asks the server
// for bursts back; each receiver counts how many arrive out of order.
export async function main() {
  installClock()
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  if (server) runServer()
  else runClient()
}
