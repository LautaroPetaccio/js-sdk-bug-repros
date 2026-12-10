import { isServer } from '@dcl/sdk/network'
import { isServer as askRuntime } from '~system/EngineApi'
import { runClient } from './client'
import { PREFIX } from './protocol'
import { runServer } from './server'

// One bundle, two roles: the authoritative server's headless engine and every player's explorer.
export async function main() {
  const server = await askRuntime({}).then(
    (response) => !!response.isServer,
    () => isServer()
  )
  console.log(`${PREFIX} running as the ${server ? 'authoritative server' : 'client'}`)
  if (server) runServer()
  else runClient()
}
