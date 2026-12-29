import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { healthQuerySources as sources } from '@jarvis/contracts';
import type { HealthSectionProps } from '../types';
import { useHealthPages } from '../../ui/useHealthPages';
import { formatNumber, formatTime } from '../../ui/formatters';
import { Loader } from '../../../Loader';
import { createLift, deleteLift, LiftWriteError, updateLift, type LiftDraft, type LiftEntry } from '../../lifts-client';
import './track-workout.css';

interface LiftFormValues {
  exerciseName: string;
  weightKg: string;
  reps: string;
  sets: string;
}

const emptyForm: LiftFormValues = { exerciseName: '', weightKg: '', reps: '', sets: '' };
const normalizedName = (value: string) => value.trim().toLowerCase();
const liftQuery = { source: sources.lifts, limit: 100, lastPerExercise: true } as const;
const historyQuery = { source: sources.lifts, limit: 50 } as const;

function liftEntries(items: readonly Record<string, unknown>[]): LiftEntry[] {
  return items as unknown as LiftEntry[];
}

function draftFrom(entry: LiftEntry): LiftFormValues {
  return {
    exerciseName: entry.exerciseName, weightKg: String(entry.weightKg),
    reps: String(entry.reps), sets: String(entry.sets),
  };
}

function checkedDraft(values: LiftFormValues): LiftDraft | null {
  const weightKg = Number(values.weightKg);
  const reps = Number(values.reps);
  const sets = Number(values.sets);
  if (!values.exerciseName.trim() || values.exerciseName.trim().length > 80 ||
      !Number.isFinite(weightKg) || weightKg < 0 || weightKg > 1000 ||
      Math.abs(weightKg * 100 - Math.round(weightKg * 100)) >= 1e-7 ||
      !Number.isSafeInteger(reps) || reps < 1 || reps > 1000 ||
      !Number.isSafeInteger(sets) || sets < 1 || sets > 100) return null;
  return { exerciseName: values.exerciseName.trim(), weightKg, reps, sets };
}

function message(error: unknown, fallback: string) {
  return error instanceof LiftWriteError ? error.message : fallback;
}

interface PendingSave {
  key: string;
  fingerprint: string;
  values: LiftFormValues;
  /** Resolves null once saved, otherwise the failure. */
  outcome: Promise<unknown>;
}

/** A save outlives the page: leaving must neither cancel it nor forget which draft a retry belongs to.
 * Each backend and account has its own, so no one else is shown it or can send it. */
const unsettledSaves = new Map<string, PendingSave>();

export default function TrackWorkoutSection({ backendUrl, getAccessToken, sources: available, refreshVersion, accountKey }: HealthSectionProps) {
  const owner = JSON.stringify([backendUrl, accountKey]);
  const hasLifts = available.includes(sources.lifts);
  const recent = useHealthPages(backendUrl, getAccessToken, hasLifts ? historyQuery : null, refreshVersion, { maxPages: 50 });
  const known = useHealthPages(backendUrl, getAccessToken, hasLifts ? liftQuery : null, refreshVersion,
    { maxPages: 50, autoLoad: true, settle: true });
  const knownEntries = useMemo(() => liftEntries(known.items), [known.items]);
  const recentEntries = liftEntries(recent.items);
  const options = useMemo(() => [...new Set(knownEntries.map(row => row.exerciseName))], [knownEntries]);
  const [pendingSave, setPendingSave] = useState(() => unsettledSaves.get(owner) ?? null);
  const [values, setValues] = useState<LiftFormValues>(() => pendingSave?.values ?? emptyForm);
  const [formError, setFormError] = useState<{ message: string; retry: boolean } | null>(null);
  const [formSuccess, setFormSuccess] = useState(false);
  const [edit, setEdit] = useState<{ id: string; values: LiftFormValues } | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const [rowInvalid, setRowInvalid] = useState<string | null>(null);
  const [rowFailure, setRowFailure] = useState<{ id: string; draft?: LiftDraft; message: string } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const idempotency = useRef<{ fingerprint: string; key: string } | null>(
    pendingSave && { fingerprint: pendingSave.fingerprint, key: pendingSave.key });
  const form = useRef<HTMLFormElement>(null);
  const saving = pendingSave !== null;
  const rowError = rowFailure?.message ?? rowInvalid;

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine);
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
    return () => {
      window.removeEventListener('online', updateOnline);
      window.removeEventListener('offline', updateOnline);
    };
  }, []);

  const reloadRecent = recent.reload;
  const reloadKnown = known.reload;
  useEffect(() => {
    if (!pendingSave) return undefined;
    let active = true;
    void pendingSave.outcome.then(failure => {
      if (!active) return;
      setPendingSave(null);
      if (failure === null) {
        idempotency.current = null;
        setFormSuccess(true);
        reloadRecent();
        reloadKnown();
      } else setFormError({ message: message(failure, 'Lift could not be saved. Try again.'), retry: true });
    });
    return () => { active = false; };
  }, [pendingSave, reloadRecent, reloadKnown]);

  const selectedLast = knownEntries.find(row => normalizedName(row.exerciseName) === normalizedName(values.exerciseName));

  const editForm = (change: (previous: LiftFormValues) => LiftFormValues) => {
    unsettledSaves.delete(owner);
    setValues(change);
    setFormError(null);
    setFormSuccess(false);
  };

  const clearRowError = () => {
    setRowFailure(null);
    setRowInvalid(null);
  };

  const editRow = (field: keyof LiftFormValues, value: string) => {
    clearRowError();
    setEdit(previous => previous ? { ...previous, values: { ...previous.values, [field]: value } } : previous);
  };

  const submit = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (saving || !online) return;
    const draft = checkedDraft(values);
    if (!draft) {
      setFormError({ message: 'Check the exercise name, weight, reps and sets.', retry: false });
      setFormSuccess(false);
      return;
    }
    const fingerprint = JSON.stringify(draft);
    const key = idempotency.current?.fingerprint === fingerprint ? idempotency.current.key : crypto.randomUUID();
    idempotency.current = { fingerprint, key };
    // The lift client bounds the request; nothing else may cancel a save Dan asked for.
    const outcome = createLift(backendUrl, getAccessToken, { ...draft, idempotencyKey: key }, new AbortController().signal)
      .then(() => null, (error: unknown) => error);
    const save = { key, fingerprint, values, outcome };
    unsettledSaves.set(owner, save);
    void outcome.then(failure => { if (failure === null && unsettledSaves.get(owner) === save) unsettledSaves.delete(owner); });
    setPendingSave(save);
    setFormError(null);
    setFormSuccess(false);
  };

  const saveEdit = async (id: string, draft: LiftDraft) => {
    if (rowBusy || !online) return;
    setRowBusy(true);
    clearRowError();
    try {
      await updateLift(backendUrl, getAccessToken, id, draft, new AbortController().signal);
      setEdit(null);
      setFormSuccess(false);
      recent.reload();
      known.reload();
    } catch (error) {
      setRowFailure({ id, draft, message: message(error, 'Lift could not be updated. Try again.') });
    } finally {
      setRowBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (rowBusy || !online) return;
    setRowBusy(true);
    clearRowError();
    try {
      await deleteLift(backendUrl, getAccessToken, id, new AbortController().signal);
      setDeleteId(null);
      recent.reload();
      known.reload();
    } catch (error) {
      setRowFailure({ id, message: message(error, 'Lift could not be deleted. Try again.') });
    } finally {
      setRowBusy(false);
    }
  };

  return <section className="track-workout" aria-label="Track workout">
    {!online && <p className="track-workout-offline" role="status">Offline. Reconnect to save lifts.</p>}
    <section aria-labelledby="lift-entry-heading">
      <h2 id="lift-entry-heading">Log a lift</h2>
      <form ref={form} className="lift-entry-form" onSubmit={submit} aria-busy={saving}>
        <label>Exercise
          <input required maxLength={80} value={values.exerciseName} list="lift-exercise-names" readOnly={saving}
            onChange={event => {
              const exerciseName = event.target.value;
              const match = knownEntries.find(row => normalizedName(row.exerciseName) === normalizedName(exerciseName));
              editForm(previous => match ? draftFrom(match) : { ...previous, exerciseName });
            }} />
        </label>
        <datalist id="lift-exercise-names">{options.map(name => <option value={name} key={name} />)}</datalist>
        <label>Weight (kg)
          <input required type="number" inputMode="decimal" min="0" max="1000" step="0.01" readOnly={saving}
            value={values.weightKg} onChange={event => { const weightKg = event.target.value; editForm(previous => ({ ...previous, weightKg })); }} />
        </label>
        <label>Reps
          <input required type="number" inputMode="numeric" min="1" max="1000" step="1" readOnly={saving}
            value={values.reps} onChange={event => { const reps = event.target.value; editForm(previous => ({ ...previous, reps })); }} />
        </label>
        <label>Sets
          <input required type="number" inputMode="numeric" min="1" max="100" step="1" readOnly={saving}
            value={values.sets} onChange={event => { const sets = event.target.value; editForm(previous => ({ ...previous, sets })); }} />
        </label>
        {selectedLast && <p className="lift-last-used">Last used {formatTime(selectedLast.performedAt)}</p>}
        <div className="button-group lift-entry-actions">
          {formError?.retry && <button className="secondary-button" type="button" disabled={saving || !online} onClick={() => form.current?.requestSubmit()}>Retry</button>}
          <button className="primary-button" type="submit" disabled={saving || !online} aria-busy={saving}>
            <span className="button-label">Save lift</span>
            <span className="button-loading-indicator" aria-hidden="true"><Loader label="Saving lift" variant="inline" announce={false} /></span>
          </button>
        </div>
        {formError && <p className="lift-form-error" role="alert">{formError.message}</p>}
        {formSuccess && <p className="lift-form-success" role="status">Lift saved.</p>}
      </form>
    </section>

    <section aria-labelledby="lift-history-heading" aria-busy={recent.status === 'loading' || recent.loadingMore}>
      <h2 id="lift-history-heading">Lift history</h2>
      {recent.status === 'loading' && recentEntries.length === 0 && <Loader label="Loading lifts" variant="rows" />}
      {recent.error && <div className="lift-history-error" role="alert">
        <p>{recent.error}</p><button className="secondary-button" type="button" onClick={recent.reload}>Retry</button>
      </div>}
      {recent.status === 'ready' && recentEntries.length === 0 && <p role="status">No lifts logged.</p>}
      {recentEntries.length > 0 && <ul className="lift-history-list" aria-label="Recorded lifts">
        {recentEntries.map(entry => <li className="lift-history-row" key={entry.id}>
          <div className="lift-history-entry">
            <strong>{entry.exerciseName}</strong>
            <span>{formatNumber(entry.weightKg)} kg · {entry.reps} reps · {entry.sets} sets</span>
            <time dateTime={entry.performedAt}>{formatTime(entry.performedAt)}</time>
          </div>
          {edit?.id === entry.id ? <form className="lift-edit-form" onSubmit={event => {
            event.preventDefault();
            const draft = checkedDraft(edit.values);
            if (draft) void saveEdit(entry.id, draft);
            else { setRowFailure(null); setRowInvalid('Check the exercise name, weight, reps and sets.'); }
          }}>
            <label>Exercise<input required maxLength={80} value={edit.values.exerciseName} readOnly={rowBusy}
              onChange={event => editRow('exerciseName', event.target.value)} /></label>
            <label>Weight (kg)<input required type="number" min="0" max="1000" step="0.01" value={edit.values.weightKg} readOnly={rowBusy}
              onChange={event => editRow('weightKg', event.target.value)} /></label>
            <label>Reps<input required type="number" min="1" max="1000" step="1" value={edit.values.reps} readOnly={rowBusy}
              onChange={event => editRow('reps', event.target.value)} /></label>
            <label>Sets<input required type="number" min="1" max="100" step="1" value={edit.values.sets} readOnly={rowBusy}
              onChange={event => editRow('sets', event.target.value)} /></label>
            <div className="button-group">
              <button className="secondary-button" type="button" disabled={rowBusy} onClick={() => { setEdit(null); clearRowError(); }}>Cancel</button>
              <button className="primary-button" type="submit" disabled={rowBusy || !online}>Save changes</button>
            </div>
          </form> : <div className="button-group lift-row-actions">
            <button className="secondary-button" type="button" disabled={rowBusy} onClick={() => {
              setEdit({ id: entry.id, values: draftFrom(entry) });
              setDeleteId(null);
              clearRowError();
            }}>Edit</button>
            {deleteId === entry.id
              ? <>
                <button className="danger-button" type="button" disabled={rowBusy || !online} onClick={() => { void remove(entry.id); }}>Confirm delete</button>
                <button className="secondary-button" type="button" disabled={rowBusy} onClick={() => { setDeleteId(null); clearRowError(); }}>Cancel</button>
              </>
              : <button className="danger-button" type="button" disabled={rowBusy} onClick={() => { setDeleteId(entry.id); setEdit(null); clearRowError(); }}>Delete</button>}
          </div>}
        </li>)}
      </ul>}
      {rowError && <div className="lift-row-error" role="alert">
        <p>{rowError}</p>{rowFailure && <button className="secondary-button" type="button" disabled={rowBusy || !online}
          onClick={() => { void (rowFailure.draft ? saveEdit(rowFailure.id, rowFailure.draft) : remove(rowFailure.id)); }}>Retry</button>}
      </div>}
      {recent.hasMore && <div className="lift-history-more">
        <button className="secondary-button" type="button" disabled={recent.loadingMore || recent.capped} onClick={recent.loadMore}>
          {recent.loadingMore ? 'Loading…' : 'Load more'}
        </button>
      </div>}
      {known.error && <div className="lift-history-error" role="alert">
        <p>Exercise names could not be loaded.</p><button className="secondary-button" type="button" onClick={known.reload}>Retry names</button>
      </div>}
    </section>
  </section>;
}
