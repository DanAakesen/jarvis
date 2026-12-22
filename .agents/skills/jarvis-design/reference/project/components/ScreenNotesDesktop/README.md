# Notes, desktop

Folders, the notes in the selected folder, and the open note.

- The folder list starts with Unsaved changes and Pinned, then the vault's folder tree, as today.
- The always-editable note and its tables (#2694) are not yet approved by Dan.
- The note is one always-editable document: headings, rich text, lists, links, tasks and tables show as they will read, and you type straight in. There is no Edit/Read or Markdown switch. A formatting toolbar sits above the footer (undo, redo, heading, bold, italic, strikethrough, code, lists, task, indent, quote, table, link).
- Tables are real tables. Hovering or focusing a row or column boundary shows a small + to insert exactly there; Tab and Shift+Tab move between cells and Tab in the last cell adds a row. A bar shows row and column actions while the cursor is in a table.
- Wiki-links open notes (Ctrl+click). Task lines show as tasks. Ticking one, or its row in "Tasks in this note", goes to the vault like the Tasks list (a repeating task continues, reopening removes only the done date), and the vault's change appears in the open note in place, so unsaved edits, the cursor and the undo steps stay. The list and the open-task count stay shown while a note has unsaved edits.
- Opening a note converts nothing. Only the blocks you edit are rewritten; the rest of the markdown (frontmatter, embeds, unknown syntax, escaped pipes) is written back byte for byte, and tables are saved in the pipe format the iPhone reads.
- Properties (the note's frontmatter) open from the footer.
- There are no tags or attachments panels.
