import { useEffect, useState } from "react";
import {useOnline} from "../ui/connectivity";
import type { Note } from "./useLibrary";

type Summary = { path: string; title: string; directory: string };
type NotePage = { notes: Summary[]; hasMore: boolean };
type ReadPage = (offset: number) => Promise<NotePage>;

export async function collectNotes(readPage: ReadPage, active: () => boolean, firstPage?: (notes:Note[])=>void) {
  const notes: Note[] = [];
  for (let offset = 0; active();) {
    const page = await readPage(offset);
    if (!active()) return [];
    for (const note of page.notes) {
      notes.push({ id: note.path, title: note.title, folder: note.directory, body: "", pinned: false });
    }
    if (!page.hasMore) break;
    if (!page.notes.length) throw new Error("The note index returned an empty intermediate page.");
    if(offset===0)firstPage?.([...notes]);
    offset += page.notes.length;
  }
  return notes;
}

type Results = { account: string; query: string; rows: Note[]; error: string };
export function useNoteSearch(account: string | null, text: string, revision=0) {
  const connected=useOnline();
  const query = connected?text.trim():"";
  const api = window.jarvisWindow;
  const [results, setResults] = useState<Results | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!api || !account || !query) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const rows = await collectNotes(offset => api.workspace<NotePage>("notes", { query, sort: "updated", offset, limit: 50 }), () => active);
        if (active) setResults({ account, query, rows, error: "" });
      } catch (reason) {
        if (active) setResults({ account, query, rows: [], error: reason instanceof Error ? reason.message : "Could not search notes." });
      }
    }, 220);
    return () => { active = false; window.clearTimeout(timer); };
  }, [api, account, query, attempt, revision]);
  const current = results?.account === account && results?.query === query ? results : null;
  return { connected, rows: current?.rows ?? [], pending: Boolean(api && account && query && !current), error: current?.error, retry: () => { setResults(null); retry(n => n + 1); } };
}
