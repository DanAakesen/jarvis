// What counts as good in the Recovery panel. A figure is placed on a scale of named levels, worst first:
// a published table by age and sex where there is one, and the person's own usual range where there is none.
//
// Resting heart rate: the fitness table by age and sex in common use (it is published without a named study,
// so it is a rough guide and not a medical limit).
// VO₂ max: the classifications of The Cooper Institute by age and sex, as reprinted in Garmin's manuals:
// Superior, Excellent, Good and Fair start at the 95th, 80th, 60th and 40th percentile.
// Heart rate variability has no such table: it differs too much between people, so it is only ever compared
// with the person's own figures.

/** @typedef {"positive" | "caution" | "critical"} Tone */
/** @typedef {{ names: string[]; tones: Tone[]; cuts: number[]; lower: boolean; whole: boolean; own: boolean }} Scale
 *  `cuts[i]` is where level `i + 1` starts, worst level first: at or below it when `lower` is better, at or above it otherwise. */
/** @typedef {{ sex: "male" | "female"; born: number }} Group */

// The highest rate of each level, best level first (Athlete, Excellent, Good, Above average, Average, Below average); above the last is Poor.
// One row per age group: to 25, 35, 45, 55, 65 and older.
const restingAges = [25, 35, 45, 55, 65];
const resting = {
  male: [[55, 61, 65, 69, 73, 81], [54, 61, 65, 70, 74, 81], [56, 62, 66, 70, 75, 82], [57, 63, 67, 71, 76, 83], [56, 61, 67, 71, 75, 81], [55, 61, 65, 69, 73, 79]],
  female: [[60, 65, 69, 73, 78, 84], [59, 64, 68, 72, 76, 82], [59, 64, 69, 73, 78, 84], [60, 65, 69, 73, 77, 83], [59, 64, 68, 73, 77, 83], [59, 64, 68, 72, 76, 83]],
};
// The lowest VO₂ max of each level, worst level first (Fair, Good, Excellent, Superior); below the first is Poor.
// One row per age group: to 29, 39, 49, 59, 69 and older.
const fitnessAges = [29, 39, 49, 59, 69];
const fitness = {
  male: [[41.7, 45.4, 51.1, 55.4], [40.5, 44, 48.3, 54], [38.5, 42.4, 46.4, 52.5], [35.6, 39.2, 43.4, 48.9], [32.3, 35.5, 39.5, 45.7], [29.4, 32.3, 36.7, 42.1]],
  female: [[36.1, 39.5, 43.9, 49.6], [34.4, 37.8, 42.4, 47.4], [33, 36.3, 39.7, 45.3], [30.1, 33, 36.7, 41.1], [27.5, 30, 33, 37.8], [25.9, 28.1, 30.9, 36.7]],
};
const column = (ages, age) => { const at = ages.findIndex(limit => age <= limit); return at < 0 ? ages.length : at; };

/** Resting heart rate by fitness level. @param {Group} group @param {number} year @returns {Scale} */
export function restingScale(group, year) {
  const best = resting[group.sex][column(restingAges, year - group.born)];
  return { names: ["Poor", "Below average", "Average", "Above average", "Good", "Excellent", "Athlete"], tones: ["critical", "critical", "caution", "positive", "positive", "positive", "positive"],
    cuts: best.slice().reverse(), lower: true, whole: true, own: false };
}
/** VO₂ max by fitness level. @param {Group} group @param {number} year @returns {Scale} */
export function fitnessScale(group, year) {
  return { names: ["Poor", "Fair", "Good", "Excellent", "Superior"], tones: ["critical", "caution", "positive", "positive", "positive"],
    cuts: fitness[group.sex][column(fitnessAges, year - group.born)], lower: false, whole: false, own: false };
}

const share = (sorted, part) => { const at = (sorted.length - 1) * part, low = Math.floor(at); return sorted[low] + (sorted[Math.min(sorted.length - 1, low + 1)] - sorted[low]) * (at - low); };
/** The person's own scale from their history: the middle three fifths of the figures is the usual range. Null with too
 *  little history to say what is usual. @param {(number | null)[]} history @param {boolean} lower @returns {Scale | null} */
export function ownScale(history, lower) {
  const sorted = history.filter(value => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length < 14) return null;
  const cuts = lower ? [share(sorted, .95), share(sorted, .8), share(sorted, .2)] : [share(sorted, .05), share(sorted, .2), share(sorted, .8)];
  return { names: lower ? ["High for you", "Above your usual", "Usual for you", "Below your usual"] : ["Low for you", "Below your usual", "Usual for you", "Above your usual"],
    tones: ["critical", "caution", "positive", "positive"], cuts, lower, whole: false, own: true };
}

// A table in whole numbers changes level halfway between two of them.
const edges = scale => scale.cuts.map(cut => scale.whole ? cut + (scale.lower ? .5 : -.5) : cut);
/** Where a figure sits: its level, and its place from 0 (worst end) to 1 (best end) on a bar of levels of equal width.
 *  @param {Scale} scale @param {number} value */
export function place(scale, value) {
  const at = edges(scale), passed = edge => scale.lower ? value < edge : value >= edge;
  let index = 0;
  while (index < at.length && passed(at[index])) index++;
  const gap = i => Math.abs(at[Math.min(at.length - 1, i + 1)] - at[Math.max(0, Math.min(at.length - 2, i))]) || 1;
  // The two end levels have no far edge, so each is drawn as wide as its neighbour.
  const width = index === 0 ? gap(0) : index === at.length ? gap(at.length - 2) : Math.abs(at[index] - at[index - 1]) || 1;
  const into = index === 0 ? 1 - Math.abs(at[0] - value) / width : Math.abs(value - at[index - 1]) / width;
  return { index, name: scale.names[index], tone: scale.tones[index], share: (index + Math.min(1, Math.max(0, into))) / (at.length + 1) };
}
/** What to aim for: the start of the next level, or of the level the figure is in when that is the best one.
 *  @param {Scale} scale @param {number} index */
export function aim(scale, index) {
  const top = index >= scale.cuts.length, next = top ? index : index + 1;
  return { top, name: scale.names[next], value: scale.cuts[next - 1] };
}

/** The mean of the readings in the `days` up to each day; null where fewer than `least` of them have a reading.
 *  One reading says little about these figures, so the level is read from a week. @param {(number | null)[]} values */
export function rolling(values, days = 7, least = 3) {
  return values.map((_, i) => {
    let total = 0, count = 0;
    for (let k = Math.max(0, i - days + 1); k <= i; k++) { const value = values[k]; if (typeof value === "number") { total += value; count++; } }
    return count >= least ? total / count : null;
  });
}
/** Whether a change is for the better. A change under 1.5% is no change. @param {number} now @param {number} before @param {boolean} lower */
export function verdict(now, before, lower) {
  const change = now - before;
  if (!before || Math.abs(change) < Math.abs(before) * .015) return { change, way: "steady" };
  return { change, way: change < 0 === lower ? "good" : "bad" };
}

const storage = "jarvis.windows.health.compare.v1", signal = "jarvis-health-compare";
/** @returns {Group | null} */
export function validGroup(value, year = new Date().getFullYear()) {
  if (!value || typeof value !== "object" || (value.sex !== "male" && value.sex !== "female")) return null;
  return Number.isInteger(value.born) && value.born >= year - 110 && value.born <= year - 10 ? { sex: value.sex, born: value.born } : null;
}
let kept = { text: "", group: /** @type {Group | null} */ (null) };
/** The age and sex the standard levels are read for. It is kept on this PC only. */
export function readGroup() {
  let text = "";
  try { text = localStorage.getItem(storage) ?? ""; } catch { /* Without storage there is no group. */ }
  if (text !== kept.text) { let group = null; try { group = validGroup(JSON.parse(text)); } catch { /* Not ours. */ } kept = { text, group }; }
  return kept.group;
}
/** @param {Group | null} group */
export function writeGroup(group) {
  try {
    if (group) localStorage.setItem(storage, JSON.stringify(group)); else localStorage.removeItem(storage);
    window.dispatchEvent(new Event(signal));
    return true;
  } catch { return false; }
}
export function watchGroup(change) { window.addEventListener(signal, change); return () => window.removeEventListener(signal, change); }
