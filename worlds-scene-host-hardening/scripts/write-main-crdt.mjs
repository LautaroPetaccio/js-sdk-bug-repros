// Writes main.crdt: a Marker on ROOT (0), PLAYER (1) and entity 405, all below the renderer-local
// floor (406), plus one on entity 600 as the control. The PR stops the host seeding the first three.
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const { Engine, Schemas } = require('@dcl/ecs/dist-cjs/index.js')

export const MARKER_NAME = 'worlds-scene-host-hardening::Marker'
export const MARKED = [0, 1, 405, 600]

const engine = Engine()
const Marker = engine.defineComponent(MARKER_NAME, { tag: Schemas.String })
const chunks = []
engine.addTransport({ filter: () => true, send: async (bytes) => void chunks.push(Buffer.from(bytes)) })
for (const entity of MARKED) Marker.create(entity, { tag: `main.crdt:${entity}` })
await engine.update(1)

const out = Buffer.concat(chunks)
writeFileSync(new URL('../main.crdt', import.meta.url), out)
console.log(`main.crdt: ${out.length} bytes, Marker ${Marker.componentId} on entities ${MARKED.join(', ')}`)
