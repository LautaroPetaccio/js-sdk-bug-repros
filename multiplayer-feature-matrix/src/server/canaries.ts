import { Board } from '../board'
import { Players } from './players'

/** The engine canaries. Filled in after the core rows. */
export function startCanaries(board: Board, _players: Players, _heard: (from: string | undefined) => string) {
  for (const row of board.rows) {
    if (row.section === 'canary') board.na(row.id, 'not implemented yet')
  }
}
