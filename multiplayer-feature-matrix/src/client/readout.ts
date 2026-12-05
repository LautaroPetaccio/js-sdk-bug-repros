import {
  engine,
  Entity,
  InputAction,
  Material,
  MeshCollider,
  MeshRenderer,
  pointerEventsSystem,
  TextAlignMode,
  TextShape,
  Transform
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { Row, Status } from '../board'
import { RowDef, rowKey, ROWS } from '../catalog'
import { CHURN_BUTTON, PAD } from '../protocol'

// The in-world board: one TextShape per row, coloured by its verdict. The core rows are on the
// north wall, client column on the left and server column on the right; the engine canaries are
// on the east wall. Text is only rewritten when it changes.

export type ShownRow = { def: RowDef; status: Status | 'WAITING'; detail: string }

const COLORS: Record<ShownRow['status'], Color4> = {
  PASS: Color4.create(0.3, 0.95, 0.45, 1),
  FAIL: Color4.create(1, 0.3, 0.3, 1),
  PENDING: Color4.create(1, 0.8, 0.25, 1),
  'N/A': Color4.create(0.6, 0.6, 0.65, 1),
  WAITING: Color4.create(0.45, 0.45, 0.5, 1)
}
const FONT_SIZE = 1
const ROW_PITCH = 0.2
const COLUMN_WIDTH = 7.4
const MAX_LINE = 104

type Panel = { origin: Vector3; rotation: Quaternion }
const NORTH: Panel = { origin: Vector3.create(8, 5.4, 15.4), rotation: Quaternion.Identity() }
const EAST: Panel = { origin: Vector3.create(15.4, 6.2, 8), rotation: Quaternion.fromEulerDegrees(0, 90, 0) }

function place(panel: Panel, right: number, down: number): Vector3 {
  return Vector3.add(panel.origin, Vector3.rotate(Vector3.create(right, -down, 0), panel.rotation))
}

function text(panel: Panel, right: number, down: number, fontSize: number, value = ''): Entity {
  const entity = engine.addEntity()
  Transform.create(entity, { position: place(panel, right, down), rotation: panel.rotation })
  TextShape.create(entity, {
    text: value,
    fontSize,
    textColor: Color4.White(),
    textAlign: TextAlignMode.TAM_MIDDLE_LEFT,
    width: COLUMN_WIDTH,
    height: ROW_PITCH,
    textWrapping: false
  })
  return entity
}

function box(position: Vector3, scale: Vector3, color: Color4): Entity {
  const entity = engine.addEntity()
  Transform.create(entity, { position, scale })
  MeshRenderer.setBox(entity)
  Material.setPbrMaterial(entity, { albedoColor: color })
  return entity
}

function label(position: Vector3, value: string) {
  const entity = engine.addEntity()
  Transform.create(entity, { position })
  TextShape.create(entity, { text: value, fontSize: 1.4, textColor: Color4.White() })
}

export type Readout = {
  setHeader(lines: string[]): void
  show(rows: ShownRow[]): void
  onChurnClick(callback: () => void): void
}

export function buildReadout(): Readout {
  const dark = Color4.create(0.05, 0.05, 0.07, 1)
  box(Vector3.create(8, -0.05, 8), Vector3.create(16, 0.1, 16), Color4.create(0.1, 0.1, 0.12, 1))
  box(Vector3.create(8, 3.3, 15.6), Vector3.create(15.8, 6.6, 0.1), dark)
  box(Vector3.create(15.6, 3.3, 8), Vector3.create(0.1, 6.6, 15.8), dark)

  // The pad the server's trigger area covers, and the button that starts the memory churn.
  box(Vector3.create(PAD.x, 0.03, PAD.z), Vector3.create(PAD.size, 0.06, PAD.size), Color4.create(0.2, 0.45, 1, 1))
  label(Vector3.create(PAD.x, 2.6, PAD.z), 'step on the pad,\nthen step off')
  const button = box(
    Vector3.create(CHURN_BUTTON.x, CHURN_BUTTON.y, CHURN_BUTTON.z),
    Vector3.create(0.8, 0.8, 0.8),
    Color4.create(0.9, 0.15, 0.15, 1)
  )
  MeshCollider.setBox(button)
  label(
    Vector3.create(CHURN_BUTTON.x, CHURN_BUTTON.y + 1.3, CHURN_BUTTON.z),
    'click: 100 MiB memory churn\non the server (load test)'
  )

  const header = text(NORTH, 0, -0.75, 1.1)
  TextShape.getMutable(header).width = COLUMN_WIDTH * 2 + 0.2
  TextShape.getMutable(header).height = 1.2

  const coreClient = ROWS.filter((row) => row.section === 'core' && row.side === 'client')
  const coreServer = ROWS.filter((row) => row.section === 'core' && row.side === 'server')
  const canaries = ROWS.filter((row) => row.section === 'canary')
  const half = Math.ceil(canaries.length / 2)

  const slots = new Map<string, { entity: Entity; shown: string; status: string }>()
  const column = (panel: Panel, columnIndex: number, title: string, rows: RowDef[]) => {
    const center = (columnIndex === 0 ? -1 : 1) * (COLUMN_WIDTH / 2 + 0.1)
    const heading = text(panel, center, 0, 1.2, title)
    TextShape.getMutable(heading).textColor = Color4.White()
    rows.forEach((def, index) => {
      slots.set(rowKey(def.side, def.id), {
        entity: text(panel, center, (index + 1.4) * ROW_PITCH, FONT_SIZE),
        shown: '',
        status: ''
      })
    })
  }
  column(NORTH, 0, 'CLIENT (this explorer)', coreClient)
  column(NORTH, 1, 'SERVER (as the authoritative server reports it)', coreServer)
  column(EAST, 0, 'ENGINE CANARIES  (S = server row, C = client row)', canaries.slice(0, half))
  column(EAST, 1, 'ENGINE CANARIES, continued', canaries.slice(half))

  let headerShown = ''
  return {
    setHeader(lines) {
      const value = lines.join('\n')
      if (value === headerShown) return
      headerShown = value
      TextShape.getMutable(header).text = value
    },
    show(rows) {
      for (const row of rows) {
        const slot = slots.get(rowKey(row.def.side, row.def.id))
        if (!slot) continue
        const side = row.def.section === 'canary' ? (row.def.side === 'server' ? 'S ' : 'C ') : ''
        const status = row.status === 'WAITING' ? '...' : row.status
        let line = `${status.padEnd(7)} ${side}${row.def.title}: ${row.detail}`
        if (line.length > MAX_LINE) line = `${line.slice(0, MAX_LINE - 3)}...`
        if (line === slot.shown && row.status === slot.status) continue
        slot.shown = line
        slot.status = row.status
        const shape = TextShape.getMutable(slot.entity)
        shape.text = line
        shape.textColor = COLORS[row.status]
      }
    },
    onChurnClick(callback) {
      pointerEventsSystem.onPointerDown(
        { entity: button, opts: { button: InputAction.IA_POINTER, hoverText: 'run the memory churn on the server' } },
        callback
      )
    }
  }
}

export function shownFromBoard(row: Row): ShownRow {
  return { def: row, status: row.status, detail: row.detail }
}
