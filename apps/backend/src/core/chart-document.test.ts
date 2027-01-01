import { describe, expect, it } from 'vitest';
import { chartDocument } from './chart-document.js';

function forecast(rain: number) {
  const points = (y: number) => [{ x: '10:00', y }, { x: '11:00', y: null }, { x: '12:00', y: 0 }];
  return chartDocument({
    title: 'Vejret i Aarhus', summary: 'Aarhus, fre. 1.', reason: 'Der mangler målinger.',
    language: 'da', xLabel: 'Time', panels: [
      { kind: 'line', title: 'Temperatur', unit: '°C', series: [{ name: 'Temperatur', points: points(-12.5) }] },
      { kind: 'bar', title: 'Chance for regn', unit: '%', series: [{ name: 'Regn', points: points(rain) }] },
    ],
  });
}

describe('saved forecast document', () => {
  it('names the place before the plots even when the host hides the HTML window title', () => {
    const body = forecast(3).split('<body>')[1]!;
    expect(body).toMatch(/Aarhus, fre\. 1\.[\s\S]*Der mangler målinger\.[\s\S]*<section>/u);
  });

  it.each([[0, 10], [3, 10], [10, 10], [11, 20], [74, 80], [100, 100]])(
    'draws a %i%% peak against 0–%i%% and leaves the missing bar empty', (rain, ceiling) => {
      const html = forecast(rain);
      const panel = html.split('<section>')[2]!;
      expect(panel).toContain(`<span>${ceiling}</span><span>0</span>`);
      const bars = panel.match(/class="bar" d="([^"]+)"/u)![1]!.split('M').slice(1);
      expect(bars).toHaveLength(2);
      expect(bars[0]).toMatch(/^16 125V/u);
      expect(bars[1]).toBe('464 125V124');
      if (rain) expect(Number(bars[0]!.split('V')[1])).toBeCloseTo(125 - 116 * rain / ceiling);
      expect(html).toContain('11:00</th><td>Mangler<td>Mangler</tr>');
    },
  );
});
