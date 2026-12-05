import { Board } from '../board'
import type { ClientFacts } from './core'
import type { Readout } from './readout'

/** The client half of the engine canaries. Filled in after the core rows. */
export function startClientCanaries(board: Board, _facts: ClientFacts, _readout: Readout) {
  for (const row of board.rows) {
    if (row.section === 'canary') board.na(row.id, 'not implemented yet')
  }
}
