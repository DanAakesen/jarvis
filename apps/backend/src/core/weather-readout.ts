/** What Dan is told from a finished forecast read when the model wrote no answer. See `JarvisTool.readout`. */
import { readoutText, spokenDay, type ReadoutLanguage } from './list-readout.js';
import type { JarvisTool } from './tool-registry.js';

const shownDays = 6;

/** WMO weather codes in Danish; the English words are the `conditions` the forecast itself carries. */
const danishConditions: Readonly<Record<number, string>> = {
  0: 'klart vejr', 1: 'mest klart', 2: 'delvist skyet', 3: 'overskyet', 45: 'tåge', 48: 'rimtåge',
  51: 'let støvregn', 53: 'støvregn', 55: 'kraftig støvregn', 56: 'let underafkølet støvregn', 57: 'kraftig underafkølet støvregn',
  61: 'let regn', 63: 'regn', 65: 'kraftig regn', 66: 'let isslag', 67: 'kraftigt isslag', 71: 'let sne', 73: 'sne', 75: 'kraftig sne',
  77: 'snekorn', 80: 'lette regnbyger', 81: 'regnbyger', 82: 'voldsomme regnbyger', 85: 'lette snebyger', 86: 'kraftige snebyger',
  95: 'tordenvejr', 96: 'tordenvejr med let hagl', 99: 'tordenvejr med kraftig hagl',
};

type Row = Record<string, unknown>;
const isRecord = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const rounded = (value: number) => Math.round(value) || 0;
const degrees = (value: number) => `${rounded(value)}°C`;

function conditions(row: Row, language: ReadoutLanguage): string | undefined {
  if (language === 'da') return finite(row.weatherCode) ? danishConditions[row.weatherCode] : undefined;
  return typeof row.conditions === 'string' ? readoutText(row.conditions.toLowerCase()) || undefined : undefined;
}

function dayLine(row: Row, language: ReadoutLanguage): string | undefined {
  const day = spokenDay(row.date, language);
  if (!day) return undefined;
  const da = language === 'da';
  const { temperatureMinC: low, temperatureMaxC: high, precipitationProbabilityPercent: rain } = row;
  const range = finite(low) && finite(high) ? `${rounded(low)} ${da ? 'til' : 'to'} ${degrees(high)}`
    : finite(high) ? `${da ? 'højst' : 'high'} ${degrees(high)}`
      : finite(low) ? `${da ? 'mindst' : 'low'} ${degrees(low)}` : undefined;
  const parts = [range, conditions(row, language),
    finite(rain) ? (da ? `${Math.round(rain)}% risiko for regn` : `${Math.round(rain)}% chance of rain`) : undefined].filter(Boolean);
  return parts.length ? `${day.charAt(0).toUpperCase()}${day.slice(1)}: ${parts.join(', ')}.` : undefined;
}

/** The place, the weather now when today is among the days asked for, then each day. Gaps are said, never filled in. */
export const weatherReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  if (!isRecord(result) || !isRecord(result.location) || !Array.isArray(result.forecast) || !result.forecast.every(isRecord)) return undefined;
  const place = readoutText(result.location.name);
  if (!place) return undefined;
  const da = language === 'da';
  const days = result.forecast.map(row => dayLine(row, language)).filter((line): line is string => line !== undefined);
  const current = isRecord(result.current) ? result.current : undefined;
  const today = typeof current?.time === 'string' ? current.time.slice(0, 10) : undefined;
  const now = current && finite(current.temperatureC) && result.forecast.some(row => row.date === today)
    ? `${da ? 'Lige nu' : 'Now'} ${[degrees(current.temperatureC), conditions(current, language)].filter(Boolean).join(', ')}.`
    : undefined;
  if (!now && days.length === 0) return undefined;
  const rest = days.length - shownDays;
  const listed = (value: unknown) => Array.isArray(value) && value.length > 0;
  return [
    da ? `Vejret i ${place}.` : `Weather for ${place}.`,
    now,
    ...days.slice(0, shownDays),
    rest > 0 ? (da ? `Det er kun de første ${shownDays} dage; ${rest} mere er ikke nævnt.`
      : `That is only the first ${shownDays} days; ${rest} more are not listed.`) : undefined,
    listed(result.unavailableDates) ? (da ? 'Nogle dage har ingen komplet prognose.' : 'Some days have no complete forecast.') : undefined,
    listed(result.incompleteHourlyDates) ? (da ? 'Nogle timeværdier mangler.' : 'Some hourly values are missing.') : undefined,
    isRecord(result.hourly) ? (da ? 'Timeværdierne er ikke nævnt.' : 'The hourly values are not listed.') : undefined,
  ].filter(Boolean).join(' ');
};
