/**
 * How far an edit to a running item's length moves its projected end, in
 * seconds: the item ends at max(elapsed, length), so a cut below what has
 * already run moves it only to now. Service pacing applies it to the drift
 * (renderer/main/service-pacing.ts); the [pco] length-change line logs it.
 */
export function projectedEndShiftSec(elapsedSec: number, fromLengthSec: number, toLengthSec: number): number {
  return Math.max(elapsedSec, toLengthSec) - Math.max(elapsedSec, fromLengthSec);
}
