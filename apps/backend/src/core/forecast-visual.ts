import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  isChatBlock,
  isWorkspaceCommand,
  type ChatBlock,
  type ChatBlockInput,
  type GeneratedView,
  type WorkspaceCommandTarget,
} from '@jarvis/contracts';
import { detectLanguage } from '../proactive/language.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

export interface ForecastDay {
  readonly date: string;
  readonly highC: number | null;
  readonly lowC: number | null;
  readonly rainChancePercent: number | null;
}

/** Daily values a weather read returned in this turn. `shown` once a chart or report of them reached Dan. */
export interface ForecastSeries {
  readonly place: string;
  readonly issuedAt: string;
  readonly days: readonly ForecastDay[];
  shown: boolean;
}

export interface ForecastMatch {
  readonly series: ForecastSeries;
  readonly days: readonly ForecastDay[];
}

export type ForecastLanguage = 'en' | 'da';

const words = {
  en: { locale: 'en-GB', weather: 'Weather in', day: 'Day', temperature: 'Temperature', high: 'High', low: 'Low', rain: 'Chance of rain' },
  da: { locale: 'da-DK', weather: 'Vejret i', day: 'Dag', temperature: 'Temperatur', high: 'Højeste', low: 'Laveste', rain: 'Chance for regn' },
} as const;

export const forecastAlreadyShownNote = 'This forecast is already shown to Dan. Nothing was added.';
export const forecastChartedNote = 'Jarvis drew these forecast values as charts (high and low °C, chance of rain %) ' +
  'instead of text rows. It already shows the result. Use a table only if Dan asked for one.';

function dayLabel(date: string, language: ForecastLanguage): string {
  const day = new Date(`${date}T00:00:00Z`);
  const weekday = new Intl.DateTimeFormat(words[language].locale, { weekday: 'short', timeZone: 'UTC' }).format(day);
  return `${weekday} ${day.getUTCDate()}`;
}

function summaryText(place: string, days: readonly ForecastDay[], language: ForecastLanguage): string {
  const value = (number: number | null) => number === null ? '–' : new Intl.NumberFormat(words[language].locale).format(number);
  return `${place}: ${days.map(day =>
    `${dayLabel(day.date, language)} ${value(day.highC)}/${value(day.lowC)} °C, ${value(day.rainChancePercent)} %`).join('; ')}`
    .slice(0, 1_000);
}

type Line = { name: string; points: { x: string; y: number | null }[] };

function measures(days: readonly ForecastDay[], language: ForecastLanguage) {
  const points = (read: (day: ForecastDay) => number | null) => days.map(day => ({ x: dayLabel(day.date, language), y: read(day) }));
  const present = (series: Line) => series.points.some(point => point.y !== null);
  const text = words[language];
  return {
    temperature: [{ name: text.high, points: points(day => day.highC) }, { name: text.low, points: points(day => day.lowC) }]
      .filter(present) as Line[],
    rain: [{ name: text.rain, points: points(day => day.rainChancePercent) }].filter(present) as Line[],
  };
}

/** The chart block for forecast days: temperature in °C and chance of rain in % as separate panels, gaps kept as null. */
export function forecastChartInput(
  place: string, days: readonly ForecastDay[], language: ForecastLanguage,
  source: ChatBlockInput['source'], title = `${words[language].weather} ${place}`,
): Extract<ChatBlockInput, { type: 'chart' }> | undefined {
  const { temperature, rain } = measures(days, language);
  const panels = [
    ...(temperature.length ? [{ title: words[language].temperature, unit: '°C', kind: 'line' as const, series: temperature }] : []),
    ...(rain.length ? [{ title: words[language].rain, unit: '%', kind: 'bar' as const, series: rain }] : []),
  ];
  if (!panels.length) return undefined;
  return {
    version: 1, type: 'chart', title: title.slice(0, 200), source, summary: summaryText(place, days, language),
    data: { xLabel: words[language].day, panels },
  };
}

/** Three or more forecast cards for one place are a series, so they are shown as one chart. */
export function collapseForecastBlocks(blocks: readonly ChatBlock[]): ChatBlock[] {
  const places = new Map<string, Extract<ChatBlock, { type: 'forecast' }>[]>();
  for (const block of blocks) {
    if (block.type !== 'forecast') continue;
    const key = block.data.place.trim().toLowerCase();
    places.set(key, [...places.get(key) ?? [], block]);
  }
  let result = [...blocks];
  for (const group of places.values()) {
    const byDate = new Map(group.map(block => [block.data.date, block]));
    if (byDate.size < 3) continue;
    const ordered = [...byDate.values()].sort((left, right) => left.data.date.localeCompare(right.data.date));
    const first = group[0]!;
    const reasons = [...new Set(group.flatMap(block => block.source.status === 'partial' ? [block.source.reason ?? 'Partial data.'] : []))];
    const chart = forecastChartInput(
      first.data.place,
      ordered.map(({ data }) => ({ date: data.date, highC: data.highC ?? null, lowC: data.lowC ?? null, rainChancePercent: data.rainChancePercent ?? null })),
      detectLanguage(group.flatMap(block => [block.title, block.summary, block.data.conditions])),
      { ...first.source, status: reasons.length ? 'partial' : 'complete', ...(reasons.length ? { reason: reasons.join(' ').slice(0, 500) } : {}) },
    );
    if (!chart) continue;
    const block = { ...chart, id: randomUUID(), source: { ...chart.source, issuedAt: first.source.issuedAt } } as ChatBlock;
    if (!isChatBlock(block)) continue;
    const members = new Set<ChatBlock>(group);
    result = result.flatMap(existing => existing === first ? [block] : members.has(existing) ? [] : [existing]);
  }
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(isObject) : [];
const joined = (...values: unknown[]) => values.filter(value => typeof value === 'string').join(' ');

/** The written rows of a view that only states values in words. Tables, charts and lists with actions are left alone. */
function textRows(view: Record<string, unknown>): string[] {
  const data = isObject(view.data) ? view.data : {};
  if (view.renderer === 'list') {
    const items = list(data.items);
    if (items.some(item => item.action !== undefined)) return [];
    return items.map(item => joined(item.title, item.description, ...list(item.details).flatMap(detail => [detail.label, detail.value])));
  }
  if (view.renderer === 'detail') return list(data.fields).map(field => joined(field.label, field.value));
  if (view.renderer === 'timeline') return list(data.events).map(event => joined(event.label, event.at, event.title, event.description));
  if (view.renderer === 'status') return [joined(data.label, data.value)];
  return [];
}

function numbersIn(text: string): Set<number> {
  const normalized = text.replaceAll('−', '-').replace(/(\d),(\d)/gu, '$1.$2');
  return new Set((normalized.match(/(?<![\d.])-?\d+(?:\.\d+)?/gu) ?? []).map(Number));
}

const states = (numbers: Set<number>, value: number | null) =>
  value !== null && (numbers.has(value) || numbers.has(Math.round(value)));

/** Which forecast days a text view writes out: a temperature row with both values, or the day of month and one of them. */
function writtenDays(rows: readonly string[], series: ForecastSeries) {
  const temperatureRows = rows.filter(row => /°|\bgrader\b|\bdegrees?\b/iu.test(row)).map(numbersIn);
  const both = series.days.filter(day => temperatureRows.some(numbers => states(numbers, day.highC) && states(numbers, day.lowC)));
  const days = series.days.filter(day => both.includes(day) || temperatureRows.some(numbers =>
    numbers.has(Number(day.date.slice(8))) && (states(numbers, day.highC) || states(numbers, day.lowC))));
  return { series, days, both: both.length };
}

/** The language of a model-authored visual, for the labels of the chart that replaces it. */
export function visualLanguage(input: unknown): ForecastLanguage {
  if (!isObject(input)) return 'en';
  const data = isObject(input.data) ? input.data : {};
  const view = input.type === 'view' && isObject(data.view) ? data.view : input;
  return detectLanguage([input.title, input.summary, view.title, ...textRows(view)].filter(value => typeof value === 'string'));
}

function chartSeries(source: Record<string, unknown>): Record<string, unknown>[] {
  const data = isObject(source.data) ? source.data : {};
  return source.renderer === 'chart' ? list(data.series)
    : source.type === 'chart' ? list(data.panels).flatMap(panel => list(panel.series)) : [];
}

/** A chart block or view of this forecast's own daily highs and lows. */
export function drawsForecast(input: unknown, series: ForecastSeries): boolean {
  if (!isObject(input)) return false;
  const data = isObject(input.data) ? input.data : {};
  const drawn = chartSeries(input.type === 'view' && isObject(data.view) ? data.view : input);
  if (!drawn.length || drawn.some(line => list(line.points).length > series.days.length)) return false;
  const values = new Set(drawn.flatMap(line => list(line.points).map(point => point.y)));
  return series.days.filter(day => values.has(day.highC) && values.has(day.lowC)).length >= 3;
}

/**
 * The fetched forecasts a model-authored block or view writes out as text, or draws again after Dan already has them.
 * Nothing is matched without this turn's weather values, and no request words are read.
 */
export function forecastRestatements(input: unknown, forecasts: readonly ForecastSeries[]): ForecastMatch[] {
  if (!isObject(input) || !forecasts.length) return [];
  const data = isObject(input.data) ? input.data : {};
  const rows = textRows(input.type === 'view' && isObject(data.view) ? data.view : input);
  if (rows.length) {
    const written = forecasts.map(series => writtenDays(rows, series)).filter(match => match.days.length >= 3)
      .sort((left, right) => right.both - left.both || right.days.length - left.days.length);
    // A second place counts only when its own highs and lows are written out, not merely similar numbers.
    return written.filter((match, index) => index === 0 || match.both >= 3).map(({ series, days }) => ({ series, days }));
  }
  return forecasts.filter(series => {
    if (!series.shown) return false;
    if (input.type !== 'forecast') return drawsForecast(input, series);
    const place = String(data.place).toLowerCase();
    const known = series.place.toLowerCase();
    return (place.startsWith(known) || known.startsWith(place)) && series.days.some(day => day.date === data.date);
  }).map(series => ({ series, days: series.days }));
}

/**
 * Puts forecast days on the Voice screen as native chart windows, temperature last so it is in front. A generated chart
 * has one scale and no unit field, so °C and % are two windows and each series names its unit.
 */
export async function showForecastWindows(
  app: FastifyInstance, match: ForecastMatch,
  options: {
    readonly viewId: string; readonly language: ForecastLanguage; readonly carPlay: boolean;
    readonly target?: WorkspaceCommandTarget | undefined;
  },
  signal: AbortSignal,
): Promise<{ view: GeneratedView; confirmation: string }> {
  const { language } = options;
  const { temperature, rain } = measures(match.days, language);
  const window = (viewId: string, title: string, unit: string, kind: 'line' | 'bar', series: Line[]) => {
    const view: GeneratedView = {
      version: 1, title: `${match.series.place} · ${title}`.slice(0, 200), renderer: 'chart',
      source: { id: 'now', status: 'complete', updatedAt: match.series.issuedAt },
      data: { kind, series: series.map(line => ({ name: `${line.name} ${unit}`,
        points: line.points.flatMap(point => point.y === null ? [] : [{ x: point.x, y: point.y }]) })) },
    };
    return { viewId, view };
  };
  const windows = [
    ...(rain.length ? [window(`${options.viewId.slice(0, 59)}-rain`, words[language].rain, '%', 'bar', rain)] : []),
    ...(temperature.length ? [window(options.viewId, words[language].temperature, '°C', 'line', temperature)] : []),
  ];
  let shown: GeneratedView | undefined;
  let failed: unknown;
  for (const { viewId, view } of windows) {
    const command = { commandId: randomUUID(), operation: 'create' as const, viewId, view,
      ...(options.target ? { target: options.target } : {}) };
    if (!isWorkspaceCommand(command, generatedViewValidationOptions(app))) throw new ToolFailure('The forecast chart did not pass validation.');
    try {
      await app.workspaceCommands.execute(app.ownerObjectId, command, signal);
      app.workspaceCommands.markVoiceWindowShown(app.ownerObjectId, command.commandId, command.target);
      shown = view;
    } catch (error) {
      if (signal.aborted) throw error;
      failed = error;
    }
  }
  if (!shown) throw failed ?? new ToolRefusal('This forecast has no values to chart.');
  match.series.shown = true;
  return { view: shown, confirmation: failed !== undefined
    ? 'Only one forecast chart could be shown; say which values are missing from the screen.'
    : options.carPlay ? 'The forecast charts are saved in Chat for when Dan is parked.' : forecastChartedNote };
}
