import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isHtmlArtifact, isWorkspaceCommand, type ChatBlockInput, type GeneratedView, type WorkspaceCommand } from '@jarvis/contracts';
import type { BackendModule } from '../modules.js';
import type { WorkspaceHtmlArtifactStore, WorkspaceHtmlSource } from '../database/workspace-html-artifact-store.js';
import type { WorkspaceItemsStore } from '../database/workspace-items-store.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { validateHtmlApp } from './html-artifact-validation.js';
import { readSettings } from './settings.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import { workspaceResultDelivery } from './jobs.js';
import { toolCancel } from './windows-origin.js';
import { chatReplySession, deliverChatWindow, finalizeChatBlock, isCarPlayVisualTurn, voiceWindowTurn } from './chat-blocks.js';
import { forecastWorkspaceView } from './workspace-charts.js';
import { readingSummary } from './chart-document.js';
import { markPartialVisual, markTurnVisual, nativeResultTurn, visualAnswerRule, wantsVisualPresentation } from './native-results.js';
import { offlineWeatherPlace } from './weather-places.js';
import { weatherReadout } from './weather-readout.js';

const requestTimeoutMs = 8_000;
/** One try may use at most this much of the overall budget, so a stalled connection leaves room for a second try. */
const attemptTimeoutMs = 3_000;
/** A second try only starts when at least this much of the overall budget is left. */
const minRetryMs = 1_000;
/** Reading the saved home location is a local store read; it gets its own short bound. */
const homeLookupTimeoutMs = 2_000;
const maxAttempts = 2;
const progressTimeoutMs = 1_000;
const geocodingResponseLimit = 64 * 1024;
const forecastResponseLimit = 128 * 1024;
const maxForecastDays = 7;
/** The calendar's longest range, so a dated daily forecast can ask for the whole period at once. */
const maxPeriodDays = 62;
/** Open-Meteo's longest forecast; a period asked for by date is cut out of it. */
const providerHorizonDays = 16;
const weatherCodeDescriptions: Readonly<Record<number, string>> = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  56: 'Light freezing drizzle',
  57: 'Dense freezing drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  66: 'Light freezing rain',
  67: 'Heavy freezing rain',
  71: 'Slight snow',
  73: 'Moderate snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Violent rain showers',
  85: 'Slight snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with slight hail',
  99: 'Thunderstorm with heavy hail',
};

const inputSchema = {
  type: 'object',
  properties: {
    location: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
    days: { type: 'integer', minimum: 1, maximum: maxPeriodDays },
    startDate: { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    hourly: { type: 'boolean' },
    report: { type: 'boolean' },
    present: { type: 'string', enum: ['visual'] },
    language: { type: 'string', enum: ['en', 'da'] },
  },
  additionalProperties: false,
} as const;

interface WeatherPlace {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function coordinate(value: unknown, minimum: number, maximum: number): value is number {
  return finiteNumber(value) && value >= minimum && value <= maximum;
}

export function weatherDescription(code: number): string {
  return weatherCodeDescriptions[code] ?? 'Unknown conditions';
}

type PhaseName = 'geocode' | 'forecast' | 'home_location' | 'report';
type FailureOutcome = 'timeout' | 'network' | 'http_status' | 'invalid' | 'too_large';
type FetchPhase = 'geocode' | 'forecast';

/** A failed provider fetch: only a fixed outcome and an HTTP status, never the provider's words. */
class WeatherFetchError extends Error {
  constructor(readonly outcome: FailureOutcome, readonly status?: number) {
    super(`Weather fetch failed: ${outcome}`);
    this.name = 'WeatherFetchError';
  }
}

/** The ToolFailure the agent sees; it names the safe cause and remembers the outcome for the report log. */
class WeatherProviderFailure extends ToolFailure {
  constructor(message: string, readonly outcome: FailureOutcome, readonly transient: boolean) {
    super(message);
  }
}

const phaseHosts: Readonly<Record<FetchPhase, 'open-meteo-geocoding' | 'open-meteo-forecast'>> = {
  geocode: 'open-meteo-geocoding',
  forecast: 'open-meteo-forecast',
};

function providerFailure(phase: FetchPhase, failure: WeatherFetchError, attempts: number): WeatherProviderFailure {
  const step = phase === 'geocode' ? 'place lookup' : 'forecast';
  const tries = attempts > 1 ? ` after ${attempts} tries` : '';
  const messages: Record<FailureOutcome, string> = {
    timeout: `The weather provider did not answer in time at the ${step} step${tries}.`,
    network: `The weather provider could not be reached at the ${step} step${tries}.`,
    http_status: `The weather provider returned HTTP ${failure.status ?? 'error'} at the ${step} step${tries}.`,
    too_large: `The weather provider's answer was too large at the ${step} step.`,
    invalid: `The weather provider's answer could not be read at the ${step} step.`,
  };
  return new WeatherProviderFailure(messages[failure.outcome], failure.outcome, retryable(failure));
}

function retryable(failure: WeatherFetchError): boolean {
  return failure.outcome === 'timeout' || failure.outcome === 'network' ||
    (failure.outcome === 'http_status' && failure.status !== undefined && (failure.status === 429 || failure.status >= 500));
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => undefined);
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new WeatherFetchError('too_large');
  }
  if (!response.body) throw new WeatherFetchError('invalid');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new WeatherFetchError('too_large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new WeatherFetchError('invalid');
  }
}

function validatePlace(value: unknown): WeatherPlace | null {
  if (!isObject(value) || typeof value.name !== 'string' || !value.name.trim() ||
      value.name.length > 100 || !coordinate(value.latitude, -90, 90) ||
      !coordinate(value.longitude, -180, 180)) return null;
  return {
    name: value.name,
    latitude: value.latitude,
    longitude: value.longitude,
    ...(typeof value.country === 'string' && value.country.length <= 100 ? { country: value.country } : {}),
  };
}

type WeatherInput = {
  location?: string; days?: number; startDate?: string; hourly?: boolean; report?: boolean; present?: 'visual'; language?: 'en' | 'da';
};

function isCalendarDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

function datesFrom(startDate: string, days: number): string[] {
  const first = Date.parse(`${startDate}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) => new Date(first + index * 86_400_000).toISOString().slice(0, 10));
}

function hourlySlots(dates: readonly string[]): string[] {
  return dates.flatMap(date => Array.from({ length: 24 }, (_, hour) =>
    `${date}T${String(hour).padStart(2, '0')}:00`));
}

function validInput(value: unknown): value is WeatherInput {
  if (!isObject(value) || Object.keys(value).some((key) => !Object.hasOwn(inputSchema.properties, key))) return false;
  if ((value.hourly !== undefined && typeof value.hourly !== 'boolean') ||
      (value.report !== undefined && typeof value.report !== 'boolean') ||
      (value.present !== undefined && (value.present !== 'visual' || value.report !== false)) ||
      (value.language !== undefined && value.language !== 'en' && value.language !== 'da') ||
      (value.startDate !== undefined && !isCalendarDate(value.startDate))) return false;
  return (value.location === undefined ||
      (typeof value.location === 'string' && value.location.trim().length > 0 && value.location.length <= 100 &&
        ![...value.location].some((character) => character.charCodeAt(0) < 0x20))) &&
    (value.days === undefined ||
      (Number.isSafeInteger(value.days) && (value.days as number) >= 1 && (value.days as number) <=
        (value.startDate !== undefined && value.hourly !== true ? maxPeriodDays : maxForecastDays)));
}

/** Consecutive dates are told as one span, so a long period's gaps stay within the chart's reason. */
function dateSpans(dates: readonly string[], label: (date: string) => string = date => date): string {
  const spans: [string, string][] = [];
  for (const date of dates) {
    const last = spans.at(-1);
    if (last && Date.parse(date) - Date.parse(last[1]) === 86_400_000) last[1] = date;
    else spans.push([date, date]);
  }
  return spans.map(([from, to]) => from === to ? label(from) : `${label(from)} – ${label(to)}`).join(', ');
}

function forecastUrl(place: WeatherPlace, days: number, hourly = false): URL {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(place.latitude));
  url.searchParams.set('longitude', String(place.longitude));
  url.searchParams.set('current', 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m');
  url.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max');
  if (hourly) url.searchParams.set('hourly', 'temperature_2m,precipitation_probability');
  url.searchParams.set('forecast_days', String(days));
  url.searchParams.set('timezone', 'auto');
  return url;
}

type WeatherReport = NonNullable<ReturnType<typeof forecastFrom>>;

const chartWords = {
  en: { locale: 'en-GB', title: 'Weather in', day: 'Day', hour: 'Hour', temperature: 'Temperature', high: 'High', low: 'Low',
    rain: 'Chance of rain', missing: 'Open-Meteo has no value for some hours.', notForecast: 'No complete forecast for' },
  da: { locale: 'da-DK', title: 'Vejret i', day: 'Dag', hour: 'Time', temperature: 'Temperatur', high: 'Højeste', low: 'Laveste',
    rain: 'Chance for regn', missing: 'Open-Meteo mangler værdier for nogle timer.', notForecast: 'Ingen komplet prognose for' },
} as const;

/**
 * Native Chat charts of the fetched values: the hourly curves when hours were asked for, otherwise daily high and low. A dated
 * period keeps a slot for every asked date and hour, empty without a value. Undefined when there is no value to draw.
 */
function forecastChart(report: WeatherReport, issuedAt: string, language: 'en' | 'da'): Extract<ChatBlockInput, { type: 'chart' }> | undefined {
  const words = chartWords[language];
  const { forecast: daily, hourly } = report;
  // An incomplete day can still have temperatures, rain or hours worth showing.
  const dates = [...new Set([...daily.map(item => item.date), ...(report.unavailableDates ?? [])])].sort();
  const weekday = new Intl.DateTimeFormat(words.locale, { weekday: 'short', timeZone: 'UTC' });
  const dayMonth = new Intl.DateTimeFormat(words.locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  // Past a week, weekday and day of month can repeat, so the month names the slot.
  const day = (date: string) => {
    const at = new Date(`${date}T00:00:00Z`);
    return dates.length > maxForecastDays ? dayMonth.format(at) : `${weekday.format(at)} ${Number(date.slice(8))}`;
  };
  const times = hourly && hourlySlots(dates);
  const x = times
    ? times.map(time => (dates.length > 1 ? `${day(time.slice(0, 10))} ` : '') + time.slice(11))
    : dates.map(day);
  const line = (name: string, values: readonly (number | null)[]) =>
    ({ name, points: values.map((y, index) => ({ x: x[index]!, y })) });
  const hourIndex = new Map(hourly?.times.map((time, index) => [time, index]));
  const hourLine = (name: string, values: readonly (number | null)[]) =>
    line(name, times!.map(time => values[hourIndex.get(time) ?? -1] ?? null));
  const byDate = new Map(daily.map(item => [item.date, item]));
  const dayLine = (name: string, key: 'temperatureMaxC' | 'temperatureMinC' | 'precipitationProbabilityPercent') =>
    line(name, dates.map(date => byDate.get(date)?.[key] ?? null));
  const temperature = hourly
    ? [hourLine(words.temperature, hourly.temperatureC)]
    : [dayLine(words.high, 'temperatureMaxC'), dayLine(words.low, 'temperatureMinC')];
  const rain = [hourly
    ? hourLine(words.rain, hourly.precipitationProbabilityPercent)
    : dayLine(words.rain, 'precipitationProbabilityPercent')];
  const requested = [
    { title: words.temperature, unit: '°C', kind: 'line' as const, series: temperature },
    { title: words.rain, unit: '%', kind: 'bar' as const, series: rain },
  ];
  const panels = requested.map(panel => ({
    ...panel, series: panel.series.filter(item => item.points.some(point => point.y !== null)),
  })).filter(panel => panel.series.length);
  if (panels.length === 0) return undefined;
  const missingHours = hourly !== undefined && [...temperature, ...rain].some(series => series.points.some(point => point.y === null));
  const gaps = [
    ...(report.unavailableDates ? [`${words.notForecast} ${dateSpans(report.unavailableDates, day)}.`] : []),
    ...(missingHours ? [words.missing] : []),
  ].join(' ');
  return {
    version: 1,
    type: 'chart',
    title: `${words.title} ${report.location.name}`,
    source: { label: 'Open-Meteo', url: 'https://open-meteo.com/', issuedAt,
      ...(gaps ? { status: 'partial', reason: gaps } : {}) },
    summary: `${report.location.name}, ${dateSpans(dates, day)}. ${readingSummary(requested, language)}`,
    data: { xLabel: hourly ? words.hour : words.day, panels },
  };
}

/**
 * The `present: "visual"` path, like the calendar's: the charts join this typed reply. Only a verified owner turn gets one,
 * so a wake or a smoke read changes nothing, and reading the same forecast again adds nothing.
 */
async function attachForecastChart(request: FastifyRequest, chart: ChatBlockInput | undefined): Promise<string> {
  if (!chart) return 'Forecast returned. Open-Meteo has no readings to draw, so no chart was added.';
  const turn = nativeResultTurn.getStore();
  const sessionId = turn ? await chatReplySession(request) : null;
  if (!turn || !sessionId) return 'Forecast returned. Nothing was shown; show these values with workspace_command.';
  const block = finalizeChatBlock(chart);
  const { chatBlocks } = request.server;
  if (!chatBlocks.matchingChart(sessionId, block, turn.turnId) && !chatBlocks.add(sessionId, block, Date.now(), turn.turnId)) {
    return 'Forecast returned. This reply is full, so no chart was added.';
  }
  if (block.source.status === 'partial') {
    markPartialVisual(block.source.reason);
    return 'A chart of this forecast is attached below your reply. It is marked partial.';
  }
  markTurnVisual();
  return `A chart of this forecast is attached below your reply. ${visualAnswerRule}`;
}

/** A missing measure has no readings. A misaligned column cannot be assigned to dates reliably. */
function measurements(column: unknown, length: number): unknown[] | undefined {
  if (column == null) return Array.from({ length }, () => null);
  return Array.isArray(column) && column.length === length ? column : undefined;
}

/** Use timestamps, independent of which daily measures are present. */
function hourlyFrom(value: unknown, dates: ReadonlySet<string>, covered: Set<string>) {
  if (!isObject(value) || !Array.isArray(value.time)) return null;
  const { time } = value;
  const temperatures = measurements(value.temperature_2m, time.length);
  const chances = measurements(value.precipitation_probability, time.length);
  if (!temperatures || !chances) return null;
  const byTime = new Map<string, { temperature: number | null; chance: number | null }>();
  for (let index = 0; index < time.length; index += 1) {
    const at = time[index];
    const temperature = temperatures[index];
    const chance = chances[index];
    if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00$/u.test(at)) return null;
    if (!dates.has(at.slice(0, 10))) continue;
    if (byTime.has(at) ||
        (temperature !== null && !finiteNumber(temperature)) ||
        (chance !== null && !(finiteNumber(chance) && chance >= 0 && chance <= 100))) return null;
    covered.add(at.slice(0, 10));
    byTime.set(at, { temperature, chance });
  }
  // Keep the gap even for a caller using the raw values when the provider omitted the timestamp itself.
  const times = hourlySlots([...dates].filter(date => covered.has(date)));
  return {
    times, temperatureC: times.map(at => byTime.get(at)?.temperature ?? null),
    precipitationProbabilityPercent: times.map(at => byTime.get(at)?.chance ?? null),
  };
}

function forecastFrom(value: unknown, place: WeatherPlace, days: number, hourly = false, period?: readonly string[]) {
  if (!isObject(value) || !isObject(value.current) || !isObject(value.daily)) return null;
  const current = value.current;
  if (typeof current.time !== 'string' || current.time.length > 64 || !finiteNumber(current.temperature_2m) ||
      !finiteNumber(current.apparent_temperature) || !coordinate(current.relative_humidity_2m, 0, 100) ||
      !finiteNumber(current.precipitation) || current.precipitation < 0 ||
      !Number.isSafeInteger(current.weather_code) || (current.weather_code as number) < 0 ||
      (current.weather_code as number) > 99 || !finiteNumber(current.wind_speed_10m) || current.wind_speed_10m < 0) {
    return null;
  }
  const daily = value.daily;
  const times = daily.time;
  if (!Array.isArray(times)) return null;
  const codes = measurements(daily.weather_code, times.length);
  const highs = measurements(daily.temperature_2m_max, times.length);
  const lows = measurements(daily.temperature_2m_min, times.length);
  const precipitation = measurements(daily.precipitation_probability_max, times.length);
  if (!codes || !highs || !lows || !precipitation) return null;
  const today = current.time.slice(0, 10);
  if (!period && !isCalendarDate(today)) return null;
  const dates = new Set(period ?? datesFrom(today, days));
  const forecast = [];
  const complete = new Set<string>();
  const covered = new Set<string>();
  for (let index = 0; index < times.length; index += 1) {
    const date = times[index];
    const code = codes[index];
    const high = highs[index];
    const low = lows[index];
    const chance = precipitation[index];
    if (typeof date !== 'string' || !isCalendarDate(date)) return null;
    if (!dates.has(date)) continue;
    if (covered.has(date) || (code !== null && (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0 || code > 99)) ||
        (high !== null && !finiteNumber(high)) || (low !== null && !finiteNumber(low)) ||
        (chance !== null && !coordinate(chance, 0, 100))) return null;
    covered.add(date);
    if (![code, high, low, chance].includes(null)) complete.add(date);
    if (code === null && high === null && low === null && chance === null) continue;
    forecast.push({
      date,
      weatherCode: code,
      conditions: code === null ? null : weatherDescription(code),
      temperatureMaxC: high,
      temperatureMinC: low,
      precipitationProbabilityPercent: chance,
    });
  }
  const hours = hourly ? hourlyFrom(value.hourly, dates, covered) : undefined;
  if (hours === null) return null;
  const unavailable = [...dates].filter(date => !complete.has(date));
  const incompleteHours = !hours ? [] : [...covered].filter((date) => hours.times.filter((time, index) =>
    time.startsWith(date) && hours.temperatureC[index] !== null && hours.precipitationProbabilityPercent[index] !== null).length < 24);
  return {
    provider: 'Open-Meteo',
    location: {
      name: place.name,
      ...(place.country ? { country: place.country } : {}),
      latitude: place.latitude,
      longitude: place.longitude,
    },
    timeZone: typeof value.timezone === 'string' ? value.timezone : undefined,
    current: {
      time: current.time,
      temperatureC: current.temperature_2m,
      feelsLikeC: current.apparent_temperature,
      humidityPercent: current.relative_humidity_2m,
      precipitationMm: current.precipitation,
      weatherCode: current.weather_code,
      conditions: weatherDescription(current.weather_code as number),
      windSpeedKmh: current.wind_speed_10m,
    },
    forecast,
    ...(hours ? { hourly: hours } : {}),
    ...(period ? { period: { startDate: period[0]!, endDate: period.at(-1)! } } : {}),
    ...(unavailable.length > 0 ? { unavailableDates: unavailable } : {}),
    ...(incompleteHours.length > 0 ? { incompleteHourlyDates: incompleteHours } : {}),
  };
}

function readForecast(value: unknown, place: WeatherPlace, days: number, hourly: boolean, period: readonly string[] | undefined) {
  const report = forecastFrom(value, place, days, hourly, period);
  if (!report) throw new ToolFailure('Open-Meteo returned an invalid weather forecast.');
  if (period && report.forecast.length === 0 && !report.hourly?.times.length) {
    throw new ToolRefusal(`Open-Meteo has no complete forecast for ${period[0]} to ${period.at(-1)}. ` +
      `Forecasts run from today to ${providerHorizonDays - 1} days ahead.`);
  }
  return report;
}

const gapNote = (report: WeatherReport) =>
  (report.unavailableDates ? ` No complete forecast for ${dateSpans(report.unavailableDates)}.` : '') +
  (report.incompleteHourlyDates ? ` Hourly values are missing for some or all of ${report.incompleteHourlyDates.join(', ')}.` : '');

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function reportHtml(report: WeatherReport): string {
  const reading = (value: number | null, unit: string) => value === null ? 'Missing' : `${value}${unit}`;
  const rows = report.forecast.map((day) =>
    `<tr><td>${escapeHtml(day.date)}</td><td>${escapeHtml(day.conditions ?? 'Missing')}</td>` +
    `<td>${reading(day.temperatureMaxC, '°C')}</td><td>${reading(day.temperatureMinC, '°C')}</td>` +
    `<td>${reading(day.precipitationProbabilityPercent, '%')}</td></tr>`,
  ).join('');
  const location = `${report.location.name}${report.location.country ? `, ${report.location.country}` : ''}`;
  const title = `Weather in ${escapeHtml(report.location.name)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
  :root { color-scheme: light dark; }
  html, body { background: transparent; }
  body { margin: 0; color: var(--jarvis-text, CanvasText); font: 1rem/1.45 system-ui, sans-serif; }
  main { max-width: 56rem; margin-inline: auto; padding: 1rem; }
  h1, p { margin: 0 0 .65rem; }
  h1 { font-size: 1.5rem; }
  .current { font-size: 1.25rem; font-weight: 650; }
  .days { overflow-x: auto; margin-block: 1.25rem .75rem; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  caption, th, td { text-align: start; }
  caption { font-weight: 650; }
  th, td { padding: .5rem .35rem; border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
  th:first-child, td:first-child { padding-inline-start: 0; }
  th, small { color: var(--jarvis-muted, GrayText); }
</style></head><body><main data-jarvis-document-root>
<h1 data-jarvis-standalone-title>Weather forecast</h1>
<p>${escapeHtml(location)}</p>${report.period || report.unavailableDates
  ? `\n<p>${report.period ? `Forecast for ${report.period.startDate} to ${report.period.endDate}.` : ''}${
    report.unavailableDates ? ` No complete forecast for ${dateSpans(report.unavailableDates)}.` : ''}</p>` : ''}
<p class="current">${report.period ? 'Now: ' : ''}${escapeHtml(report.current.conditions)} · ${report.current.temperatureC}°C, feels like ${report.current.feelsLikeC}°C</p>
<p>Humidity ${report.current.humidityPercent}% · Wind ${report.current.windSpeedKmh} km/h · Precipitation ${report.current.precipitationMm} mm</p>
<div class="days"><table><caption>Day-by-day forecast</caption><thead><tr><th>Date</th><th>Conditions</th><th>High</th><th>Low</th><th>Rain chance</th></tr></thead><tbody>${rows}</tbody></table></div>
<p><small>Local time: ${escapeHtml(report.current.time)}${report.timeZone ? ` (${escapeHtml(report.timeZone)})` : ''}. Weather data by Open-Meteo.</small></p>
</main></body></html>`;
}

function statusView(title: string, value: string): GeneratedView {
  return {
    version: 1,
    title,
    renderer: 'status',
    source: { id: 'html_generation', status: 'partial', updatedAt: new Date().toISOString() },
    data: { label: title, value, state: 'unknown' },
  };
}

function reportView(title: string, artifactId: string): GeneratedView {
  return {
    version: 1,
    title,
    renderer: 'html-app',
    source: { id: 'html_generation', status: 'complete', updatedAt: new Date().toISOString() },
    data: { artifactId },
  };
}

function artifactSources(place: WeatherPlace, days: number): WorkspaceHtmlSource[] {
  return [{
    title: 'Open-Meteo weather forecast',
    url: forecastUrl(place, days).toString(),
  }];
}

interface WeatherTiming {
  requestTimeoutMs: number;
  attemptTimeoutMs: number;
  minRetryMs: number;
  homeLookupTimeoutMs: number;
}

/** The caller's signal, the overall deadline and when that deadline falls. */
interface WeatherBudget {
  caller: AbortSignal;
  deadline: AbortSignal;
  endsAt: number;
}

interface PhaseLog {
  phase: PhaseName;
  outcome: 'ok' | FailureOutcome;
  startedAt: number;
  attempt?: number;
  status?: number;
  host?: typeof phaseHosts[FetchPhase] | 'natural-earth';
}

function logPhase(request: FastifyRequest, entry: PhaseLog): void {
  // Fixed vocabulary and numbers only: never a place, coordinate, query or provider text.
  request.log.info({
    phase: entry.phase,
    outcome: entry.outcome,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    attempt: entry.attempt ?? 1,
    elapsedMs: Math.round(performance.now() - entry.startedAt),
    ...(entry.host === undefined ? {} : { host: entry.host }),
  }, 'weather.phase');
}

export function createWeatherModule(
  artifacts: Pick<WorkspaceHtmlArtifactStore, 'create'>,
  fetcher?: typeof fetch,
  workspaceItems?: Pick<WorkspaceItemsStore, 'record'>,
  timingOverrides: Partial<WeatherTiming> = {},
): BackendModule {
  const timing: WeatherTiming = {
    requestTimeoutMs, attemptTimeoutMs, minRetryMs, homeLookupTimeoutMs, ...timingOverrides,
  };
  const namedPlaces = new Map<string, { place: WeatherPlace; expiresAt: number }>();
  const jobs = new Map<AbortController, Promise<void>>();

  function startBudget(caller: AbortSignal): WeatherBudget {
    return { caller, deadline: AbortSignal.timeout(timing.requestTimeoutMs), endsAt: performance.now() + timing.requestTimeoutMs };
  }

  // One transparent retry for a stalled or briefly failing provider; the overall budget never grows.
  async function requestJson(
    phase: FetchPhase, url: URL, budget: WeatherBudget, maxBytes: number, request: FastifyRequest, attempts = maxAttempts,
  ): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      budget.caller.throwIfAborted();
      const startedAt = performance.now();
      let attemptSignal: AbortSignal | undefined;
      let failure: WeatherFetchError;
      try {
        // AbortSignal.timeout only accepts whole milliseconds; what is left of the budget is fractional.
        const attemptMs = Math.max(1, Math.floor(Math.min(timing.attemptTimeoutMs, budget.endsAt - startedAt)));
        attemptSignal = AbortSignal.any([budget.caller, budget.deadline, AbortSignal.timeout(attemptMs)]);
        const response = await (fetcher ?? fetch)(url, {
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: attemptSignal,
        });
        if (!response.ok || response.redirected) {
          await response.body?.cancel().catch(() => undefined);
          throw response.ok
            ? new WeatherFetchError('invalid')
            : new WeatherFetchError('http_status', response.status);
        }
        const value = await readBoundedJson(response, maxBytes);
        logPhase(request, { phase, outcome: 'ok', attempt, startedAt, host: phaseHosts[phase] });
        return value;
      } catch (error) {
        budget.caller.throwIfAborted();
        failure = error instanceof WeatherFetchError
          ? error
          : new WeatherFetchError(attemptSignal?.aborted ? 'timeout' : 'network');
      }
      logPhase(request, {
        phase, outcome: failure.outcome, attempt, startedAt, host: phaseHosts[phase],
        ...(failure.status === undefined ? {} : { status: failure.status }),
      });
      if (attempt >= attempts || !retryable(failure) || budget.endsAt - performance.now() < timing.minRetryMs) {
        throw providerFailure(phase, failure, attempt);
      }
    }
  }

  async function homeLocation(request: FastifyRequest, budget: WeatherBudget) {
    const store = request.server.settingsStore;
    if (!store) return { state: 'unavailable' } as const;
    const startedAt = performance.now();
    const signal = AbortSignal.any([budget.caller, budget.deadline, AbortSignal.timeout(timing.homeLookupTimeoutMs)]);
    try {
      const home = (await abortable(readSettings(store), signal)).location;
      if (!home.city || home.latitude === null || home.longitude === null) {
        logPhase(request, { phase: 'home_location', outcome: 'invalid', startedAt });
        return { state: 'incomplete' } as const;
      }
      logPhase(request, { phase: 'home_location', outcome: 'ok', startedAt });
      return { state: 'ready', place: { name: home.city, latitude: home.latitude, longitude: home.longitude } } as const;
    } catch {
      budget.caller.throwIfAborted();
      const timedOut = signal.aborted;
      logPhase(request, { phase: 'home_location', outcome: timedOut ? 'timeout' : 'network', startedAt });
      return { state: 'unreadable', timedOut } as const;
    }
  }

  async function placeFor(inputLocation: string | undefined, request: FastifyRequest, budget: WeatherBudget) {
    if (inputLocation === undefined) {
      // The saved home city with coordinates is used as it is: no geocoding. A named place never waits on the settings store.
      const home = await homeLocation(request, budget);
      if (home.state === 'unavailable') throw new ToolRefusal('Home location settings are unavailable.');
      if (home.state === 'unreadable') {
        throw new ToolFailure(home.timedOut
          ? 'The saved home location did not answer in time.'
          : 'The saved home location could not be read right now.');
      }
      if (home.state === 'incomplete') {
        throw new ToolRefusal('Set a home city, latitude and longitude in Settings, or provide a location.');
      }
      return home.place;
    }
    budget.caller.throwIfAborted();
    const cacheKey = inputLocation.trim().normalize('NFC').toLowerCase();
    const cached = namedPlaces.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.place;
    const fallback = offlineWeatherPlace(inputLocation);
    const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
    url.searchParams.set('name', inputLocation);
    url.searchParams.set('count', '1');
    url.searchParams.set('language', 'en');
    url.searchParams.set('format', 'json');
    let result: unknown;
    try {
      result = await requestJson('geocode', url, budget, geocodingResponseLimit, request, fallback ? 1 : maxAttempts);
    } catch (error) {
      budget.caller.throwIfAborted();
      if (!fallback || budget.deadline.aborted || performance.now() >= budget.endsAt || !(error instanceof WeatherProviderFailure) || !error.transient) throw error;
      logPhase(request, { phase: 'geocode', outcome: 'ok', attempt: 2, startedAt: performance.now(), host: 'natural-earth' });
      return fallback;
    }
    if (!isObject(result) || (result.results !== undefined && !Array.isArray(result.results))) {
      throw new ToolFailure('Open-Meteo returned an invalid place result.');
    }
    const results = Array.isArray(result.results) ? result.results : [];
    const place = results.length > 0 ? validatePlace(results[0]) : null;
    if (!place) throw new ToolRefusal(`Could not find a place named "${inputLocation}".`);
    namedPlaces.delete(cacheKey);
    if (namedPlaces.size >= 128) namedPlaces.delete(namedPlaces.keys().next().value!);
    namedPlaces.set(cacheKey, { place, expiresAt: Date.now() + 7 * 86_400_000 });
    return place;
  }

  const weatherTool: JarvisTool = {
    name: 'weather',
    description: 'Get current weather and a short forecast from Open-Meteo. Uses the saved home location unless a named place is provided. By default it opens a report in the workspace. Set report to false, without present, to get the values only, with nothing opened or shown: answer in words or present them separately. To show a forecast in typed chat, set report false and present "visual" together (present is refused without report false): this call itself attaches native charts of the forecast days to your reply (daily high/low °C and chance of rain %, or the hourly curves with hourly true), labelled in language "en" or "da", so do not add show_in_chat for the same forecast. The charts are the forecast, not the current conditions. In Voice show the values with workspace_command. Set hourly to true to also get temperature (°C) and rain probability (%) for every hour of the forecast days, with null for a missing hour. Times are local to the place. Days count from today unless startDate (YYYY-MM-DD) is given; startDate with days selects those calendar dates, up to 62 for daily values and 7 with hourly; without startDate days is at most 7. Forecasts cover 16 days including today. Selected dates without a complete forecast are listed in unavailableDates, and selected dates with missing hourly values in incompleteHourlyDates; neither is filled in.',
    inputSchema,
    execution: { defaultEffect: 'action', operation: { field: 'report', effects: { false: 'read', '*': 'action' } } },
    wakeRefusal: (input) => (input !== null && typeof input === 'object' && !Array.isArray(input) && (input as Record<string, unknown>).report === false
      ? undefined
      : 'Background wakes cannot open a weather report in the workspace. Use report: false or read the stored forecast via situation_read instead. Nothing was opened.'),
    sensitive: true,
    // The report form saves and shows the forecast; it writes nothing else.
    presentationOnly: input => input.report !== false,
    readout: weatherReadout,
    async execute(input: unknown, request: FastifyRequest, signal: AbortSignal) {
      if (!validInput(input)) throw new ToolRefusal('Provide a place name, a forecast length from 1 to 7 days (up to 62 with startDate and without hourly), and optional hourly and report flags; present "visual" needs report false.');
      signal.throwIfAborted();
      const days = input.days ?? 3;
      const location = input.location?.trim();
      const period = input.startDate ? datesFrom(input.startDate, days) : undefined;
      const fetchDays = period ? providerHorizonDays : days;
      if (input.report === false) {
        // A Voice read can supply the chart to workspace_command without storing or showing anything itself.
        const budget = startBudget(signal);
        const place = await placeFor(location, request, budget);
        const value = await requestJson('forecast', forecastUrl(place, fetchDays, input.hourly === true), budget, forecastResponseLimit, request);
        const data = readForecast(value, place, days, input.hourly === true, period);
        const issuedAt = new Date().toISOString();
        const language = input.language ?? (request.headers?.['accept-language'] === 'da' ? 'da' : 'en');
        const present = wantsVisualPresentation(input);
        const chart = present || voiceWindowTurn.getStore() ? forecastChart(data, issuedAt, language) : undefined;
        const workspaceView = chart && voiceWindowTurn.getStore() ? forecastWorkspaceView(request.server, chart, language) : undefined;
        const shown = present
          ? await attachForecastChart(request, chart)
          : 'Forecast returned. No workspace report was opened.';
        return { ...(workspaceView ? { workspaceView } : {}), ...data, issuedAt, confirmation: `${shown}${gapNote(data)}` };
      }
      const sessionId = await chatReplySession(request);
      // That lookup yields: a closed request or a stopped turn during it starts no job and saves nothing.
      signal.throwIfAborted();
      if (toolCancel.getStore()?.aborted) throw new ToolRefusal('This turn was stopped before the report started. Nothing was saved.');
      const ownerId = request.server.ownerObjectId;
      if (!workspaceItems) throw new ToolFailure('Weather result storage is unavailable.');
      const title = (location ? `Weather in ${location}` : 'Home weather forecast').slice(0, 80);
      const viewId = `weather-${randomUUID().replaceAll('-', '')}`;
      const controller = new AbortController();
      const abortOnCaller = () => controller.abort();
      signal.addEventListener('abort', abortOnCaller, { once: true });
      const reportStartedAt = performance.now();
      let tracker: Awaited<ReturnType<typeof request.server.backgroundJobs.start>>;
      try {
        tracker = await request.server.backgroundJobs.start(
          'html_app', title, 3, () => controller.abort(), 'Getting current weather',
        );
      } catch (error) {
        signal.removeEventListener('abort', abortOnCaller);
        throw error;
      }
      let finish!: () => void;
      jobs.set(controller, new Promise<void>((resolve) => { finish = resolve; }));
      const command = (operation: 'create' | 'update', view: GeneratedView): Extract<WorkspaceCommand, { operation: 'create' | 'update' }> => ({
        commandId: randomUUID(),
        operation,
        viewId,
        view,
      });
      let artifactSaved = false;
      try {
        const initialCommand = command('create', statusView(title, 'Getting current weather…'));
        if (!isWorkspaceCommand(initialCommand, generatedViewValidationOptions(request.server))) {
          throw new ToolFailure('Weather progress did not pass workspace validation.');
        }
        // Presentation is optional once the persisted job owns the work.
        const progressSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(progressTimeoutMs)]);
        if (!sessionId) await request.server.workspaceCommands.execute(ownerId, initialCommand, progressSignal).catch(() => undefined);
        controller.signal.throwIfAborted();
        const budget = startBudget(controller.signal);
        const jobSignal = AbortSignal.any([controller.signal, budget.deadline]);
        await tracker.progress(1, 'Getting current weather');
        const place = await placeFor(location, request, budget);
        const value = await requestJson('forecast', forecastUrl(place, fetchDays, input.hourly === true), budget, forecastResponseLimit, request);
        const report = readForecast(value, place, days, input.hourly === true, period);
        await tracker.progress(2, 'Saving weather report');
        const html = reportHtml(report);
        const sources = artifactSources(place, fetchDays);
        if (!validateHtmlApp(title, html, sources)) {
          throw new ToolFailure('The weather report failed workspace validation.');
        }
        const artifact = await artifacts.create(ownerId, title, html, sources, jobSignal);
        artifactSaved = true;
        if (!isHtmlArtifact(artifact)) throw new ToolFailure('The weather report failed artifact validation.');
        const workspaceItem = await workspaceItems.record(ownerId, {
          id: `html_app:${artifact.id}`,
          kind: 'html_app',
          sourceId: artifact.id,
          title: artifact.title,
          promptSummary: title,
          createdAt: artifact.createdAt,
        }, jobSignal);
        const finalCommand = command('update', reportView(title, artifact.id));
        if (!isWorkspaceCommand(finalCommand, generatedViewValidationOptions(request.server))) {
          throw new ToolFailure('The weather report did not pass workspace validation.');
        }
        jobSignal.throwIfAborted();
        await tracker.done(viewId, 'Weather report saved', {
          resultId: workspaceItem.id, resultDelivery: 'pending',
        });
        let deliveryError: unknown;
        try {
          try {
            if (sessionId) await deliverChatWindow(request.server, sessionId, finalCommand, jobSignal, 1);
            else await request.server.workspaceCommands.execute(ownerId, finalCommand, jobSignal);
          } catch (error) {
            if (sessionId || !(error instanceof ToolRefusal) || !request.server.workspaceCommands.isConnected(ownerId)) throw error;
            await request.server.workspaceCommands.execute(
              ownerId, command('create', reportView(title, artifact.id)), jobSignal,
            );
          }
        } catch (error) {
          deliveryError = error;
        }
        await tracker.setResultDelivery(
          deliveryError === undefined ? 'delivered' : workspaceResultDelivery(deliveryError),
        ).catch(() => undefined);
        logPhase(request, { phase: 'report', outcome: 'ok', startedAt: reportStartedAt });
        return {
          jobId: tracker.jobId,
          artifactId: artifact.id,
          ...report,
          confirmation: (deliveryError === undefined
            ? sessionId || isCarPlayVisualTurn() ? 'Weather report attached to this reply.' : 'Weather report opened in the workspace.'
            : 'Weather report saved, but workspace delivery was not confirmed. Open it from Background work.') + gapNote(report),
        };
      } catch (error) {
        if (signal.aborted) {
          // The caller is gone: close the job so it does not stay running; nobody is left to tell if that fails.
          await tracker.fail('Weather report was cancelled.').catch(() => undefined);
        } else if (!controller.signal.aborted) {
          // The whole job path: a provider failure keeps its own outcome, anything else is a report that could not be built or saved.
          logPhase(request, {
            phase: 'report',
            startedAt: reportStartedAt,
            outcome: error instanceof WeatherProviderFailure ? error.outcome : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'invalid',
          });
          try {
            await tracker.fail(error instanceof ToolRefusal
              ? 'Weather report was refused.'
              : 'Weather report could not be completed.');
          } catch {
            if (artifactSaved) {
              throw new ToolFailure('The weather report was saved, but its job status could not be updated.', { outcomeUnknown: true });
            }
            throw new ToolFailure('Weather report failed and its job status could not be saved.');
          }
        }
        if (artifactSaved) {
          throw new ToolFailure('The weather report was saved, but setting it up in the workspace did not finish.', { outcomeUnknown: true });
        }
        if (error instanceof ToolRefusal || error instanceof ToolFailure) throw error;
        throw new ToolFailure(controller.signal.aborted
          ? 'Weather report was cancelled.'
          : 'Weather report could not be completed.');
      } finally {
        signal.removeEventListener('abort', abortOnCaller);
        jobs.delete(controller);
        finish();
      }
    },
  };
  return {
    id: 'weather',
    tools: [weatherTool],
    registerRoutes: async (app) => {
      app.addHook('onClose', async () => {
        for (const controller of jobs.keys()) controller.abort();
        await Promise.all(jobs.values());
      });
    },
  };
}
