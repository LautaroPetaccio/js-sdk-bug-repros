// Raw scene-state-server scene for the dcl-one worlds scene host (dcl-one#4025). The host wraps this
// in (function (module, exports) { ... }) and calls module.exports.onStart once, then
// module.exports.onUpdate(dt) each tick; it also provides registerScene, setImmediate, console and
// the ~system modules. No @dcl/sdk: the host runs this CommonJS directly, the way its own tests do.
//
// Three checks a scene can author against the host; the two client-authored ones live in peer/peer.mjs.

var EngineApi = require('~system/EngineApi')
var SignedFetch = require('~system/SignedFetch')

var TAG = '[worlds-scene-host-hardening]'

// Component ids: componentNumberFromName(...) in @dcl/ecs. Must match scripts/write-main-crdt.mjs
// and peer/protocol.mjs.
var MARKER_ID = 1106450924
var REPORT_ID = 2630638772
var PROBE_ID = 1222440260
var TRANSFORM_ID = 1

var MARKED = [0, 1, 405, 600]
var REPORT_ENTITY = 700 // server band (>= the renderer-local floor 406); the server may author it.

var STORAGE_URL = 'https://storage.decentraland.org/values/worlds-scene-host-hardening'
var HEADER_CALLS = 40
var HEADERS_TICK = 5
var SPIN_MS = 150
var SPIKE_SIGNAL = 1000

// --- CRDT wire helpers: [len u32][type u32][entity u32][component u32][ts u32][dataLen u32][data], LE.
function putComponent(entity, componentId, timestamp, data) {
  var buf = new Uint8Array(24 + data.length)
  var view = new DataView(buf.buffer)
  view.setUint32(0, buf.length, true)
  view.setUint32(4, 1, true)
  view.setUint32(8, entity, true)
  view.setUint32(12, componentId, true)
  view.setUint32(16, timestamp, true)
  view.setUint32(20, data.length, true)
  buf.set(data, 24)
  return buf
}

function utf8(s) {
  var out = []
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i)
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  return out
}

function encodeString(s) {
  var bytes = utf8(s)
  var out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length, true)
  out.set(bytes, 4)
  return out
}

// Scan a CRDT chunk for PUT_COMPONENT messages; call cb(entity, componentId, dataView, dataOffset).
function scanPuts(chunk, cb) {
  if (!chunk || !chunk.length) return
  var view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  for (var o = 0; o + 8 <= chunk.byteLength; ) {
    var len = view.getUint32(o, true)
    if (len < 8 || o + len > chunk.byteLength) return
    if (view.getUint32(o + 4, true) === 1 && len >= 24) {
      cb(view.getUint32(o + 8, true), view.getUint32(o + 12, true), view, o + 24)
    }
    o += len
  }
}

function hasSpikeSignal(chunk) {
  var found = false
  scanPuts(chunk, function (entity, componentId, view, dataOffset) {
    if (componentId === PROBE_ID && dataOffset + 4 <= chunk.byteLength && view.getInt32(dataOffset, true) === SPIKE_SIGNAL) {
      found = true
    }
  })
  return found
}

var clients = {}
var spikeAsked = false

registerScene(
  { reservedLocalEntities: 512, networkEntitiesLimit: { serverLimit: 512, clientLimit: 512 } },
  function (event) {
    if (event.type === 'open' && event.client) clients[event.clientId] = event.client
    if (event.type === 'close') delete clients[event.clientId]
  }
)

var report = {
  tick: 0,
  staticCrdt: { seeded: [], verdict: 'PENDING' },
  getHeaders: { calls: HEADER_CALLS, signed: null, verdict: 'PENDING' },
  tickBudget: { spikeTick: null, spinMsPerPhase: SPIN_MS, spun: false, survived: false }
}

var reportSeq = 0
function publish() {
  reportSeq++
  var bytes = putComponent(REPORT_ENTITY, REPORT_ID, reportSeq, encodeString(JSON.stringify(report)))
  EngineApi.crdtSendToRenderer({ data: bytes }) // server snapshot, for a late joiner's Init
  for (var id in clients) clients[id].sendCrdtMessage(bytes) // fan out to connected clients
}

module.exports.onStart = async function () {
  // The host seeds a static main.crdt into the server engine; crdtGetState returns what survived.
  var state = await EngineApi.crdtGetState({ data: new Uint8Array() })
  var seeded = []
  var chunks = (state && state.data) || []
  for (var i = 0; i < chunks.length; i++) {
    scanPuts(chunks[i], function (entity, componentId) {
      if (componentId === MARKER_ID && MARKED.indexOf(entity) >= 0 && seeded.indexOf(entity) < 0) {
        seeded.push(entity)
      }
    })
  }
  seeded.sort(function (a, b) { return a - b })
  var rendererLocal = seeded.filter(function (e) { return e < 406 })
  report.staticCrdt = {
    seeded: seeded,
    verdict: seeded.indexOf(600) < 0 ? 'NOT MEASURABLE' : rendererLocal.length ? 'BUG REPRODUCED' : 'FIXED'
  }
  console.log(TAG, 'static main.crdt seeded entities', seeded.join(','), report.staticCrdt.verdict)
}

function spin(ms) {
  var end = Date.now() + ms
  while (Date.now() < end) {}
}

module.exports.onUpdate = function () {
  report.tick++
  var tick = report.tick

  // Relay what each client sent to every other client, as a scene-state-server scene does. This is
  // what lets the peer's observer see the attacker's and heir's CRDT (host-filtered) in peer.mjs.
  for (var id in clients) {
    var msgs = clients[id].getMessages()
    for (var i = 0; i < msgs.length; i++) {
      if (hasSpikeSignal(msgs[i])) spikeAsked = true
      for (var other in clients) if (other !== id) clients[other].sendCrdtMessage(msgs[i])
    }
  }

  if (tick === 1) publish() // ship the static-crdt verdict once the first client can hear it

  if (tick === HEADERS_TICK) {
    var calls = []
    for (var k = 0; k < HEADER_CALLS; k++) calls.push(SignedFetch.getHeaders({ url: STORAGE_URL }))
    Promise.all(calls).then(function (results) {
      var signed = results.filter(function (r) { return r.headers && Object.keys(r.headers).length > 0 }).length
      report.getHeaders.signed = signed
      report.getHeaders.verdict = signed === 0 ? 'NOT MEASURABLE' : signed === HEADER_CALLS ? 'BUG REPRODUCED' : 'FIXED'
      console.log(TAG, 'getHeaders signed ' + signed + ' of ' + HEADER_CALLS + ' in one tick', report.getHeaders.verdict)
      publish()
    })
  }

  // The host skips its outbound flush on a tick it aborts, so a fixed host would stop the scene
  // before any "spike happened" report could reach the peer. Arm on the tick the request lands (that
  // report flushes), overrun on the NEXT tick, and only a surviving host reports again after.
  var t = report.tickBudget
  if (t.spikeTick === null && spikeAsked && tick > HEADERS_TICK) {
    t.spikeTick = tick + 1
    publish()
    console.log(TAG, 'tick ' + tick + ': spike armed for tick ' + t.spikeTick)
  } else if (t.spikeTick !== null && !t.spun && tick === t.spikeTick) {
    t.spun = true
    console.log(TAG, 'tick ' + tick + ': spinning ' + SPIN_MS + ' ms in onUpdate and ' + SPIN_MS + ' ms in setImmediate')
    spin(SPIN_MS)
    setImmediate(function () { spin(SPIN_MS) })
  } else if (t.spun && !t.survived && tick > t.spikeTick) {
    t.survived = true
    console.log(TAG, 'survived ' + 2 * SPIN_MS + ' ms of JS in tick ' + t.spikeTick + ': BUG REPRODUCED')
    publish()
  }
}
