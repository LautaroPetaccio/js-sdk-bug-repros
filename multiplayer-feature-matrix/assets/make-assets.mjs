// Writes the three generated assets and the constants the scene checks them against:
//
//   assets/canary.gltf        two unit cubes named as colliders; the upper one slides 1 m either way along z, every 2 s
//   assets/fidelity-64k.bin   64 KiB of every byte value, for the readFile rows
//   assets/fidelity-2m.bin    2 MiB of the same pattern
//   src/generated-assets.ts   sizes and checksums of the two .bin files, and the model's dimensions
//
// No dependencies: `node assets/make-assets.mjs` (or `npm run make-assets`). The output is committed,
// so this only needs to run again when the pattern or the model changes.
import { writeFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))

// ── Byte pattern ────────────────────────────────────────────────────────────
// The first 256 bytes are 0..255 so every value is present whatever the length; the rest is a
// xorshift32 stream seeded with the length. src/pattern.ts holds the same function.
function pattern(length) {
  const bytes = new Uint8Array(length)
  let x = (length ^ 0x9e3779b9) >>> 0 || 1
  for (let i = 0; i < length; i++) {
    if (i < 256) {
      bytes[i] = i
      continue
    }
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    bytes[i] = x & 0xff
  }
  return bytes
}

function fnv1a(bytes) {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

const files = [
  { name: 'fidelity-64k.bin', length: 64 * 1024 },
  { name: 'fidelity-2m.bin', length: 2 * 1024 * 1024 }
].map((file) => {
  const bytes = pattern(file.length)
  writeFileSync(path.join(here, file.name), bytes)
  return { ...file, checksum: fnv1a(bytes) }
})

// ── Model ───────────────────────────────────────────────────────────────────
// The sliding cube sits above the static one and swings both ways from its rest position, so
// nothing a scene checks depends on which way an engine mirrors glTF axes: +y is up everywhere.
const SLIDER_OFFSET_Y = 3
const SLIDE_REACH = 1
const SLIDE_PERIOD_SECONDS = 2

// A unit cube centred on its node: 24 vertices so each face has its own normal.
const faces = [
  { normal: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
  { normal: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
  { normal: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
  { normal: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { normal: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
  { normal: [0, 0, -1], u: [0, 1, 0], v: [1, 0, 0] }
]
const positions = []
const normals = []
const indices = []
for (const [f, { normal, u, v }] of faces.entries()) {
  for (const [a, b] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1]
  ]) {
    positions.push(...[0, 1, 2].map((i) => 0.5 * (normal[i] + a * u[i] + b * v[i])))
    normals.push(...normal)
  }
  indices.push(f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3)
}
const times = [0, 0.25, 0.75, 1].map((t) => t * SLIDE_PERIOD_SECONDS)
const translations = [0, SLIDE_REACH, -SLIDE_REACH, 0].flatMap((z) => [0, SLIDER_OFFSET_Y, z])

const chunks = [
  Buffer.from(new Float32Array(positions).buffer),
  Buffer.from(new Float32Array(normals).buffer),
  Buffer.from(new Uint16Array(indices).buffer),
  Buffer.from(new Float32Array(times).buffer),
  Buffer.from(new Float32Array(translations).buffer)
]
const offsets = []
let length = 0
for (const chunk of chunks) {
  offsets.push(length)
  length += chunk.length
}
const view = (i, target) => ({
  buffer: 0,
  byteOffset: offsets[i],
  byteLength: chunks[i].length,
  ...(target ? { target } : {})
})

const gltf = {
  asset: { version: '2.0', generator: 'multiplayer-feature-matrix/assets/make-assets.mjs' },
  scene: 0,
  scenes: [{ name: 'canary', nodes: [0, 1] }],
  nodes: [
    { name: 'static_collider', mesh: 0 },
    { name: 'slider_collider', mesh: 0, translation: [0, SLIDER_OFFSET_Y, 0] }
  ],
  meshes: [{ name: 'box_collider', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
  animations: [
    {
      name: 'slide',
      channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
      samplers: [{ input: 3, output: 4, interpolation: 'LINEAR' }]
    }
  ],
  accessors: [
    { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
    { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
    { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
    { bufferView: 3, componentType: 5126, count: times.length, type: 'SCALAR', min: [0], max: [SLIDE_PERIOD_SECONDS] },
    { bufferView: 4, componentType: 5126, count: times.length, type: 'VEC3' }
  ],
  bufferViews: [view(0, 34962), view(1, 34962), view(2, 34963), view(3), view(4)],
  buffers: [
    { byteLength: length, uri: `data:application/octet-stream;base64,${Buffer.concat(chunks).toString('base64')}` }
  ]
}
writeFileSync(path.join(here, 'canary.gltf'), JSON.stringify(gltf, null, 2) + '\n')

// ── Constants for the scene ─────────────────────────────────────────────────
const hex = (n) => `0x${n.toString(16).padStart(8, '0')}`
writeFileSync(
  path.join(here, '..', 'src', 'generated-assets.ts'),
  `// Written by assets/make-assets.mjs. Do not edit: run \`npm run make-assets\`.

export const FIDELITY_FILES = [
${files.map((f) => `  { fileName: 'assets/${f.name}', length: ${f.length}, checksum: ${hex(f.checksum)} }`).join(',\n')}
] as const

export const CANARY_MODEL = {
  src: 'assets/canary.gltf',
  clip: 'slide',
  /** How far above the static cube the sliding cube rests, in the model's own units. */
  sliderOffsetY: ${SLIDER_OFFSET_Y},
  /** How far it swings along z, each way from its rest position. */
  slideReach: ${SLIDE_REACH},
  slidePeriodSeconds: ${SLIDE_PERIOD_SECONDS}
} as const
`
)

for (const file of files) console.log(`${file.name}  ${file.length} bytes  fnv1a ${hex(file.checksum)}`)
console.log(`canary.gltf  ${JSON.stringify(gltf).length} bytes`)
