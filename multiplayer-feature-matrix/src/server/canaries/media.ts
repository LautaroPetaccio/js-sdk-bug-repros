import { AudioSource, AudioStream, engine, Transform, VideoPlayer } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { Board } from '../../board'
import { seconds } from '../../clock'
import { MAX_TICK_GAP_MS, MIN_TICK_HZ } from '../../protocol'
import { describeWindow, tickWindow } from '../tickmeter'
import { hostStillWorks } from './host'

// [media components]
// A headless server has nothing to play, but scenes written for clients create these components
// on both sides. Adding them must cost the server nothing: same tick rate, same event loop.

const WATCH_SECONDS = 5

export async function checkMedia(board: Board) {
  const id = 'media.components'
  board.pending(id, 'adding the components', 30, 'the check did not finish')
  const entity = engine.addEntity()
  Transform.create(entity, { position: Vector3.create(8, 2, 12) })
  const addedAt = Date.now()
  // Nothing behind these addresses: the test is the components, not the media.
  AudioSource.create(entity, { audioClipUrl: 'assets/absent-on-purpose.mp3', playing: true, loop: true, volume: 0 })
  AudioStream.create(entity, { url: 'https://media.invalid/stream', playing: true, volume: 0 })
  VideoPlayer.create(entity, { src: 'https://media.invalid/video.mp4', playing: true, loop: true, volume: 0 })

  await seconds(WATCH_SECONDS)
  const window = tickWindow(addedAt)
  const host = await hostStillWorks()
  AudioSource.deleteFrom(entity)
  AudioStream.deleteFrom(entity)
  VideoPlayer.deleteFrom(entity)
  board.verdict(
    id,
    host.ok && window.hz >= MIN_TICK_HZ && window.maxGapMs <= MAX_TICK_GAP_MS,
    `${WATCH_SECONDS} s with AudioSource, AudioStream and VideoPlayer on an entity: ${describeWindow(window)}; ${host.detail}`
  )
}
