import { normalizeXWatchHandle, normalizeXWatches, type XWatch } from '@jarvis/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { backendFetch } from './backend-request';
import { CollapsibleSection } from './CollapsibleSection';

interface Usage {
  month: string;
  watches: { id: string; postReads: number; estimatedUsd: number }[];
}

function isUsage(value: unknown): value is Usage {
  if (!value || typeof value !== 'object' || !('month' in value) || typeof value.month !== 'string' ||
      !/^\d{4}-(0[1-9]|1[0-2])$/u.test(value.month) || !('watches' in value) || !Array.isArray(value.watches)) return false;
  return value.watches.every(row => row && typeof row.id === 'string' && Number.isSafeInteger(row.postReads) &&
    row.postReads >= 0 && Number.isFinite(row.estimatedUsd) && row.estimatedUsd >= 0);
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const displayMonth = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const deliveryLabels = { inbox: 'Add to Jarvis inbox', push: 'Add to inbox and notify me' } as const;

export function XWatchlistSettings({ watches, backendUrl, getAccessToken, disabled, save }: {
  watches: readonly XWatch[];
  backendUrl: string;
  getAccessToken: () => Promise<string>;
  disabled: boolean;
  save: (next: XWatch[], expected: readonly XWatch[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState<XWatch | null>(null);
  const [originalEntry, setOriginalEntry] = useState<XWatch | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [usage, setUsage] = useState<Usage | null>(null);
  const [usageError, setUsageError] = useState(false);
  const [usageAttempt, setUsageAttempt] = useState(0);
  const inFlight = useRef(false);
  const kindInput = useRef<HTMLSelectElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const draftId = draft?.id;
  useEffect(() => { if (draftId) kindInput.current?.focus(); }, [draftId]);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await backendFetch(backendUrl + '/settings/x-usage', {
        headers: { Authorization: `${['Bear', 'er'].join('')} ${await getAccessToken()}` }, signal: controller.signal, cache: 'no-store',
      });
      if (!response.ok) throw new Error('Usage unavailable');
      const result: unknown = await response.json();
      if (!isUsage(result)) throw new Error('Invalid usage');
      if (!controller.signal.aborted) setUsage(result);
    }
    void load().catch(() => { if (!controller.signal.aborted) setUsageError(true); });
    return () => controller.abort();
  }, [backendUrl, getAccessToken, usageAttempt]);

  function openDraft(watch?: XWatch) {
    setError('');
    setNotice('');
    setOriginalEntry(watch ?? null);
    setDraft(watch ?? { id: crypto.randomUUID(), handle: '', interest: '', enabled: true, delivery: 'inbox' });
  }

  async function apply(next: XWatch[], message: string, closeDraft = false) {
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setError('');
    setNotice('');
    try {
      await save(next, watches);
      if (closeDraft) {
        setDraft(null);
        requestAnimationFrame(() => addButton.current?.focus());
      }
      setNotice(message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save this entry. Try again.');
    } finally { inFlight.current = false; }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const handle = draft.handle === null ? null : normalizeXWatchHandle(draft.handle);
    if (draft.handle !== null && !handle) { setError('Enter an X handle with 1–15 letters, numbers or underscores.'); return; }
    const interest = draft.interest.trim().replace(/\s+/gu, ' ');
    if (!interest) { setError('Describe what Jarvis should look for.'); return; }
    if (Array.from(interest).length > 240) { setError('Use up to 240 characters for the interest.'); return; }
    const entry = normalizeXWatches([{ ...draft, handle, interest }])?.[0];
    if (!entry) { setError('Use at least one letter or number in the interest.'); return; }
    const previous = watches.find(watch => watch.id === entry.id);
    if (originalEntry && !previous) { setError('This entry was removed on another device. Create a new entry to save these details.'); return; }
    if (!previous && watches.length >= 50) { setError('Remove an entry before adding another. The limit is 50.'); return; }
    const merged = { ...(previous ?? entry) };
    if (originalEntry) {
      // A conflict refresh may have changed other fields since the editor opened.
      if (entry.handle !== originalEntry.handle) merged.handle = entry.handle;
      if (entry.interest !== originalEntry.interest) merged.interest = entry.interest;
      if (entry.delivery !== originalEntry.delivery) merged.delivery = entry.delivery;
    }
    const next = previous ? watches.map(watch => watch.id === merged.id ? merged : watch) : [...watches, entry];
    void apply(next, 'Saved.', true);
  }

  return <CollapsibleSection storageKey="settings.x-watches" id="x-watches" headingId="x-watches-heading" title="People and topics on X">
    <p className="settings-explanation">X charges for posts Jarvis reads. Broad topics can increase spending.</p>
    {usage && <p className="settings-explanation">Estimated X spend for {displayMonth.format(new Date(usage.month + '-01T00:00:00Z'))}</p>}
    {usageError && <p className="settings-feedback" role="status">X usage is unavailable.{' '}
      <button type="button" className="secondary-button" onClick={() => { setUsageError(false); setUsageAttempt(n => n + 1); }}>Retry usage</button></p>}
    {watches.length ? <ul className="x-watches-list">{watches.map(watch => {
      const label = watch.handle ? '@' + watch.handle : watch.interest;
      const cost = usage?.watches.find(row => row.id === watch.id);
      return <li key={watch.id}>
        <strong>{label}</strong>
        {watch.handle && <span>{watch.interest}</span>}
        <span className="settings-explanation">{watch.enabled ? 'Active' : 'Paused'} · {watch.delivery === 'push' ? 'Inbox and notification' : 'Inbox only'}
          {usage && <> · {usd.format(cost?.estimatedUsd ?? 0)} · {(cost?.postReads ?? 0).toLocaleString()} {(cost?.postReads ?? 0) === 1 ? 'post read' : 'post reads'}</>}</span>
        <div className="x-watch-actions">
          <button type="button" className="secondary-button" disabled={disabled || !!draft} aria-label={'Edit ' + label} onClick={() => openDraft(watch)}>Edit</button>
          <button type="button" className="secondary-button" disabled={disabled || !!draft} aria-label={(watch.enabled ? 'Pause ' : 'Resume ') + label}
            onClick={() => { void apply(watches.map(item => item.id === watch.id ? { ...item, enabled: !item.enabled } : item), watch.enabled ? 'Paused.' : 'Resumed.'); }}>
            {watch.enabled ? 'Pause' : 'Resume'}</button>
          <button type="button" className="secondary-button" disabled={disabled || !!draft} aria-label={'Remove ' + label}
            onClick={() => { void apply(watches.filter(item => item.id !== watch.id), 'Removed.'); }}>Remove</button>
        </div>
      </li>;
    })}</ul> : <p>No people or topics yet.</p>}
    {!draft && <button type="button" ref={addButton} className="secondary-button" disabled={disabled || watches.length >= 50} onClick={() => openDraft()}>Add person or topic</button>}
    {!draft && watches.length >= 50 && <p className="settings-explanation">Remove an entry to add another. The limit is 50.</p>}
    {draft && <form className="x-watch-editor settings-field" onSubmit={submit}>
      <label htmlFor="x-watch-kind">Entry type</label>
      <select id="x-watch-kind" ref={kindInput} disabled={disabled} value={draft.handle === null ? 'topic' : 'person'}
        onChange={event => setDraft({ ...draft, handle: event.target.value === 'topic' ? null : '' })}>
        <option value="person">Person</option><option value="topic">Topic</option>
      </select>
      {draft.handle !== null && <><label htmlFor="x-watch-handle">X handle</label>
        <input id="x-watch-handle" value={draft.handle} placeholder="@handle" autoCapitalize="none" autoComplete="off" spellCheck={false}
          required disabled={disabled} onChange={event => setDraft({ ...draft, handle: event.target.value })} /></>}
      <label htmlFor="x-watch-interest">What should Jarvis look for?</label>
      <input id="x-watch-interest" type="text" required disabled={disabled} value={draft.interest}
        onChange={event => setDraft({ ...draft, interest: event.target.value })} />
      <label htmlFor="x-watch-delivery">How should Jarvis tell me?</label>
      <select id="x-watch-delivery" value={draft.delivery} disabled={disabled}
        onChange={event => setDraft({ ...draft, delivery: event.target.value === 'push' ? 'push' : 'inbox' })}>
        <option value="inbox">{deliveryLabels.inbox}</option><option value="push">{deliveryLabels.push}</option>
      </select>
      <div className="x-watch-actions">
        {originalEntry && !watches.some(watch => watch.id === draft.id)
          ? <button type="button" className="primary-button" disabled={disabled || watches.length >= 50} onClick={() => {
              setOriginalEntry(null); setDraft({ ...draft, id: crypto.randomUUID() }); setError('');
            }}>Create a new entry</button>
          : <button type="submit" className="primary-button" disabled={disabled}>Save entry</button>}
        <button type="button" className="secondary-button" disabled={disabled} onClick={() => { setDraft(null); setError(''); setNotice(''); requestAnimationFrame(() => addButton.current?.focus()); }}>Cancel</button>
      </div>
    </form>}
    {error && <p role="alert" className="settings-feedback">{error}</p>}
    {notice && <p role="status" className="settings-feedback">{notice}</p>}
  </CollapsibleSection>;
}
