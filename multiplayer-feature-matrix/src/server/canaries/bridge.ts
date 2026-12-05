import { engine } from '@dcl/sdk/ecs'
import { readFile } from '~system/Runtime'
import { Board } from '../../board'
import { ticks } from '../../clock'
import { FIDELITY_FILES } from '../../generated-assets'
import { FNV_OFFSET, fnv1aStep, formatBytes, makePattern, patternCursor, walkPattern } from '../../pattern'
import { BigPayload, PAYLOAD_BYTES, PAYLOAD_TEXT, SYNC_ID } from '../../protocol'
import { syncWhenReady } from '../publish'

// [binary bridge]
// Bytes crossing between the engine and the scene, checked value by value: every byte from 0 to
// 255 is in each payload. The message rows of this guard are on the client (it has to send).

const READ_TIMEOUT_SECONDS = 30
/** Bytes compared per tick, so checking 2 MiB does not show up as a tick gap. */
const CHECK_CHUNK = 256 * 1024

const ROW_OF: Record<string, string> = {
  'assets/fidelity-64k.bin': 'bridge.readfile-64k',
  'assets/fidelity-2m.bin': 'bridge.readfile-2m'
}

/** The server's half of the large-component row: one synced value just under the SDK's 12 KiB cap. */
export function publishBigPayload() {
  const entity = engine.addEntity()
  BigPayload.create(entity, { bytes: makePattern(PAYLOAD_BYTES), text: PAYLOAD_TEXT })
  syncWhenReady(entity, [BigPayload.componentId], SYNC_ID.payload)
}

export async function checkReadFile(board: Board) {
  for (const file of FIDELITY_FILES) {
    const id = ROW_OF[file.fileName]
    board.pending(
      id,
      'reading',
      READ_TIMEOUT_SECONDS,
      `readFile(${file.fileName}) did not answer in ${READ_TIMEOUT_SECONDS} s`
    )
    await new Promise<void>((done) => {
      board.run(id, async () => {
        try {
          const readFrom = Date.now()
          const { content } = await readFile({ fileName: file.fileName })
          const readMs = Date.now() - readFrom
          if (content.length !== file.length) {
            return board.fail(id, `${content.length} bytes instead of ${file.length}`)
          }
          let hash = FNV_OFFSET
          let firstBad = -1
          let cursor = patternCursor(file.length)
          while (cursor.index < file.length) {
            cursor = walkPattern(
              file.length,
              (index, byte) => {
                hash = fnv1aStep(hash, content[index])
                if (firstBad === -1 && content[index] !== byte) firstBad = index
              },
              cursor,
              Math.min(cursor.index + CHECK_CHUNK, file.length)
            )
            await ticks(1)
          }
          const checksum = `0x${hash.toString(16).padStart(8, '0')}`
          if (firstBad !== -1) return board.fail(id, `byte ${firstBad} is ${content[firstBad]}; checksum ${checksum}`)
          board.verdict(
            id,
            hash === file.checksum,
            `${formatBytes(file.length)} exact, checksum ${checksum}${hash === file.checksum ? '' : ' differs from the one generated'}, read in ${readMs} ms`
          )
        } finally {
          done()
        }
      })
    })
  }
}
