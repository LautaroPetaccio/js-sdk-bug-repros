import { ROWS, RowDef, Side, rowsFor } from './catalog'
import { errorText, onTick, sceneSeconds } from './clock'

export const PREFIX = '[mp-matrix]'

export type Status = 'PASS' | 'FAIL' | 'PENDING' | 'N/A'
export type Row = RowDef & {
  status: Status
  detail: string
  /** Scene time at which a PENDING row turns into a FAIL. */
  deadline?: number
  timeoutReason?: string
  revision: number
}

export const MAX_DETAIL = 180

function clip(detail: string): string {
  return detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL - 3)}...` : detail
}

export function formatRow(row: Pick<Row, 'status' | 'section' | 'id' | 'guard' | 'detail'>, origin: string): string {
  const guard = row.guard ? ` [${row.guard}]` : ''
  return `${PREFIX} ${origin} ${row.status.padEnd(7)} ${row.section}/${row.id}${guard} - ${row.detail}`
}

/**
 * The rows one side owns. Every verdict goes through `set`, which logs a row once each time its
 * status changes; `expire` turns overdue PENDING rows into FAILs with the reason they were given.
 */
export class Board {
  readonly rows: Row[]
  private readonly byId = new Map<string, Row>()
  private readonly listeners: Array<(row: Row) => void> = []

  constructor(readonly side: Side) {
    this.rows = rowsFor(side).map((def) => ({ ...def, status: 'PENDING' as Status, detail: 'not started', revision: 0 }))
    for (const row of this.rows) this.byId.set(row.id, row)
    onTick(() => this.expire())
  }

  get(id: string): Row {
    const row = this.byId.get(id)
    if (!row) throw new Error(`no ${this.side} row named ${id}`)
    return row
  }

  onChange(listener: (row: Row) => void) {
    this.listeners.push(listener)
  }

  private set(id: string, status: Status, detail: string, deadline?: number, timeoutReason?: string) {
    const row = this.get(id)
    const text = clip(detail)
    const statusChanged = row.status !== status || row.revision === 0
    if (!statusChanged && row.detail === text && row.deadline === deadline) return
    row.status = status
    row.detail = text
    row.deadline = deadline
    row.timeoutReason = timeoutReason
    row.revision++
    if (statusChanged && status !== 'PENDING') console.log(formatRow(row, this.side))
    for (const listener of this.listeners) listener(row)
  }

  /** PENDING, optionally with a timeout in seconds from now and the reason shown when it runs out. */
  pending(id: string, detail: string, timeoutSeconds?: number, timeoutReason?: string) {
    const deadline = timeoutSeconds === undefined ? undefined : sceneSeconds() + timeoutSeconds
    this.set(id, 'PENDING', detail, deadline, timeoutReason)
  }

  /** New text for a row that is still PENDING, keeping its deadline. The last text is the timeout's reason. */
  note(id: string, detail: string) {
    const row = this.get(id)
    if (row.status === 'PENDING') this.set(id, 'PENDING', detail, row.deadline, row.timeoutReason)
  }

  pass(id: string, detail: string) {
    this.set(id, 'PASS', detail)
  }

  fail(id: string, detail: string) {
    this.set(id, 'FAIL', detail)
  }

  na(id: string, detail: string) {
    this.set(id, 'N/A', detail)
  }

  verdict(id: string, ok: boolean, detail: string) {
    this.set(id, ok ? 'PASS' : 'FAIL', detail)
  }

  isPending(id: string): boolean {
    return this.get(id).status === 'PENDING'
  }

  private expire() {
    const now = sceneSeconds()
    for (const row of this.rows) {
      if (row.status !== 'PENDING' || row.deadline === undefined || now < row.deadline) continue
      this.fail(row.id, `timed out: ${row.timeoutReason ?? row.detail}`)
    }
  }

  /**
   * Runs one check. A throw or a rejection fails the rows it names that are still PENDING, with
   * the error text, and never reaches the engine: one broken check cannot stop the others.
   */
  run(ids: string | string[], check: () => Promise<void> | void) {
    const owned = typeof ids === 'string' ? [ids] : ids
    const failPending = (error: unknown) => {
      for (const id of owned) if (this.isPending(id)) this.fail(id, `threw ${errorText(error)}`)
    }
    try {
      const result = check()
      if (result) result.catch(failPending)
    } catch (error) {
      failPending(error)
    }
  }

  counts(): Record<Status, number> {
    const counts: Record<Status, number> = { PASS: 0, FAIL: 0, PENDING: 0, 'N/A': 0 }
    for (const row of this.rows) counts[row.status]++
    return counts
  }

  /** The whole board on the console, one prefixed line per row. */
  dump(reason: string) {
    const counts = this.counts()
    console.log(
      `${PREFIX} ${this.side} board (${reason}): ${counts.PASS} PASS, ${counts.FAIL} FAIL, ` +
        `${counts.PENDING} PENDING, ${counts['N/A']} N/A`
    )
    for (const row of this.rows) console.log(formatRow(row, `${this.side} board`))
  }
}

export const allRowCount = ROWS.length
