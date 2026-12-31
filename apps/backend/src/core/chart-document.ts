import type { ChatBlockChartPanel } from '@jarvis/contracts';

export interface ChartDocument {
  title: string;
  language: 'en' | 'da';
  panels: ChatBlockChartPanel[];
  xLabel: string;
  reason?: string;
  summary: string;
}

const escape = (text: string | number) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const coord = (value: number) => Math.round(value * 100) / 100;

/** Use the units and granularity of the plot. A null passed to Intl.NumberFormat would be read as zero. */
export function readingSummary(panels: ChatBlockChartPanel[], language: ChartDocument['language']): string {
  const missing = language === 'da' ? 'mangler' : 'missing';
  const number = new Intl.NumberFormat(language === 'da' ? 'da-DK' : 'en-GB', { maximumSignificantDigits: 15 });
  return panels.flatMap(panel => panel.series.map(series => {
    const values = series.points.flatMap(point => point.y === null ? [] : [point.y]);
    if (!values.length) return `${series.name} ${missing}`;
    const count = series.points.length - values.length;
    const low = Math.min(...values);
    const high = Math.max(...values);
    const range = low === high ? number.format(low) : `${number.format(low)} – ${number.format(high)}`;
    return `${series.name} ${range}` + (panel.unit ? ` ${panel.unit}` : '') + (count ? ` (${count} ${missing})` : '');
  })).join('. ') + '.';
}

type Series = ChatBlockChartPanel['series'][number];
type Slot = { label: number | string; x: number; values: Map<Series, number | null> };

function ratio(value: number, low: number, high: number): number {
  if (low === high) return .5;
  // Halve first when opposite finite extremes span more than Number.MAX_VALUE.
  return Number.isFinite(high - low) ? (value - low) / (high - low)
    : (value / 2 - low / 2) / (high / 2 - low / 2);
}

/** Temperature, rain, cursor and accessible table all describe the same instant. */
function sharedAxis(panels: ChatBlockChartPanel[]): Slot[] {
  const slots = new Map<string, Slot>();
  for (const series of panels.flatMap(panel => panel.series)) {
    // Match repeated labels by occurrence so a later midnight cannot overwrite an earlier gap.
    const counts = new Map<number | string, number>();
    for (const { x, y } of series.points) {
      const occurrence = counts.get(x) ?? 0;
      counts.set(x, occurrence + 1);
      const key = JSON.stringify([x, occurrence]);
      const slot = slots.get(key) ?? { label: x, x: 0, values: new Map() };
      slot.values.set(series, y);
      slots.set(key, slot);
    }
  }
  const axis = [...slots.values()];
  const numeric = axis.every(slot => typeof slot.label === 'number');
  if (numeric) axis.sort((a, b) => Number(a.label) - Number(b.label));
  axis.forEach((slot, i) => {
    const pos = numeric && panels[0]!.kind !== 'bar'
      ? ratio(Number(slot.label), Number(axis[0]!.label), Number(axis.at(-1)!.label))
      : ratio(i, 0, axis.length - 1);
    slot.x = coord(16 + 448 * pos);
  });
  return axis;
}

function plot(panel: ChatBlockChartPanel, axis: Slot[], display: (value: number) => string): string {
  const { kind, series, unit } = panel;
  const values = series.flatMap(item => item.points.flatMap(point => point.y === null ? [] : [point.y]));
  if (!values.length) return '';
  if (kind !== 'line') values.push(0);
  // Match Chat's percentage axis so a dry week has a baseline and 3% occupies 3/10 of the plot.
  const min = unit === '%' ? 0 : Math.min(...values);
  const high = Math.max(...values);
  const max = unit === '%' ? Math.min(100, Math.max(10, Math.ceil(high / 10) * 10)) : high;
  const y = (value: number) => coord(125 - 116 * ratio(value, min, max));
  const width = Math.min(20, 380 / axis.length) / series.length;
  const marks = series.map((item, i) => {
    let line = '', area = '', dots = '';
    axis.forEach(({ x, values }, index) => {
      const reading = values.get(item);
      if (reading == null) return;
      const at = y(reading);
      if (kind === 'bar') {
        const center = coord(x + (i + .5 - series.length / 2) * width);
        // Keep a zero-height bar visible on the baseline. A missing bar has no mark.
        line += `M${center} ${y(0)}V${reading === 0 ? at - 1 : at}`;
        return;
      }
      const start = axis[index - 1]?.values.get(item) == null;
      const end = axis[index + 1]?.values.get(item) == null;
      if (start && end) {
        dots += `M${x} ${at}h0`;
        return;
      }
      // A new SVG subpath after every gap keeps both the stroke and any fill disconnected.
      line += `${start ? 'M' : 'L'}${x} ${at}`;
      if (kind === 'area') area += (start ? `M${x} ${y(0)}` : '') + `L${x} ${at}` + (end ? `V${y(0)}Z` : '');
    });
    const style = kind === 'bar' ? `stroke-width="${coord(width * .86)}"`
      : `stroke-width="2" stroke-dasharray="${['none', '6 3', '2 3', '8 3 2 3', '10 4'][i]}"`;
    return `<g class="s${i}" fill="none" stroke="currentColor">` +
      (area ? `<path d="${area}" stroke="none" fill="currentColor" opacity=".14"/>` : '') +
      (line ? `<path class="${kind}" d="${line}" ${style}/>` : '') +
      (dots ? `<path class="dots" d="${dots}" stroke-linecap="round" stroke-width="5"/>` : '') + '</g>';
  }).join('');
  const heading = escape(panel.title) + (unit ? ` (${escape(unit)})` : '');
  const legend = series.map((item, i) => `<span class="s${i}">${escape(item.name)}</span>`).join(' ');
  return `<section><h2>${heading}</h2>${series.length > 1 ? `<div class="legend">${legend}</div>` : ''}
<div class="plot" aria-hidden="true"><div class="scale"><span>${display(max)}</span><span>${display(min)}</span></div>
<div class="graph"><svg viewBox="0 0 480 134"><path d="M0 9H480 M0 67H480 M0 125H480" stroke="currentColor" opacity=".16"/>
${marks}<line x1="${axis[0]!.x}" x2="${axis[0]!.x}" y1="0" y2="134" stroke="currentColor" stroke-dasharray="3 4"/></svg>
<div class="bounds"><span>${escape(axis[0]!.label)}</span>${axis.length > 1 ? `<span>${escape(axis.at(-1)!.label)}</span>` : ''}</div></div></div></section>`;
}

// No provider or model text is interpolated into script or styles. The controls read the static, accessible table.
export function chartDocument(chart: ChartDocument): string {
  const da = chart.language === 'da';
  const display = (value: number) => da ? String(value).replace('.', ',') : String(value);
  const axis = sharedAxis(chart.panels);
  const series = chart.panels.flatMap(panel => panel.series);
  // HTML permits omitted cell end tags. Keep a seven-day hourly document within the tool's serialized read budget.
  const rows = axis.map(slot => `<tr><th scope=row>${escape(slot.label)}</th>` + series.map(item => {
    const value = slot.values.get(item);
    return `<td>${value == null ? (da ? 'Mangler' : 'Missing') : display(value)}`;
  }).join('') + '</tr>').join('');
  const names = chart.panels.map(panel => panel.series.map(item =>
    `<th scope="col">${escape(item.name)}${panel.unit ? ` (${escape(panel.unit)})` : ''}</th>`).join('')).join('');
  const title = escape(chart.title);
  return `<!doctype html><html lang="${chart.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark;--accent:var(--jarvis-accent,currentColor)}
body{margin:0;color:var(--jarvis-text,CanvasText);font:14px/1.4 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{display:grid;gap:14px;padding:8px}main>*,.graph,.plot{min-width:0}h2,p{margin:0}h2{font-size:1rem}
.plot,.legend,.bounds,.scale{display:flex;gap:8px}.graph{flex:1}.bounds,.scale{justify-content:space-between}
.scale{flex:0 0 6ch;flex-direction:column;text-align:right;max-width:22%;padding-bottom:1.4em}.bounds,.scale,.legend,p{font-size:.85em}
.bounds,.scale,p{color:var(--jarvis-muted,GrayText)}.legend{flex-wrap:wrap}.legend span:before{content:"";display:inline-block;width:20px;margin:0 5px 3px 0;border-top:2px solid currentColor}
.s0,.s3{color:var(--accent)}.s1,.s4{color:var(--jarvis-accent-secondary,currentColor)}
.legend .s1:before,.legend .s3:before{border-top-style:dashed}.legend .s2:before,.legend .s4:before{border-top-style:dotted}
svg{display:block;width:100%;touch-action:pan-y}input{width:100%;height:36px;margin:0;accent-color:var(--accent)}
output{display:block}summary{cursor:pointer;padding:8px 0}.scroll{overflow:auto;max-height:45vh}
table{width:100%;border-collapse:collapse}th,td{text-align:right;white-space:nowrap;padding:4px}th:first-child{text-align:left}
thead{position:sticky;top:0;background:var(--jarvis-surface,Canvas)}tr[aria-current]{background:color-mix(in srgb,currentColor 10%,transparent)}
</style></head><body><main data-jarvis-document-root>
<p>${escape(chart.summary)}</p>
${chart.reason ? `<p>${escape(chart.reason)}</p>` : ''}${chart.panels.map(panel => plot(panel, axis, display)).join('')}
<div><input type="range" min="0" max="${axis.length - 1}" value="0" aria-label="${escape(chart.xLabel)}" data-axis="${axis.map(slot => slot.x).join(',')}"${axis.length < 2 ? ' hidden' : ''}>
<output></output>
<details><summary>${da ? 'Vis data' : 'View data'}</summary><div class="scroll" tabindex="0" role="region" aria-label="${title}">
<table aria-label="${title}"><thead><tr><th scope="col">${escape(chart.xLabel)}</th>${names}</tr></thead><tbody>${rows}</tbody></table>
</div></details></div></main>
<script>
const range=document.querySelector("input"),axis=range.dataset.axis.split(",").map(Number);
const rows=[...document.querySelectorAll("tbody tr")],names=[...document.querySelectorAll("thead th")];
function select(index){
  const row=rows[index];
  document.querySelector("[aria-current]")?.removeAttribute("aria-current");
  row.setAttribute("aria-current","true");
  for(const cursor of document.querySelectorAll("svg line")){
    cursor.setAttribute("x1",axis[index]);cursor.setAttribute("x2",axis[index]);
  }
  const text=[...row.cells].map((cell,i)=>(i?names[i].textContent+" ":"")+cell.textContent).join(" · ");
  document.querySelector("output").textContent=text;
  range.value=String(index);range.setAttribute("aria-valuetext",text);
}
function locate(event){
  const box=event.currentTarget.getBoundingClientRect(),at=(event.clientX-box.left)*480/box.width;
  select(axis.reduce((best,x,i)=>Math.abs(x-at)<Math.abs(axis[best]-at)?i:best,0));
}
range.oninput=()=>select(range.valueAsNumber);
for(const svg of document.querySelectorAll("svg")){
  svg.onpointerdown=locate;svg.onpointermove=event=>{if(event.buttons||event.pointerType==="mouse")locate(event)};
}
select(0);
</script></body></html>`;
}
