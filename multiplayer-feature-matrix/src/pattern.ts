// The byte pattern every fidelity row uses, in messages, components and deployed files.
// The first 256 bytes are 0..255, so every value is present in any payload of 256 bytes or more;
// the rest is a xorshift32 stream seeded with the length. assets/make-assets.mjs writes the same
// stream into the .bin files.

function nextState(x: number): number {
  x ^= x << 13
  x >>>= 0
  x ^= x >>> 17
  x ^= x << 5
  return x >>> 0
}

/** Calls `visit(index, byte)` for each byte of the pattern from `from` (inclusive) to `to` (exclusive). */
export function walkPattern(
  length: number,
  visit: (index: number, byte: number) => void,
  cursor: PatternCursor = patternCursor(length),
  to: number = length
): PatternCursor {
  let { index, state } = cursor
  for (; index < to; index++) {
    if (index < 256) {
      visit(index, index)
      continue
    }
    state = nextState(state)
    visit(index, state & 0xff)
  }
  return { index, state }
}

export type PatternCursor = { index: number; state: number }

export function patternCursor(length: number): PatternCursor {
  return { index: 0, state: (length ^ 0x9e3779b9) >>> 0 || 1 }
}

export function makePattern(length: number): number[] {
  const bytes = new Array<number>(length)
  walkPattern(length, (index, byte) => (bytes[index] = byte))
  return bytes
}

export type PatternVerdict = { ok: boolean; detail: string }

/**
 * Compares `bytes` with the pattern for `expectedLength`. Values are masked to 8 bits first:
 * Schemas.Byte is a signed int8, so 128..255 arrive as negative numbers.
 */
export function checkPattern(bytes: ArrayLike<number>, expectedLength: number): PatternVerdict {
  if (bytes.length !== expectedLength) {
    return { ok: false, detail: `${bytes.length} bytes instead of ${expectedLength}` }
  }
  let firstBad = -1
  let got = 0
  let wanted = 0
  walkPattern(expectedLength, (index, byte) => {
    if (firstBad === -1 && (bytes[index] & 0xff) !== byte) {
      firstBad = index
      got = bytes[index] & 0xff
      wanted = byte
    }
  })
  if (firstBad !== -1) return { ok: false, detail: `byte ${firstBad} is ${got}, expected ${wanted}` }
  return { ok: true, detail: `${expectedLength} bytes exact` }
}

export const FNV_OFFSET = 0x811c9dc5

export function fnv1aStep(hash: number, byte: number): number {
  return Math.imul(hash ^ (byte & 0xff), 0x01000193) >>> 0
}

export function formatBytes(length: number): string {
  if (length >= 1024 * 1024) return `${+(length / (1024 * 1024)).toFixed(1)} MiB`
  if (length >= 1024) return `${+(length / 1024).toFixed(1)} KiB`
  return `${length} B`
}
