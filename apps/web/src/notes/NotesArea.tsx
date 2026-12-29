import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useBlocker, useLocation, useSearchParams } from 'react-router-dom';
import type { AreaProps } from '../areas';
import { KnowledgeGraphView, KnowledgeNoteReader, KnowledgePill } from '../knowledge/KnowledgeGraphView';
import { connectedNotes, withoutFrontMatter, type KnowledgeGraph, type KnowledgeNode } from '../knowledge/knowledge-data';
import { StateMessage } from '../StateMessage';
import { MarkdownContent } from '../MarkdownContent';
import { Modal } from '../Modal';
import { NavigationGuardContext } from '../page-navigation';
import { createNotesClient, maxNoteBytes, newNotePath, noteTitleFromPath, NoteConflict, NoteSaveUnverified, safeNotePath, validNoteText } from './notes-data';
import { NoteFolderPicker } from './NoteFolderPicker';
import { NotesTree } from './NotesTree';
import { ShellIcon } from '../ShellIcon';
import { TasksPanel } from '../tasks/TasksPanel';
import { formatDateTime } from '../format/date-time';
import './NotesArea.css';

interface Editor {
  path: string;
  title: string;
  draft: string;
  original: string;
  sha: string | null;
  created: boolean;
  revisionMissing?: boolean;
}
const message = (error: unknown) => error instanceof Error ? error.message : 'Notes could not be loaded. Try again.';
// The task list lives in the address (tasks, q), so opening or closing it never counts as leaving a note draft.
const withoutTaskParams = (search: string) => {
  const params = new URLSearchParams(search);
  params.delete('tasks'); params.delete('q');
  return params.toString();
};

export function NotesArea({ backendUrl, getAccessToken, accountKey, accountToken = getAccessToken }: AreaProps) {
  const id = useId();
  const client = useMemo(() => backendUrl ? createNotesClient(backendUrl, getAccessToken) : null, [backendUrl, getAccessToken]);
  const [reload, setReload] = useState(0);
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [opening, setOpening] = useState(false);
  const [openingTitle, setOpeningTitle] = useState('Note');
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const openedQueryNote = useRef<string | null>(null);
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const tasksOpen = searchParams.has('tasks');
  const tasksQuery = (searchParams.get('q') ?? '').slice(0, 200);
  const tasksToggle = useRef<HTMLButtonElement>(null);
  const treeToggle = useRef<HTMLButtonElement>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  const [seenTasksOpen, setSeenTasksOpen] = useState(tasksOpen);
  const alive = useRef(true);
  const editorInput = useRef<HTMLTextAreaElement>(null);
  const popup = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [preview, setPreview] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [commitUrl, setCommitUrl] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<NoteConflict | null>(null);
  const [compare, setCompare] = useState(false);
  const [newFolder, setNewFolder] = useState('');
  const [draftNumber, setDraftNumber] = useState(0);
  const [folderUpdatedAt, setFolderUpdatedAt] = useState<string | null>(null);
  const [pendingChange, setPendingChange] = useState<(() => void) | null>(null);
  const dirty = !!editor && (editor.created ? !!editor.title || editor.draft !== '' : editor.draft !== editor.original);
  const guardRef = useContext(NavigationGuardContext);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (dirty || saving) && (currentLocation.pathname !== nextLocation.pathname
      || withoutTaskParams(currentLocation.search) !== withoutTaskParams(nextLocation.search)));
  const bytes = editor ? new TextEncoder().encode(editor.draft).length : 0;
  const invalidContent = !!editor && !validNoteText(editor.draft);
  const editorPath = editor?.path;
  const focusKey = editor?.created ? `new-${draftNumber}` : editorPath;
  const selectedNode = graph?.nodes.find(node => node.path === editorPath);
  const neighbours = useMemo(() => connectedNotes(graph, selectedNode?.id ?? null), [graph, selectedNode?.id]);

  useLayoutEffect(() => {
    if (!guardRef) return;
    guardRef.current = dirty || saving;
    return () => { guardRef.current = false; };
  }, [guardRef, dirty, saving]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; readController.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!dirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, saving]);
  useEffect(() => {
    if (focusKey && !opening) {
      if (preview) popup.current?.querySelector<HTMLElement>('.notes-preview')?.focus();
      else {
        editorInput.current?.focus();
        if (editor?.created) editorInput.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
      }
    }
  }, [focusKey, opening, preview, editor?.created]);

  const loadFolders = useCallback(async (signal: AbortSignal) => {
    if (!client) throw new Error('Connect to Jarvis to load vault folders.');
    const tree = await client.tree(signal);
    if (!signal.aborted) setFolderUpdatedAt(tree.updatedAt);
    return tree;
  }, [client]);

  const loadTree = useCallback(async (signal: AbortSignal) => {
    if (!client) throw new Error('Connect to Jarvis to load vault notes.');
    return client.tree(signal);
  }, [client]);
  const loadDirectory = useCallback(async (directory: string, offset: number, signal: AbortSignal) => {
    if (!client) throw new Error('Connect to Jarvis to load vault notes.');
    return client.listDirectory(directory, offset, signal);
  }, [client]);
  // The tree and the task list share the left of the map, so only one is open at a time.
  if (seenTasksOpen !== tasksOpen) {
    setSeenTasksOpen(tasksOpen);
    if (tasksOpen) setTreeOpen(false);
  }

  const change = (action: () => void) => {
    if (saving) return;
    if (dirty) setPendingChange(() => action);
    else action();
  };
  const openNote = useCallback(async (notePath: string, noteTitle: string, showPreview = true) => {
    if (!client) return;
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    setOpening(true); setOpeningTitle(noteTitle); setError(''); setFeedback(''); setCommitUrl(''); setConflict(null); setCompare(false);
    try {
      const note = await client.read(notePath, controller.signal);
      if (controller.signal.aborted) return;
      setEditor({ path: note.path, title: noteTitle, draft: note.content, original: note.content, sha: note.sha, created: false });
      setPreview(showPreview);
    } catch (cause) {
      if (!controller.signal.aborted) setError(message(cause));
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }, [client]);
  const queryNote = new URLSearchParams(location.search).get('note');
  useEffect(() => {
    if (!queryNote) { openedQueryNote.current = null; return; }
    if (!client || openedQueryNote.current === queryNote) return;
    const timer = window.setTimeout(() => {
      if (openedQueryNote.current === queryNote) return;
      openedQueryNote.current = queryNote;
      void openNote(queryNote, noteTitleFromPath(queryNote));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [client, openNote, queryNote]);
  const save = async () => {
    if (!client || !editor || savePending.current || !dirty || editor.revisionMissing || conflict) return;
    if (!safeNotePath(editor.path)) { setError('Give your note a title with letters or numbers and a short, safe location before saving.'); return; }
    savePending.current = true; setSaving(true); setError(''); setFeedback('');
    const current = editor;
    try {
      const written = await client.save(current.path, current.draft, current.sha);
      if (!alive.current) return;
      setCommitUrl(written.url);
      // A write returns the commit SHA, not the Contents SHA needed for the next edit.
      setEditor({ ...current, original: current.draft, created: false, revisionMissing: true });
      setFeedback('Saved. Refreshing the note revision…');
      try {
        const controller = new AbortController();
        readController.current = controller;
        const latest = await client.read(current.path, controller.signal);
        if (!alive.current) return;
        if (latest.content !== current.draft) {
          setConflict(new NoteConflict(latest.sha, latest.content));
          setFeedback('');
        } else {
          setEditor({ ...current, original: current.draft, sha: latest.sha, created: false });
          setFeedback('Saved to your vault.');
        }
      } catch (cause) {
        if (alive.current) { setFeedback('Saved to your vault.'); setError(`The latest revision could not be loaded. Reload before editing again. ${message(cause)}`); }
      }
      setReload(value => value + 1);
    } catch (cause) {
      if (!alive.current) return;
      if (cause instanceof NoteConflict) { setConflict(cause); setCompare(false); }
      else {
        if (cause instanceof NoteSaveUnverified) setEditor({ ...current, revisionMissing: true });
        setError(message(cause));
      }
    } finally {
      savePending.current = false;
      if (alive.current) setSaving(false);
    }
  };
  const clearEditor = () => {
    readController.current?.abort(); setOpening(false);
    setEditor(null); setConflict(null); setCompare(false); setError(''); setFeedback(''); setCommitUrl('');
    if (returnFocus.current?.isConnected) returnFocus.current.focus();
  };
  const openGraphNote = (node: KnowledgeNode, currentGraph: KnowledgeGraph) => {
    if (node.path === editor?.path && !opening) return;
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    change(() => {
      if (!editor) returnFocus.current = origin;
      setGraph(currentGraph);
      void openNote(node.path, node.title);
    });
  };
  // Opening pushes an entry so Back closes the list; changing its search or closing it replaces the entry.
  const setTasks = (open: boolean, query = '') => {
    const next = new URLSearchParams(searchParams);
    next.delete('tasks'); next.delete('q');
    if (open) { next.set('tasks', '1'); if (query) next.set('q', query.slice(0, 200)); }
    setSearchParams(next, { replace: !open || tasksOpen });
  };
  const toggleTasks = () => setTasks(!tasksOpen);
  const showTasks = (query: string) => setTasks(true, query);
  const closeTasks = () => {
    setTasks(false);
    tasksToggle.current?.focus();
  };
  const openTaskNote = (path: string) => {
    if (path === editor?.path && !opening) return;
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // On a narrow screen the note sheet would sit on top of the task list, so the list steps aside.
    const narrow = window.matchMedia?.('(max-width: 900px)').matches ?? false;
    change(() => {
      if (!editor) returnFocus.current = narrow ? tasksToggle.current : origin;
      if (narrow) setTasks(false);
      void openNote(path, noteTitleFromPath(path));
    });
  };
  const toggleTree = () => {
    if (treeOpen) { setTreeOpen(false); return; }
    // On a phone the note sheet and the tree share the bottom dock, so the tree replaces an open note (after the draft guard).
    const phone = window.matchMedia?.('(max-width: 700px)').matches ?? false;
    const show = () => {
      if (tasksOpen) setTasks(false);
      if (phone && (editor || opening)) { returnFocus.current = null; clearEditor(); }
      setTreeOpen(true);
    };
    if (phone && editor) change(show); else show();
  };
  const closeTree = () => {
    setTreeOpen(false);
    treeToggle.current?.focus();
  };
  const openTreeNote = (path: string, title: string) => {
    if (path === editor?.path && !opening) return;
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const narrow = window.matchMedia?.('(max-width: 900px)').matches ?? false;
    change(() => {
      if (!editor) returnFocus.current = narrow ? treeToggle.current : origin;
      if (narrow) setTreeOpen(false);
      void openNote(path, title);
    });
  };
  const discard = () => {
    const action = pendingChange;
    setPendingChange(null);
    if (blocker.state === 'blocked') blocker.proceed();
    else action?.();
  };

  return (
    <div className="area knowledge-page notes-page">
      <h1 className="visually-hidden">Notes</h1>
      <KnowledgeGraphView backendUrl={backendUrl} getAccessToken={getAccessToken}
        onOpenNote={openGraphNote} {...(editorPath ? { selectedPath: editorPath } : {})} refreshKey={reload}
        showTaskMatches onShowTasks={showTasks}
        searchAction={<button className="notes-create-button" type="button" disabled={!client || saving}
          aria-label="Create new" title="Create new note"
          onClick={() => {
            const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            change(() => {
              if (!editor) returnFocus.current = origin;
              const folder = editor?.path.includes('/') ? editor.path.slice(0, editor.path.lastIndexOf('/')) : '';
              readController.current?.abort(); setOpening(false); setNewFolder(folder); setFolderUpdatedAt(null);
              setEditor({ path: '', title: '', draft: '', original: '', sha: null, created: true });
              setDraftNumber(value => value + 1); setPreview(false); setError(''); setFeedback(''); setCommitUrl(''); setConflict(null); setCompare(false);
            });
          }}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg></button>}>
        <div className="notes-toolbar">
          <button className="notes-tasks-toggle luminous-glass" type="button" ref={tasksToggle} data-open={tasksOpen || undefined}
            aria-controls={tasksOpen ? `${id}-tasks` : undefined} onClick={toggleTasks}>
            <ShellIcon name="tasks" /><span className="notes-tasks-toggle-label">{tasksOpen ? 'Hide tasks' : 'Show tasks'}</span>
          </button>
          <button className="notes-tree-toggle luminous-glass" type="button" ref={treeToggle} data-open={treeOpen || undefined} disabled={!client}
            aria-expanded={treeOpen} aria-controls={treeOpen ? `${id}-tree` : undefined}
            aria-label={treeOpen ? 'Hide notes tree' : 'Show notes tree'} title={treeOpen ? 'Hide notes tree' : 'Show notes tree'} onClick={toggleTree}>
            <ShellIcon name="notes_tree" />
          </button>
        </div>
        {/* The task panel holds unsaved and unconfirmed tasks, so it belongs to one account. */}
        {tasksOpen && <TasksPanel key={`${accountKey} ${location.key}`} id={`${id}-tasks`} backendUrl={backendUrl} getAccessToken={accountToken}
          accountKey={accountKey}
          initialQuery={tasksQuery} onOpenNote={openTaskNote} onClose={closeTasks} />}
        {treeOpen && client && <NotesTree id={`${id}-tree`} loadTree={loadTree} loadNotes={loadDirectory}
          {...(editorPath ? { selectedPath: editorPath } : {})} refreshKey={reload} onOpenNote={openTreeNote} onClose={closeTree} />}
        {(editor || opening || error) && createPortal(<aside ref={popup} className={`knowledge-note luminous-glass notes-popup${editor?.created ? ' notes-popup-creating' : ''}`} role="dialog"
          aria-labelledby={`${id}-note`} aria-busy={saving || opening} onKeyDown={event => {
            if (event.key === 'Escape' && !pendingChange && blocker.state !== 'blocked') { event.preventDefault(); change(clearEditor); }
          }}>
          <header className="knowledge-note-heading">
            <h3 id={`${id}-note`} title={editor?.created ? 'New note' : editor?.title ?? openingTitle}>
              <span className="knowledge-note-title">{editor?.created ? 'New note' : editor?.title ?? openingTitle}</span>
            </h3>
            {editor?.created && folderUpdatedAt && <p className="notes-folder-updated">Vault folders. Updated <time dateTime={folderUpdatedAt}>{formatDateTime(folderUpdatedAt)}</time>.</p>}
            <button className="modal-close" type="button" disabled={saving} aria-label={`Close ${editor?.created ? 'New note' : editor?.title ?? openingTitle}`}
              onClick={() => change(clearEditor)}>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </button>
          </header>
          <KnowledgeNoteReader>
            <div className={editor?.created ? 'notes-draft-layout' : undefined}>
            {editor?.created && <NoteFolderPicker key={draftNumber} value={newFolder} loadFolders={loadFolders}
              disabled={saving || editor.revisionMissing || !!conflict} onChange={folder => {
                setNewFolder(folder); setEditor({ ...editor, path: newNotePath(folder, editor.title) }); setError('');
              }} />}
            <div className="notes-editor">
              {opening ? <StateMessage variant="loading" message="Opening note." /> : editor ? (
                <>
                  {editor.created && <label className="notes-title-label" htmlFor={`${id}-title`}>Title
                    <input id={`${id}-title`} className="form-control" placeholder="Note title" value={editor.title} maxLength={160}
                      disabled={saving || editor.revisionMissing || !!conflict} onChange={event => {
                        setEditor({ ...editor, title: event.target.value, path: newNotePath(newFolder, event.target.value) }); setError(''); setFeedback('');
                      }} />
                  </label>}
                  {!editor.created && <p className="knowledge-note-meta">{`${editor.path.includes('/') ? editor.path.split('/')[0] : 'Vault root'} · ${editor.path}`}</p>}
                  {editor.created && editor.title && !safeNotePath(editor.path) && <p role="alert">Use a shorter location or a title with letters or numbers for the file name.</p>}
                  <div className="notes-editor-actions">
                    <button className="secondary-button" type="button" aria-pressed={preview} onClick={() => setPreview(value => !value)}>{preview ? 'Edit Markdown' : 'Preview'}</button>
                    <button className="primary-button" type="button" disabled={saving || !dirty || !safeNotePath(editor.path) || !editor.draft.trim() || bytes > maxNoteBytes || invalidContent || !!conflict || editor.revisionMissing}
                      onClick={() => { void save(); }}>{saving ? 'Saving…' : 'Save'}</button>
                    <span className="notes-dirty" role="status">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : editor.created ? 'New draft' : 'Saved'}</span>
                  </div>
                  {bytes > maxNoteBytes && <p role="alert">This note exceeds 256 KiB. Shorten it before saving.</p>}
                  {invalidContent && <p role="alert">Remove invalid text or null characters before saving.</p>}
                  {!editor.created && !editor.draft.trim() && <p>A note needs some content before it can be saved.</p>}
                  {preview ? <div className="notes-preview" role="region" aria-label="Markdown preview" tabIndex={0}><MarkdownContent source={withoutFrontMatter(editor.draft)} /></div> :
                    <label className="notes-source-label" htmlFor={`${id}-content`}>Markdown
                      <textarea ref={editorInput} id={`${id}-content`} value={editor.draft} placeholder={editor.created ? 'Start writing…' : undefined} spellCheck={false} readOnly={saving || editor.revisionMissing}
                        onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); } }}
                        onChange={event => { setEditor({ ...editor, draft: event.target.value }); setFeedback(''); }} />
                    </label>}
                  {editor.revisionMissing && !conflict && <button type="button" className="secondary-button" disabled={saving}
                    onClick={() => change(() => { void openNote(editor.path, editor.title, preview); })}>Reload latest note</button>}
                </>
              ) : null}
              {error && <p role="alert">{error}</p>}
              {feedback && <p role="status">{feedback}</p>}
              {commitUrl && <a href={commitUrl} target="_blank" rel="noopener noreferrer">View saved commit on GitHub</a>}
              {conflict && editor && <div className="notes-conflict" role="alert">
                <p>{conflict.message}</p>
                <div className="notes-editor-actions">
                  <button className="secondary-button" type="button" onClick={() => change(() => { void openNote(editor.path, editor.title, preview); })}>Reload latest note</button>
                  <button className="secondary-button" type="button" onClick={() => setCompare(value => !value)} aria-expanded={compare}>Compare versions</button>
                </div>
                {compare && <div className="notes-comparison">
                  <section><h3>Your draft</h3><pre>{editor.draft}</pre></section>
                  <section><h3>Latest in vault</h3><pre>{conflict.content ?? 'The latest content is unavailable. Reload the note.'}</pre></section>
                  {conflict.currentSha && conflict.content !== null && <button type="button" className="secondary-button" onClick={() => {
                    const latestContent = conflict.content;
                    if (latestContent === null || !conflict.currentSha) return;
                    setEditor({ ...editor, sha: conflict.currentSha, original: latestContent, created: false, revisionMissing: false });
                    setConflict(null); setCompare(false); setFeedback('Your draft is kept. Review it and Save to update the latest revision.');
                  }}>Keep my draft on latest revision</button>}
                </div>}
              </div>}
              {neighbours.length > 0 && graph && <section>
                <h4 className="knowledge-note-subheading">Connected notes</h4>
                <ul className="knowledge-neighbours">{neighbours.map(node => <li key={node.id}>
                  <button className="ghost-button knowledge-neighbour" type="button" data-folder={node.folder} disabled={saving} onClick={() => openGraphNote(node, graph)}>
                    <span className="knowledge-result-title">{node.title}</span><KnowledgePill folder={node.folder} />
                  </button>
                </li>)}</ul>
              </section>}
            </div>
            </div>
          </KnowledgeNoteReader>
        </aside>, document.body)}
      </KnowledgeGraphView>
      {(pendingChange || blocker.state === 'blocked') && <Modal title={saving ? 'Save in progress' : dirty ? 'Unsaved changes' : 'Continue navigation'} titleId={`${id}-guard`}
        busy={saving} onClose={() => { setPendingChange(null); if (blocker.state === 'blocked') blocker.reset(); }}
        footer={<div className="notes-editor-actions button-group">
          <button className="secondary-button" type="button" disabled={saving} onClick={() => { setPendingChange(null); if (blocker.state === 'blocked') blocker.reset(); }}>Keep editing</button>
          <button className="secondary-button" type="button" disabled={saving} onClick={discard}>{dirty ? 'Discard changes and continue' : 'Continue'}</button>
        </div>}>
        <p>{saving ? 'Wait for the save result before leaving this note.' : dirty ? 'Your changes have not been saved to the vault.' : 'Your note was saved. Continue to the page you selected?'}</p>
      </Modal>}
    </div>
  );
}
