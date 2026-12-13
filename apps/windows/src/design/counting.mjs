// @ts-check
/** Figures that count up to their value. The text of a figure is kept as it was written (grouping marks, decimals,
    leading zeros, the words between the numbers); only the numbers in it move. */

const token = /\d+(?:[.,  ]\d+)*/g;

/** @typedef {{ value: number; decimals: number; point: string; group: string; width: number }} Figure */

/** Reads one number as it is written. A mark followed by exactly three digits groups thousands; any other last mark is the decimal point.
    @param {string} text @returns {Figure} */
function read(text) {
  const parts = text.split(/[.,  ]/), marks = text.match(/[.,  ]/g) ?? [];
  const last = parts[parts.length - 1] ?? "", mark = marks[marks.length - 1] ?? "", first = parts[0] ?? "";
  const decimal = marks.length > 0 && !/\s/.test(mark) && (last.length !== 3 || (marks.length === 1 && first === "0"));
  const decimals = decimal ? last.length : 0, whole = decimal ? parts.slice(0, -1) : parts;
  return {
    value: Number(whole.join("") + (decimal ? "." + last : "")), decimals, point: decimal ? mark : "",
    group: whole.length > 1 ? marks[0] ?? "" : "", width: whole.length === 1 && /^0\d/.test(first) ? first.length : 0,
  };
}

/** @param {Figure} figure @param {number} value */
function write(figure, value) {
  const [whole, part] = value.toFixed(figure.decimals).split(".");
  const padded = whole.padStart(figure.width, "0");
  return (figure.group ? padded.replace(/\B(?=(\d{3})+$)/g, figure.group) : padded) + (part ? figure.point + part : "");
}

/** The numbers in a figure's text, in order. @param {string} text */
export const figures = text => (text.match(token) ?? []).map(part => read(part).value);

/** The text of a figure part of the way to its value: `at` runs from 0 to 1 and slows towards the end. Each number starts
    from the one in the same place in `from`, or from zero. At 1 the text is returned exactly as it was written.
    @param {string} text @param {number} at @param {readonly number[] | null} [from] */
export function frame(text, at, from) {
  if (!(at < 1)) return text;
  const eased = 1 - (1 - Math.max(0, at)) ** 4, starts = from && from.length === figures(text).length ? from : null;
  let index = 0;
  return text.replace(token, part => {
    const figure = read(part), start = starts?.[index] ?? 0;
    index += 1;
    return write(figure, start + (figure.value - start) * eased);
  });
}
