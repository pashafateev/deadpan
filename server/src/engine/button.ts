/**
 * The one poker rule this project owns (decisions.md, #43): a simple moving
 * button. The button goes to the first seat dealt into the next hand that is
 * clockwise of the seat holding it now, so it never rests on an empty chair
 * or an away player. Before the first hand it starts on the lowest seat.
 *
 * `dealtIn` lists the seats that will get cards: seated, with chips, not away.
 * Returns null when nobody is dealt in.
 */
export function nextButtonSeat(current: number | null, dealtIn: readonly number[]): number | null {
  if (dealtIn.length === 0) return null;
  const lowest = Math.min(...dealtIn);
  if (current === null) return lowest;
  const after = dealtIn.filter((seat) => seat > current);
  return after.length > 0 ? Math.min(...after) : lowest;
}
