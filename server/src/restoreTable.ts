import type { DatabaseSync } from 'node:sqlite';
import { endExpiredNight, systemNightClock } from './nights';
import { TableRoom, type RoomOptions } from './room';
import { NIGHT_IDLE_MS } from './tableSettings';
import { parseTableState, readTableState, setAsideTableState } from './tableState';

/**
 * The room the server starts with (#9): the table saved in `db`, continued
 * where it stopped, or an empty one when nothing is saved.
 *
 * First the startup check for nights (#10): if the open night's idle window
 * ran out while the server was stopped, the night ends here, its saved table
 * with it, and the table starts empty. Otherwise the same night continues,
 * under the settings it opened with; `options.settings` are for the next one.
 *
 * A restored table keeps its revision, so the first snapshot each returning
 * player gets replaces what they had. Whoever is to act gets a fresh turn
 * clock: time the server was down is not theirs to pay for.
 *
 * A saved table that cannot be restored (not JSON, an unknown version, blinds
 * or seat count that differ from `settings`, a player missing from `players`,
 * a hand the rules library refuses, chips that do not add up, a table saved
 * for another night or before nights existed) must not stop the server from starting,
 * and must not be dealt on as if it were sound. It is moved to
 * `table_state_rejected` with the reason, the error is logged, and the server
 * starts an empty table. Players keep their names and ids, and the night stays
 * open: each player who sits back down gets the stack they had after the last
 * finished hand, from `night_results`.
 */
export function openTable(options: RoomOptions & { db: DatabaseSync }): TableRoom {
  const ended = endExpiredNight(options.db, (options.nightClock ?? systemNightClock).now(), options.nightIdleMs ?? NIGHT_IDLE_MS);
  if (ended) {
    console.log(ended.handsPlayed > 0
      ? `Night ${ended.id} ended while the server was stopped, after ${ended.handsPlayed} hands. The table starts empty.`
      : `Night ${ended.id} ended while the server was stopped with no hand played, so it is not recorded.`);
  }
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
