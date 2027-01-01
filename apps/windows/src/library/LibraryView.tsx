import { NotesDesktop } from "./NotesDesktop";
import { TasksDesktop } from "./TasksDesktop";
import { WidgetNotes, WidgetTasks } from "./WidgetLibrary";
import type { Library } from "./useLibrary";
import "./library.css";
import type { Groceries } from "./useGroceries";

/** Notes in the full window, or the compact list of the widget. A note opened beside another page uses NoteDetail (SearchPane). */
export function NotesView({ library, full = false }: { library: Library; full?: boolean }) {
  return full ? <NotesDesktop library={library} /> : <WidgetNotes library={library} />;
}

/** Tasks in the full window, or the compact list of the widget. A task opened beside another page uses TaskDetail (SearchPane). */
export function TasksView({ library, groceries, showSource, full = false }: { full?: boolean; library: Library; groceries: Groceries; showSource: (id: string) => void }) {
  return full ? <TasksDesktop library={library} groceries={groceries} showSource={showSource} /> : <WidgetTasks library={library} groceries={groceries} showSource={showSource} />;
}
