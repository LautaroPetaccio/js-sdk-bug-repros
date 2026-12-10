import { engine, PlayerIdentityData, TextAlignMode, TextShape, Transform } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'
import { myProfile } from '@dcl/sdk/network'
import { onTick, seconds, until } from './clock'
import {
  ARRIVAL_TIMEOUT_SECONDS,
  check,
  checksum,
  makePayload,
  PREFIX,
  room,
  SEND_GAP_SECONDS,
  SIZES,
  Status,
  UpResults,
  UpState
} from './protocol'

export function runClient() {
  console.log(`${PREFIX} running as a client`)
  const session = Math.floor(Math.random() * 1_000_000_000)
  const address = () =>
    (PlayerIdentityData.getOrNull(engine.PlayerEntity)?.address ?? myProfile.userId ?? '').toLowerCase()

  const board = engine.addEntity()
  Transform.create(board, { position: Vector3.create(8, 3.5, 8) })
  TextShape.create(board, {
    text: 'WAITING: starting',
    fontSize: 1.2,
    width: 14,
    height: 8,
    textWrapping: true,
    textAlign: TextAlignMode.TAM_MIDDLE_CENTER,
    textColor: Color4.White()
  })

  // Client -> server, as the server checked it; a refused send is recorded here.
  const refusedUp: (Status | undefined)[] = SIZES.map(() => undefined)
  let upDone = false
  const serverState = (): UpState | undefined => {
    for (const [, results] of engine.getEntitiesWith(UpResults)) {
      try {
        return JSON.parse(results.json) as UpState
      } catch {
        return undefined
      }
    }
    return undefined
  }
  const up = (): Status[] => {
    const mine = serverState()?.clients[address()]
    return SIZES.map((_, i) => {
      const status = refusedUp[i] ?? (mine?.session === session ? mine.statuses[i] : 'pending')
      return status === 'pending' && upDone ? 'lost' : status
    })
  }

  // Server -> client, checked here.
  const down: Status[] = SIZES.map(() => 'pending')
  let downDone = false
  room.onMessage('down', (data) => {
    if (data.session !== session || !SIZES[data.index]) return
    down[data.index] = check(data)
    console.log(`${PREFIX} client: server -> client ${SIZES[data.index].label}: ${down[data.index]}`)
  })

  let activity = 'waiting for the authoritative server'
  void (async () => {
    await until(() => !!serverState() && room.isReady() && !!address(), 3600)
    for (let index = 0; index < SIZES.length; index++) {
      const size = SIZES[index]
      activity = `sending ${size.label} to the server`
      const data = makePayload(size.bytes, session)
      const refuse = (error: unknown) => {
        refusedUp[index] = `refused: ${error}`
        console.log(`${PREFIX} client: client -> server ${size.label} refused: ${error}`)
      }
      try {
        room.send('up', { session, index, size: size.bytes, sum: checksum(data), data }).catch(refuse)
      } catch (error) {
        refuse(error)
      }
      await seconds(SEND_GAP_SECONDS)
    }
    activity = 'waiting for the server to check what it received'
    await until(() => up().every((status) => status !== 'pending'), ARRIVAL_TIMEOUT_SECONDS)
    upDone = true

    activity = 'receiving from the server'
    void room.send('downRequest', { session })
    await until(
      () => down.every((status) => status !== 'pending'),
      SIZES.length * SEND_GAP_SECONDS + ARRIVAL_TIMEOUT_SECONDS
    )
    for (let i = 0; i < down.length; i++) if (down[i] === 'pending') down[i] = 'lost'
    downDone = true
    activity = 'done'
  })()

  let lastVerdict = ''
  let sinceRender = 1
  onTick((dt) => {
    sinceRender += dt
    if (sinceRender < 0.5) return
    sinceRender = 0
    const upStatuses = up()
    const verdict = judge(upStatuses, down, upDone && downDone, activity, !!serverState())
    if (verdict !== lastVerdict) {
      lastVerdict = verdict
      console.log(`${PREFIX} ${verdict}`)
    }
    const lines = [
      'custom event size cap (auth server)',
      verdict,
      '',
      'size: client -> server | server -> client',
      ...SIZES.map((size, i) => `${size.label}: ${upStatuses[i]} | ${down[i]}`),
      '',
      'One custom event per size each way, a second apart; intact = length and checksum match.',
      'The engine refuses one scene message over 13,269 bytes.'
    ]
    const shape = TextShape.getMutable(board)
    shape.text = lines.join('\n')
    shape.textColor = verdict.startsWith('BUG')
      ? Color4.create(1, 0.4, 0.4, 1)
      : verdict.startsWith('FIXED')
        ? Color4.create(0.5, 1, 0.5, 1)
        : Color4.White()
  })
}

function judge(up: Status[], down: Status[], done: boolean, activity: string, serverPresent: boolean): string {
  if (!serverPresent) return 'WAITING: the authoritative server has not published its state yet'
  if (!done) return `WAITING: ${activity}`
  const failed = (statuses: Status[]) => SIZES.filter((_, i) => statuses[i] !== 'intact').map((size) => size.label)
  const upFailed = failed(up)
  const downFailed = failed(down)
  if (upFailed.length === 0 && downFailed.length === 0)
    return `FIXED: all ${SIZES.length} sizes (${SIZES[0].label} to ${SIZES[SIZES.length - 1].label}) arrived intact both ways`
  const list = (labels: string[]) => (labels.length ? labels.join(', ') : 'none')
  return `BUG REPRODUCED: not intact client -> server: ${list(upFailed)}; server -> client: ${list(downFailed)}`
}
