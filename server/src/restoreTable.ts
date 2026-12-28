import type { DatabaseSync } from 'node:sqlite';
import { TableRoom, type RoomOptions } from './room';
import { parseTableState, readTableState, setAsideTableState } from './tableState';

/**
 * The room the server starts with (#9): the table saved in `db`, continued
 * where it stopped, or an empty one when nothing is saved.
 *
 * A restored table keeps its revision, so the first snapshot each returning
 * player gets replaces what they had. Whoever is to act gets a fresh turn
 * clock: time the server was down is not theirs to pay for.
 *
 * A saved table that cannot be restored (not JSON, an unknown version, blinds
 * or seat count that differ from `settings`, a player missing from `players`,
 * a hand the rules library refuses, chips that do not add up) must not stop the server from starting,
 * and must not be dealt on as if it were sound. It is moved to
 * `table_state_rejected` with the reason, the error is logged, and the server
 * starts an empty table. Players keep their names and ids; stacks start again.
 */
export function openTable(options: RoomOptions & { db: DatabaseSync }): TableRoom {
  const text = readTableState(options.db);
  if (text === null) return new TableRoom(options);
  let room: TableRoom;
  try {
    room = new TableRoom({ ...options, restore: parseTableState(text) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Could not restore the saved table, so the table starts empty. The saved table is kept in table_state_rejected. ${reason}`);
    setAsideTableState(options.db, reason);
    return new TableRoom(options);
  }
  room.rearmTurnClock();
  return room;
}
