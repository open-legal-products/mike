# DOCX editor

`DocxView` uses EigenPal for the assistant document panel, IDE document viewer,
document side panels, the tabular review's source pane, and skill add-on asset
previews. There is no rendering-engine selector. Every `.docx` opens from its
own bytes: uploads and generated files are not converted to PDF, and a PDF
rendition an older upload kept is ignored. Only legacy binary `.doc` files,
which EigenPal cannot read, still get a LibreOffice PDF and open in `PdfView`. The formatting
toolbar starts hidden in the assistant side panel and visible in the IDE.
The title-row **Edit** button controls editing and toolbar visibility in both
surfaces, with darker text while active. When off, EigenPal enforces read-only
mode: typing, pasting, formatting, and native review mutations are locked.
The assistant starts locked; the IDE starts with Edit active for users who may
replace that document version. The document detail API supplies `can_edit` and
`can_delete` using the same rules as the write endpoints. Viewers fail closed
while permissions load, and shared-chat readers cannot enable editing. Resolved
rights stay cached per document while tabs change; disabling access clears them.
Project tabs and viewers share the same permission lookup. Toggling keeps
the mounted editor, unsaved changes, and undo history. Each panel retains its
choice when switching tabs or annotations. While Edit is active, EigenPal's
native mode picker offers Viewing, Editing, and Suggesting modes.
The assistant side panel and IDE viewer share a compact file title row with
12px regular text, a 14px icon, Download, and plain-text autosave status. Both
surfaces share `DocumentContent`: the title row, loading and error states, and
the file-type viewer. Both retain each tab's citation/edit highlight and support
case-law sources and spreadsheet cell citations. Title actions collapse to
icons below 600px.
Citations and proposed edits are read in the chat; the panel highlights the
cited passage or change and scrolls to it, again each time it is opened from the
chat. A bubble above the highlight (`HighlightBubble`, also used by the tabular
review) steps to the previous or next citation, or pending change, of the same
answer, in any document, and clears the highlight; on a change it also accepts
or rejects it, then moves to the next pending one. It is drawn over the canvas
and follows the painted marks by frame, hides while they are scrolled away, and
docks at the bottom when a quote has no mark. A change is found by every
revision id it carries (`docxEditElements`), since the first can sit on a
paragraph mark or a formatting change rather than on its words. Accepting saves
the reader's own edits first and reloads the file after. Pressing an active citation in the chat
also clears its highlight.
DOCX uses EigenPal's native selection geometry; PDFs and legal
sources mark the quote, and spreadsheets focus the cell. Off-screen tracked
edits are revealed through the editor's review model by OOXML revision ID, so
repeated wording on earlier pages cannot redirect navigation to an unrelated
passage.

Each document has one tab. The flat version-and-chevron control in its title
row opens a version menu when multiple non-deleted versions exist; a single
version stays a plain label. Choosing an entry replaces that tab's preview without
changing the server's active version. Switching versions clears the previous
version's citation/edit highlight. The control waits for pending DOCX autosaves
before allowing a switch. The shared tab bar supports inline rename, context
actions, keyboard navigation and reordering. DOCX retains its native formatting toolbar.
The document side-panel canvas has no title bar. Tabs have a transparent strip and inactive tabs, with
a rounded, light-grey active tab. Right-click a viewer or assistant document tab for the
explorer’s Add to chat, Download, Rename, and Delete file actions. Rename
edits the tab label in place (Enter or blur to save, Escape to cancel).

`DocxView` accepts `defaultMode` (view-only when omitted). The assistant document
panel, IDE viewer, and document side panel set `defaultMode="edit"`. This is an
initial mode: parent rerenders do not override the reader's native toolbar
choice while Edit is active. Turning Edit off overrides it with read-only mode;
turning it on returns to the initial mode. Opening another document or version
creates a new editor.

Open **… → Navigation pane** to show or hide the document outline and search.
The action shares EigenPal's overflow menu; a More menu remains available when
all formatting controls fit. The navigation pane has a 12px left inset.

Edits autosave to the open stored version after a short pause (1.5 seconds).
Closing a tab/panel or switching its version waits for pending saves. If saving
fails, the viewer stays mounted and asks whether to keep editing or discard
unsaved changes. Conflicts require downloading a copy or explicitly discarding;
closing does not retry a known conflict. Browser unload still warns about dirty
or in-flight edits.

Project file deletion asks for confirmation, including discarding unsaved edits,
and checks the document's current delete permission again before the request.
Cancellation or failure preserves the viewer and draft. Successful deletion
disables that viewer's pending/unmount autosave before removing its tab.

Tracked-change accept/reject uploads to a new storage object, then conditionally
swaps the version's path, hash, size and PDF rendition in one database update.
A competing editor save or review action receives a conflict instead of losing
either writer's content. The lifecycle cleanup retires the old objects.
Tracked edits and review decisions use that same save path. Autosave does not
generate a PDF; it invalidates the previous PDF rendition. Content hashes protect
against overwriting another editor's newer file. **Download** exports the live
document, and **Ctrl/Cmd+S** requests an immediate save. Standalone previews using
`displayUrl`, including the catalog story, only export locally. Native mode
switching preserves edits. A fresh server snapshot replaces a clean editor and
resets its save baseline; pending edits, in-flight saves, and refreshes of the
editor's own saved bytes retain the current editor and undo history. Reads that
span a local edit or save cannot replace it with stale content. Reloading with unsaved edits triggers a leave-page
warning. Existing Mike edit cards still resolve through the backend.

## Version and behavior

`@docx-editor.dev/react`, `@docx-editor.dev/core`, and
`@docx-editor.dev/fonts` are pinned to **2.37.0**, and the backend pins
`@docx-editor.dev/core` to the same exact release (see "Assistant edits"
below; a backend test fails if the two drift apart). The editor uses packaged,
metric-compatible fonts and fits the page width to the panel. Rendering happens
in the browser; the existing authenticated document fetch and shared byte cache
supply the file. The editor is loaded lazily. Failed font loads show a dismissible warning while
keeping the document and unsaved edits available; parse/load failures remain
fatal.

This installation uses only EigenPal's open-source packages. Mike registers
`docxReviewModule` through the public `EditorModule` contract. It composes
`collectReviewItems` and `revisionItemsOf` exported by the Apache-2.0 core's
`/store` entry point; the paragraph callback includes only decisions wholly
inside that paragraph. No commercial package was inspected, copied, installed,
or imported for this implementation, and no dependency files are patched.

Choose **Suggesting** in the native mode menu to record edits as DOCX revisions.
New edits use the signed-in profile's display name (email, then user ID, as
fallbacks). Standalone previews can supply an explicit `author`; without an
author, the core keeps suggesting unavailable. Existing revision authors and
dates remain intact. The core owns edit semantics, protection checks, history,
and WordprocessingML serialization, including `w:ins` and `w:del`.

The native **Comments** button shows or hides a comments column docked to the
right of the document viewport, mirroring the navigation pane on the left. The
column lists comment threads as bubbles in document order and scrolls
independently of the pages; the thread for the comment selected in the document
is scrolled into view. The page refits to the remaining width, and narrow views
can scroll horizontally. There is no tracked-changes panel. Suggesting and
inline revision markup remain available.

The review components read the mutable editor facade during render, so they opt
out of React Compiler with `"use no memo"`; otherwise pane toggles and comment
edits would render stale cached values.

To add a comment, select document text and choose **New comment** in the toolbar.
The composer opens directly below the selected passage and scrolls with it; if
the selection is not painted (a virtualized page), it opens beside the toolbar
button instead. Mike retains that selection while the composer has focus and uses the signed-in
author. The composer uses a flat grey field without a selected-text preview. **Add comment** (or
Cmd/Ctrl+Enter) writes through the public core's `addComment`; its
document-change event feeds the existing autosave pipeline without PDF
conversion. A failed write retains the draft, and changing the selection
prevents posting to a different passage. Cancel or dismissing the popup releases
the retained selection. Comment text is rendered as plain text. Viewing mode and
missing authors disable creation.

Each bubble shows its author with a **⋯** menu (Edit, Delete) on every comment
and reply, and ends with a **Reply** button. Clicking a bubble scrolls the
document to its comment. Right-clicking a bubble opens Reply, Edit and Delete.
Right-clicking a comment highlight in the document opens **View comment**, which
opens the column and focuses that bubble, and Delete. Highlights carry no comment identity, so
Mike waits for the engine to activate the comment under the pressed caret and
only opens the menu when the pointer lies on that active highlight. Right-click
tracked text to accept or reject that exact revision decision; matching uses
revision ID, author, date, and document part rather than the caret or text.
These actions use the public core review commands, preserving undo and
triggering the existing autosave. Unsupported or read-only actions are
disabled. Failed replies and edits retain the draft.

The public core cannot change a comment's text, so **Edit** writes a replacement
(same anchor, author and resolved state) and then deletes the original. It is
offered only for the signed-in author's own comment with nothing after it in its
thread — a root comment without replies or the last reply — so other
participants' dates and thread order are never rewritten. The edited comment
takes a new date.
Resolving comment threads is not implemented.

This is not a claim of full Word review or rendering parity. Edit operations and
revision kinds remain bounded by the installed core's capabilities; substituted
fonts and unsupported formatting can change line breaks and pagination. Keep
the review tests when upgrading the editor packages, since this integration
depends on their public module and store exports.

Mike's citation highlights use the native search and reveal API for off-screen
text. Tracked changes activate the matching native review item by revision ID.
EigenPal owns the revision highlight, scrolling, and repainting. If the insertion
and deletion belong to separate review items, a native text selection spans both
parts, including the unchanged text between them. Dismissing Mike's edit card
clears its highlight while preserving a subsequent user selection or activation.

## Assistant edits

The assistant's `edit_document` tool and playbook reviews write to a stored
`.docx` through `backend/src/lib/docxEditEngine.ts`, which runs the editor's
own engine headlessly (`createServerAutomationHost` from the Apache-2.0
`@docx-editor.dev/core/automation`; no commercial package). One call can mix
four kinds of edit, each recorded as an ordinary Word revision under the
signed-in user's name:

| Kind | Tool list | What the file gets |
| --- | --- | --- |
| Substitution | `edits` | `w:del` / `w:ins` around the changed characters. |
| New paragraph | `insert_paragraphs` | A tracked paragraph beside its anchor, with the anchor's formatting and list level, or those of the paragraph named in `format_like`. Paragraphs inserted one after another, such as a heading and its body text, are one insertion. |
| Removed paragraph | `delete_paragraphs` | The paragraph's words and its mark as tracked deletions. Consecutive paragraphs are one deletion. |
| Font change | `format_text` | `w:rPrChange` for family, size, bold, italic and underline. |

Because a new paragraph joins its anchor's list and a removed one loses its
mark, automatic numbering follows in Word and in the editor: a clause placed
after clause 1 is clause 2 and the rest move down. A deleted clause keeps its
number while the deletion is pending, as in Word's All Markup view, and the
numbers close up when it is accepted. Numbers typed as text are not automatic
and still have to be edited as text.

A new paragraph is a copy of the one it is created beside. That is right for
a clause among clauses and wrong for body text under a new heading, so
`format_like` names another paragraph to match: its style, spacing, indents,
list membership and font are written onto the new one. Such a paragraph is
created before the paragraph that follows it, where it carries its own mark
and the restyling is part of its insertion instead of further revisions.
Entries bound for the same place appear in the order the model wrote them. A
face or size the model paragraph only inherits cannot be read back, so the
copy keeps its own there.

Edits are still located in the text `read_document` returns (the accepted view
`readDocxParagraphTexts` builds), so what the model quotes is what is matched.
`alignViewToModel` then translates that position to the engine's offsets, which
also count tabs, line breaks, hyperlink text, pending deletions and one
placeholder per field. Link text and pending deletions are whole stretches of
words the view omits, so the engine is asked where they are and they are left
out of the comparison: ordinary text that repeats a link's words is edited
where it stands, not in the link. An `anchor` or `format_like` only has to
match one paragraph, however often it occurs inside it.

The engine keeps separate decisions separate, which has two visible effects:

- An edit that touches a pending tracked change, in the same paragraph or at
  the start of the next one, is refused with a message for the model to pass
  on. A substitution over a pending insertion or deletion first accepts it,
  as the XML rewriter always did.
- Two inline edits in one call may not touch each other; the second is
  reported back so the model can combine them. A paragraph inserted after a
  paragraph whose end is also edited uses its next neighbour in the same
  container, copying the requested paragraph's look, to keep the decisions
  independent. For an ordinary insertion without `format_like`, this rerouting
  requires matching uniform source font and paragraph properties (list membership
  and level are restored separately). Inherited, mixed, or otherwise differing
  source properties that cannot be proven safe are conservatively refused. A
  successful same-call font edit of the copy neighbour must also be an identical
  whole-paragraph write on the anchor; partial or differing writes are refused.
  The earlier safe edits remain, with no insertion card, bytes, or replay step.
  Explicit `format_like` retains its existing best-effort semantics.
  If there is no safe neighbour (for example, at the end of a table cell), the
  insertion is refused. If saved revision IDs are missing or shared between
  cards, the whole call is refused without publishing its bytes or replay.
  A pending card with no revision ID cannot be marked accepted or rejected.

A package the engine will not open, or whose paragraphs do not line up with
the accepted view, falls back to the XML rewriter in
`backend/src/lib/docxTrackedChanges.ts`, which supports substitutions only.
`resolveDocxRevisions` accepts or rejects a card's change as a whole decision
(a paragraph's words and mark, or both halves of a substitution) and falls
back the same way.

### Undo in an open editor

Every write the engine makes is logged as a step addressed by paragraph
position and engine offset (`DocEditReplay` in `@mike/contracts`). The
`doc_edited` stream event carries those steps, with the SHA-256 of the bytes
they were made against and of the result; they are never stored with the
message. `assistantTurnStream` offers them to any open editor of that document
(`frontend/src/app/lib/docxLiveEdit.ts`), and `DocxView` takes the offer when
all of these hold:

- the viewer may save (`canEdit`, not a standalone preview) and is ready;
- nothing of the reader's is unsaved, saving or in conflict;
- the bytes it opened or last saved hash to the edit's base.

`replayDocEdit` then runs the steps against the live session through
`createBrowserAutomationHost`, as one history group, and checks the result:
the body must read exactly as the server's does and every revision id the
chat's cards name must exist. The edit is then one more entry in the reader's
undo history, so **Ctrl/Cmd+Z** takes the whole call back and the change
autosaves like any other. The view adopts the new version as its save target
without remounting, and announces it (`onDocEditAdopted`) so the assistant
panel and the project page move that document's tab to the new version: the
title row shows it, and a later refresh reads the file the editor matches
instead of the one it was opened on. A tab that is later pointed back at the
version the editor was opened on gets a fresh editor over that version's file.

If any check fails the edit is undone and the viewer behaves as before: it
shows the server's file when its tab moves to the new version, with a fresh
undo history. A viewer with Edit off takes the replay too (its read-only mode
is lifted for the length of the replay), so the history is there when Edit is
turned on. Accepting or rejecting from a chat card or the highlight bubble
still rewrites the file on the server and reloads it; right-click
accept/reject in the document stays in the editor's history.

That right-click menu (`DocxReviewActions`) decides a change in a viewer with
Edit off as well: the lock is the reader's guard against typing by accident,
so the renderer lifts it for the one action (`whileEditable`), as it does for a
replay. A reader who may not edit (`readOnly`) gets no such lift. `DocxView`
saves the decision at once and then announces the revision ids it removed
(`onDocRevisionsResolved`); `EditCardsSection` resolves any pending card that
carries one of them. Only a change to the body is announced by id: an id is
unique within its part alone, and a header's could name a body card's change.
The stored file no longer holds the change by then, so
the server only records the card's status and the editor, which already
matches that file, is not reloaded. Undoing the decision afterwards brings the
change back in the document but does not reopen its card.

### List numbers

EigenPal marks the words and paragraph mark of an added or removed list
paragraph but paints every list number plain. `EigenpalDocxRenderer.module.css`
draws the number of a paragraph whose words are all a pending insertion as an
insertion (an empty paragraph whose mark is one counts), and strikes the number
of one whose words and mark are a pending deletion, in the reviewer's colour.
As in Word's All Markup view, a clause being deleted is still a paragraph of
its list: the numbers after it close up when the deletion is accepted, not
before.

`packages/contracts/fixtures/doc-edit-replay.json` records one edit. The
backend engine test asserts it still logs exactly those steps, and the web
replay test runs them against the real engine, so a change to either side
that would break replay fails a test.

## PowerPoint presentations

`PptxView` renders `.pptx` files with EigenPal's PPTX editor
(`@pptx-editor.dev/core` and `@pptx-editor.dev/react`) in viewing mode,
wherever a document opens: the assistant document panel, IDE viewer, document
side panels, tabular review, playbook run results, and skill add-on previews. Like `.docx`, a
presentation is not converted to PDF on upload or generation; the viewer reads
the file's own bytes through `/file` or a `displayUrl`. `resolveDocumentViewType`
returns `"presentation"` for a `.pptx` name or the presentationml MIME type,
whatever wire type the backend reports. A deck that reaches `PdfView` anyway,
such as one renamed without a `.pptx` extension (the wire type calls it
`"pdf"`), is recognised by the presentationml content type `/display` answers
with, and `PdfView` hands it to `PptxView`. Legacy binary `.ppt` files still
get a LibreOffice PDF and open in `PdfView`.

The viewer has no formatting toolbar, canvas menu, or slide actions: the slide
rail keeps only Hide/Show thumbnails, and the speaker-notes pane is read-only
("No speaker notes" when a slide has none). Below 640px the rail starts folded
to a strip so the slide keeps the panel's width; the reader can open it. The
zoom pill and the slide-sorter view stay. Once the deck has loaded (the
editor's `status` is `ready`, not merely its instance created), a cited
passage is found with the editor's own search: the first match is selected and
its slide shown. A citation the deck does not hold clears the selection. The
`HighlightBubble` docks at the bottom rather than following a painted mark.
A deck the editor refuses shows the shared "Couldn't open this presentation"
warning with **Download**; the title row's Download always serves the stored
bytes, since the viewer cannot change them. The renderer is loaded with
`next/dynamic` and `ssr: false`: the PPTX packages load only in the browser,
when a presentation opens, and stay out of the server bundle.

## Try the editor without backend services

From this checkout, using a supported Node runtime (verification used Node 24):

```sh
npm ci --prefix frontend
npm run catalog:docx --prefix frontend -- --host 127.0.0.1 --port 6102
```

Open <http://127.0.0.1:6102/>. The dedicated Ladle story generates a synthetic
agreement with several fonts, a table, headers, footers, a footnote, and tracked
changes. It includes narrow-panel, citation, edit-highlight, and invalid-file
controls. Change viewing/editing/suggesting mode with the native toolbar. The local
file picker uses a browser blob URL and does not upload the selected document.
The normal primitive catalog is unchanged.

`npm run catalog:pptx --prefix frontend` serves the PPTX viewer story the same
way. Open a local `.pptx` with its file picker; it has narrow-panel, citation,
and invalid-file controls.

After switching to this branch, install dependencies before starting the app.
Bun users can run `bun install --frozen-lockfile`, then `bun dev`, from
`frontend/`. Both npm and Bun lockfiles are maintained. No DOCX preparation script
or copied worker bundle is needed. The standalone catalogs exclude EigenPal's
packages from dependency prebundling to preserve relative font and WASM assets.

## Verification

- Frontend TypeScript, lint, and a production Next build.
- Focused Vitest coverage: initial renderer/mode, scroll restoration,
  citation/revision highlights, refresh/error recovery, native revision optimistic
  resolution, panel integration, and import architecture.
- Headless Chromium with synthetic documents: native mode switching, typing,
  local edit preservation, downloading, citation jumps, resizing, and malformed
  files. These checks do not exercise an authenticated backend session or assert
  pixel parity with Word.
