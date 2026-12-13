// Where a figure stands against what it is measured against, as one of the three status colours: green for good,
// amber for close, red for behind. The colours go on status marks only (a bar against a target, a change, a status
// mark beside a figure), never on a chart, whose colours name its series.

/** @typedef {"positive"|"caution"|"critical"} Tone */

const real = value => typeof value === "number" && Number.isFinite(value);

/** A figure against its target. `pace` is the share of the target that is due by now, for a day or a week that is still
 *  running. `lower` makes the target a limit to stay under. `near` is how close still counts as close.
 *  @param {number|null|undefined} value @param {number|null|undefined} target
 *  @param {{pace?:number,lower?:boolean,near?:number}} [how] @returns {Tone|null} null when either side is unknown. */
export function standing(value, target, { pace = 1, lower = false, near = .8 } = {}) {
  if (!real(value) || !real(target) || !(target > 0)) return null;
  const due = target * Math.max(0, Math.min(1, pace));
  const share = lower ? (value > 0 ? due / value : Infinity) : due > 0 ? value / due : Infinity;
  return share >= 1 ? "positive" : share >= near ? "caution" : "critical";
}

/** Sessions counted in a week that is still running: on pace is good, behind but still reachable is close, out of reach
 *  is behind. @param {number|null|undefined} count @param {number|null|undefined} target @param {number} day 0 for Monday
 *  @returns {Tone|null} */
export function weekStanding(count, target, day) {
  if (!real(count) || !real(target) || !(target > 0)) return null;
  if (count >= Math.floor(target * (day + 1) / 7)) return "positive";
  return target - count <= 7 - day ? "caution" : "critical";
}

/** How many of the days, nights or weeks that were judged reached their target: seven in ten or more is good, fewer than four in ten is behind.
 *  @param {number} count @param {number} total @returns {Tone|null} */
export function shareStanding(count, total) {
  if (!real(count) || !(total > 0)) return null;
  return count / total >= .7 ? "positive" : count / total >= .4 ? "caution" : "critical";
}

/** The share of the waking day that has passed, so a day in progress is judged against what is due by now.
 *  @param {Date} [now] @param {number} [from] hour the day starts @param {number} [to] hour it ends */
export function dayPace(now = new Date(), from = 7, to = 22) {
  return Math.max(0, Math.min(1, (now.getHours() + now.getMinutes() / 60 - from) / (to - from)));
}

/** Whether a change is for the better. A change smaller than `least` is neither.
 *  @param {number|null|undefined} share the change as a share, signed @param {"up"|"down"} better
 *  @returns {"good"|"bad"|null} */
export function changeWay(share, better, least = .015) {
  if (!real(share) || Math.abs(share) < least) return null;
  return (share > 0) === (better === "up") ? "good" : "bad";
}

/** The word a status mark is read out with, since colour alone says nothing to a screen reader. @param {Tone|null} tone */
export const standingWord = (tone, lower = false) => tone === "positive" ? (lower ? "within the limit" : "on target") : tone === "caution" ? (lower ? "just over the limit" : "close to target") : tone === "critical" ? (lower ? "over the limit" : "behind target") : "";
