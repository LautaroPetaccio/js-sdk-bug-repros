// Wire format of the worlds scene host socket (dcl-one services/catalyst/worlds/src/scene_state):
// frames are [type u8][body], type 1 Auth, 2 Init, 3 Crdt. CRDT messages are little-endian.

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Engine, Schemas } = require('@dcl/ecs/dist-cjs/index.js')

export const AUTH = 1
export const INIT = 2
export const CRDT = 3

export const PUT_COMPONENT = 1
export const DELETE_ENTITY = 3

export const TRANSFORM = 1
export const MAX_GENERATION = 0xffff
// MAX_CLIENT_GENERATION_LEAD in the PR is 256; one past it from a never-deleted number.
export const LEAPING_GENERATION = 257
// Probe value that asks the hosted scene for the tick spike; must match src/index.ts.
export const SPIKE_SIGNAL = 1000

const ids = Engine()
export const MARKER_ID = ids.defineComponent('worlds-scene-host-hardening::Marker', { tag: Schemas.String }).componentId
export const REPORT_ID = ids.defineComponent('worlds-scene-host-hardening::Report', { json: Schemas.String }).componentId
export const PROBE_ID = ids.defineComponent('worlds-scene-host-hardening::Probe', { n: Schemas.Int }).componentId

export const pack = (number, generation) => ((generation << 16) | number) >>> 0
export const numberOf = (entity) => entity & 0xffff
export const generationOf = (entity) => entity >>> 16

export function put(entity, componentId, timestamp, data) {
  const out = Buffer.alloc(24 + data.length)
  out.writeUInt32LE(out.length, 0)
  out.writeUInt32LE(PUT_COMPONENT, 4)
  out.writeUInt32LE(entity, 8)
  out.writeUInt32LE(componentId, 12)
  out.writeUInt32LE(timestamp, 16)
  out.writeUInt32LE(data.length, 20)
  Buffer.from(data).copy(out, 24)
  return out
}

export function deleteEntity(entity) {
  const out = Buffer.alloc(12)
  out.writeUInt32LE(12, 0)
  out.writeUInt32LE(DELETE_ENTITY, 4)
  out.writeUInt32LE(entity, 8)
  return out
}

export function probe(n) {
  const b = Buffer.alloc(4)
  b.writeInt32LE(n, 0)
  return b
}

// Transform: position(3f) rotation(4f) scale(3f) parent(u32 at 40).
export function transform(parent) {
  const b = Buffer.alloc(44)
  b.writeFloatLE(1, 24) // rotation.w
  b.writeFloatLE(1, 28)
  b.writeFloatLE(1, 32)
  b.writeFloatLE(1, 36)
  b.writeUInt32LE(parent, 40)
  return b
}

export function decode(body) {
  const buf = Buffer.from(body)
  const out = []
  let o = 0
  while (o + 8 <= buf.length) {
    const len = buf.readUInt32LE(o)
    const type = buf.readUInt32LE(o + 4)
    if (len < 8 || o + len > buf.length) break
    if (type === PUT_COMPONENT && len >= 24) {
      const dataLen = buf.readUInt32LE(o + 20)
      out.push({
        type: 'put',
        entity: buf.readUInt32LE(o + 8),
        componentId: buf.readUInt32LE(o + 12),
        timestamp: buf.readUInt32LE(o + 16),
        data: buf.subarray(o + 24, o + 24 + dataLen)
      })
    } else if (type === DELETE_ENTITY && len >= 12) {
      out.push({ type: 'delete', entity: buf.readUInt32LE(o + 8) })
    }
    o += len
  }
  return out
}

// Schemas.String is a u32 length then UTF-8; the Report holds one JSON string.
export function readReport(msg) {
  if (msg.type !== 'put' || msg.componentId !== REPORT_ID) return null
  const json = msg.data.subarray(4).toString('utf8')
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

// The two client batches, for an attacker whose range is [start, start + size).
export function brickBatch(start) {
  return Buffer.concat([
    deleteEntity(pack(start, MAX_GENERATION)),
    put(pack(start + 1, MAX_GENERATION), PROBE_ID, 1, probe(-1)),
    deleteEntity(pack(start + 2, LEAPING_GENERATION))
  ])
}

export function reuseBatch(start) {
  return Buffer.concat([0, 1, 2].map((i) => put(pack(start + i, 0), PROBE_ID, 1, probe(i))))
}

// `parent` is the first entity number of a client slot nobody holds yet.
export function graftBatch(start, parent) {
  return Buffer.concat([
    put(pack(start + 3, 0), TRANSFORM, 1, transform(parent)),
    put(pack(start + 4, 0), TRANSFORM, 1, transform(0))
  ])
}
