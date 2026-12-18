# Changelog

All notable changes to WebObsidian are documented here. This project tracks its product
design and version history in [PRD.md](PRD.md); the entries below summarize user-facing
changes. The format is loosely based on [Keep a Changelog](https://keepachangelog.com).

## [Unreleased]

### Changed
- **The Issue map is now a force-directed network, like the Graph view.** The left-to-right tree is
  gone. Every issue and every task is a node (issues are larger hubs with a ring; fill follows status,
  done tasks are muted), laid out by the same d3-force worker and PixiJS renderer as `/graph`, with
  the same pan, cursor-anchored zoom, node dragging (pin/unpin), neighbour highlight on hover,
  decluttered labels, one-time auto-fit and warm restart when data changes. Edges are deduplicated per
  pair (task-issue, task-parent, `related`, then body wikilinks). Click a node to select and open its
  note; right-click or the floating `⋯` button opens the existing actions (rename, add task/subtask,
  set status, link/unlink related, delete). The toolbar stays and gains an "N issues · M tasks · E
  links" line. Card-only affordances went with the tree: the per-card status checkbox, inline `+`,
  double-click rename, card keyboard shortcuts, collapse toggles, zoom/Fit buttons and progress/due
  badges. Use the actions menu and canvas pan/zoom instead.

### Added
- **"No GPU acceleration" notice on the Graph view and Issue map.** When the renderer runs in software mode a small,
  non-blocking note explains it is slow and points to Settings → System and performance → "Use graphics acceleration
  when available".
- **Issue map shows task/issue dependencies (`blocked_by`).** Frontmatter `blocked_by` (alias
  `depends_on`, scalar or list, every wikilink inside a value is used, prose ignored) draws a directed
  orange dashed edge with an arrowhead from blocker to blocked item. Blockers get an orange halo and a
  `⛓ N` badge counting the not-done items they block transitively; dependency cycles are flagged with
  a warning. New toolbar toggles `⛓ Phụ thuộc` and `Chỉ chuỗi phụ thuộc`, a collapsible "do first" panel
  ranking the biggest blockers, a legend, and node-menu actions `Bị chặn bởi…` / `Gỡ chặn`. `/api/issues`
  records gain `blockedByRaw` and `blockedBy` (resolved per request).
- **`/api/issues` returns body wikilinks.** Each issue and task record gains `linksRaw` (wikilink
  targets in the note body, captured at index time) and `links` (resolved per request like `related`:
  deduplicated, self and unresolved links dropped).
- **Issue map shows every task, with status colours.** All tasks now appear on the map: under their
  parent task, else under their issue, else in the **Tasks** group. Two virtual corner groups, **Issues**
  and **Tasks** (not vault notes), are always shown with a count, can be collapsed and have no actions;
  they replace "Unlinked". Each card is tinted by status (left border, soft background, dot; `waiting`
  counts as blocked) and the toolbar has a Backlog / Doing / Blocked / Done legend.
- **A status you pick, not a status you type.** On a task page the `status` was free text, so changing
  it meant spelling the id exactly — and a typo is not cosmetic: the board maps only
  `open / in-progress / blocked / done` plus a few aliases, so anything else becomes a column of its
  own and is never rewritten on read. Keys whose values are a closed list — `status`, `priority`,
  `origin`, `confidence`, `severity` — now show a `▾` beside the value that opens the vocabulary the
  vault's `SCHEMA.md` defines (`status` per page kind: a task's statuses are not an abnormality's, and
  a page kind with none — an ADR, an entity — offers no list at all), marks the note's current value,
  and writes the pick back through the
  same frontmatter path as typing (one `status:` line changes; the rest of the note is untouched). The
  field stays editable text, and a value the table does not know (`accepted`, `dropped`) is kept,
  listed first with a label and never rewritten — the vocabulary lives in the vault, the app only
  saves the typing. *(issue #61)*
- **The vault can hand you a file it cannot show.** A Word, Excel or PowerPoint document, an archive
  or an RTF used to fall through to the markdown editor — which rendered its bytes as noise — and the
  only URL that served it (`/api/files/content?path=…`) saved it as `content`, with no extension, so
  nothing on the desktop could open the result. Those types now open a pane with the file name and a
  **Download** button, and the server sends them as an attachment under their real name (including
  non-ASCII names, via RFC 5987 `filename*`). Both halves come from the same seam as the PDF viewer:
  `fileViewKind()` picks the pane, `?download=1` picks the header. *(issue #59)*
- **PDF files open in a viewer — and `![[doc.pdf]]` embeds one inline.** A PDF in the vault used to be
  unviewable: `/note/<path>.pdf`, a click in the file tree and a wikilink all opened an *empty* editor
  tab, because the pane only knew markdown, canvases, images, audio and video. A PDF now opens as a
  full-pane frame served by the browser's own viewer (pages, zoom, search, print), and `![[doc.pdf]]`
  renders that same viewer inline in Live Preview and in the Reading/split preview, with the file name
  as a link that opens it as a tab. Rendering the frame required the app's CSP to allow framing its own
  content (`frame-ancestors 'none'` → `'self'`; third parties stay blocked), and the sanitize schema was
  *not* widened — raw note HTML still cannot inject an iframe. A link to an attachment the vault does
  not hold (`[[report.pdf]]` with a typo) now says "File not found" instead of quietly creating a note
  named `report.pdf`. Other binaries (`.xlsx`, `.docx`, `.zip`) now open a **download** pane instead of the editor — see the
  entry above. *(issue #57)*
- **Vault locks — notes the browser cannot write.** Mark paths in `_system/locks.json` (raw evidence,
  generated boards and indexes, `_system/` itself) and a *session* write is refused with `423 locked`
  while an **API key keeps writing** — the app's two writers were already separate, so a lock is a guard
  on one router rather than a second permission system. Locked notes show a 🔒 in the file tree and open
  read-only with a banner that states the reason; unlocking is deliberate (`confirm` dialog, the operator
  password, or `off` for none). See [docs/LOCKS.md](docs/LOCKS.md).
- **Settings → Appearance → Show inline title.** Turn off the file-name title above each note when your
  notes already open with their own heading (on by default, like Obsidian).
- **`CLIENT_IP_HEADER`** (e.g. `CF-Connecting-IP`): behind a tunnel every visitor shares the proxy's
  address, so ten wrong guesses from anyone locked the owner out of login for 15 minutes. With this set,
  the login limit is per visitor. The header is only trusted from a peer that `TRUST_PROXY` trusts.
- **New note from template — the copy, rename and re-date steps are gone.** A `New note from template`
  command (command palette + a ribbon button) lists the templates in your vault's `templates` folder,
  takes a title, and creates `<folder>/<YYYY-MM-DD>-<slug>.md` with the template's placeholders filled
  in and the note opened for editing. The target folder is derived from the template's name
  (`meeting` → `meetings`, `query` → `queries`, `weekly-review` → `reviews`), is shown before anything
  is written, and stays editable. Placeholders: `{{title}}`, `{{date}}`, `{{time}}`, `{{slug}}` — plus
  the literal `YYYY-MM-DD` / `YYYY-MM-DD-slug` shapes existing templates already use, so no template
  has to be migrated. It never overwrites (a taken name moves to `-2`, `-3`, and the write is
  create-only server-side) and it does not create a missing folder — it names it instead. *(issue #42)*

### Performance
- **The graph view no longer stalls the page while it settles.** On a 406-node / 4,386-edge vault,
  opening `/graph` kept the main thread busy for 3.0–4.2 s (47–69 long tasks, worst 137–200 ms) and a
  zoom averaged 26 ms a frame. The d3-force simulation now runs in a Web Worker (same forces and
  parameters, so the layout is unchanged) and streams positions back as transferable arrays, with a
  generation id so stale ticks are dropped; the main thread only copies them in its render loop. Edges
  and arrows are drawn from preallocated PixiJS `Mesh` buffers refilled in place instead of
  re-tessellated `Graphics` — zoom just refills them at constant on-screen thickness. Label
  decluttering uses a uniform grid instead of an O(k²) scan (same result), and skips work when labels
  are hidden. Typing in the filter is debounced (~200 ms), and a filter/search rebuild keeps surviving
  nodes where they are and does not reset the camera, so narrowing the graph no longer re-blooms it.
  Edges are skipped during the initial bloom and the GL pipelines are warmed with a throwaway render
  before the first frame, so the opening second performs no main-thread long task.

### Fixed
- **Graph view and Issue map are no longer blank when the browser has no WebGL.** With hardware acceleration off
  (e.g. Edge on Windows, `edge://gpu` showing WebGL Disabled) pixi.js silently falls back to its canvas renderer, which
  has no mesh pipe, so the edge `Mesh` threw a `TypeError` on every frame and nothing was drawn. Renderer capability is
  now detected after init; in software mode edges are drawn with `Graphics` (one factory picks the edge layer, so no
  `Mesh` is ever created there) and the GL warm-up is skipped. A frame that throws is logged once (`[graph]`) and the
  render loop keeps running. The context-loss and NaN guards from the previous fix stay as hardening.
- **Graph view and Issue map recover from a lost GPU context instead of staying blank.** Reported as the map
  "jittering then going empty"; we could not reproduce it on an Intel GPU, so this is a defensive fix, unconfirmed
  on the reporter's GPU. A shared `pixiHost` helper now handles `webglcontextlost`/`restored` (textures and scene
  are rebuilt on restore; with no restore within 3 s the renderer is rebuilt on a fresh canvas, at most twice, then
  a "Graph renderer lost the GPU - reload to retry" message is shown), releases the GL context on unmount, drops
  NaN/Infinity from the camera and edge buffers, clamps the render resolution to 2x and caps the edge mesh size.
- **The template picker's "Checked:" line prints folder names, not HTML.** When two or more `templates`
  folders exist and none of them holds a `.md`, the `templates-empty` message built its folder list by
  joining on `'</code>, <code>'` — an ordinary string child in JSX, so React escaped it and the line read
  `Checked: a/templates</code>, <code>b/templates`. Each folder now renders as its own `<code>` element,
  separated by a real comma. *(issue #66)*
- **The template picker lists every `templates` folder instead of the first one** (issue #64). Discovery
  took the first folder named `templates` breadth-first, and this vault has two: `office-104/templates`
  (docx/html/pdf, no markdown) sorts before `relats/templates` (the 10 markdown templates), so the picker
  resolved the docx-only folder, filtered it to `.md`, got nothing, and every query answered "No matching
  template" — a search-shaped dead end for a lookup bug. It now unions **every** `templates` folder in the
  vault (`findTemplatesFolders`, shallowest first then alphabetical) and de-duplicates the result by path,
  so rows keep their full path and two folders with the same basename stay distinguishable. A folder that
  exists but holds no markdown gets its own message (`templates-empty`, naming the folders it checked)
  instead of pretending a query failed, and the note's target folder is still derived per template path, so
  a template under `office-104/` can never aim a note at `relats/*`.
- **Reading a note that does not exist is a `404`, not a `500`.** `GET /api/files/content` resolved a
  missing path by basename (the `![[image.png]]` embed case) and then read it anyway, so ENOENT surfaced
  as a 500. Found by the new live lock assertion in `deploy/smoke.sh`.
- **"Open today's daily note" writes to the vault's own daily folder** (issue #52). It hard-coded
  `Daily/<iso>.md` at the vault root, so a vault that keeps daily notes deeper — `relats/daily/` here —
  grew a stray file at the root on every press. It now picks the **shallowest** `daily/` folder in the
  tree, falling back to a root `Daily/` only for vaults that have no daily folder at all.
- **The `[[` link suggester no longer renders black-on-dark.** The popup was mounted outside the
  themed wrapper whenever the active theme is one of the four **Catppuccin** themes (the lookup only
  matched `.theme-light, .theme-dark`), where the palette variables don't resolve: titles came out
  black and the popup background transparent. It now mounts through `themedPopupHost()`, so every
  theme gets its own colours. Same fix for the Properties **value dropdown** and plugin **notices**.
  *(issue #49)*
- **Tables no longer break words in half** ("Own|er", "hun|g"). Wide tables scroll sideways in their
  own box instead of being squeezed to the line width, on desktop and phone.
- **Live updates survive disconnects.** The browser reconnects the WebSocket with backoff (and reloads
  the file tree once), the server pings every 30s so proxies like Cloudflare don't drop idle sockets,
  and a plain `GET /ws` answers `426` instead of the app's HTML so a proxy stripping upgrades is obvious.
- **Graph view** fits the whole graph once the layout settles (only zooming out, and not if you already
  moved the camera), hides labels that would overlap (busiest nodes keep theirs), and the footer reads
  "N nodes · M notes".
- **Tasks board** columns flex (240–340px) so four fit a laptop screen; per-column label reads "N hidden".
- **Recent / Bookmarks** show the parent folder when two entries share a file name.
- **Search snippets** drop Markdown syntax (`[[…]]`, `**`, `#`, table pipes) and no longer show a sliver
  of a third line.
- **Login screen** uses the theme this browser last used instead of flashing light.
- **Mobile**: pinch-zoom is no longer blocked; form fields are 16px so iOS doesn't zoom on focus.
- **Faster repeat loads**: hashed `/assets/*` files are cached for a year (`immutable`).
- **The timeline now actually lands on today.** `scrollToToday()` ran on mount while the task list
  was still empty: the placeholder range fit the pane, so `scrollLeft` clamped to 0, and the stale
  offset meant the today line sat off-screen — invisible in both themes. The landing now re-runs when
  the range or zoom changes, observes both the scroll container and the chart content, and yields the
  moment you scroll, drag, tap or zoom yourself. Caught by asserting *visibility* in the headless DOM
  check, not just the line's offset (which was always "correct"). *(issue #35)*

### Fixed
- **The template picker picked on hover, so a click looked dead** — moving the mouse over a template
  selected it (hover set the same state the click set) and the first template was pre-selected for you.
  Choosing is now explicit: rows are buttons (click, or Tab + Enter/Space), hover is cosmetic only,
  nothing is pre-chosen, and the form names the current choice. *(FR-17, issue #46)*
- **A template with no folder could be created at the vault root.** `document`, `procedure`, `query`
  and `shift-handover` resolve to no folder, and Create did not check the folder at all, so the note
  landed in the vault root — exactly what the feature promised to refuse. Create is now blocked until
  the template, the title *and* the folder are present (the reason is shown in place of the path), and
  the store action refuses an empty folder outright. *(FR-17, issue #46)*

### Changed
- **Week zoom now shows at least the next eight weeks, whatever the screen.** Pixels per day is derived
  from the chart's real width (`weekZoomPxPerDay`, clamped 4-20px/day) with 12% of the width left as
  past context, and the timeline always draws 56 days of runway past today even when every task is due
  sooner. Measured: 1440px → 8.0 weeks ahead, 1000px with both sidebars open → 8.0, 390px phone → 8.0
  (it was 10.6 / 4.4 / 2.3 at a fixed 16px/day). Week ticks label as `Sep 14` when there is room and as
  `14` when dense, `Month` zoom moved to 3px/day so the zoom order still holds, the title column goes
  compact from the *pane* width rather than the viewport, and the toolbar reports "8.0 weeks ahead".
  *(issue #37)*

- **Tasks timeline restyled.** Two-tier axis (month band above week ticks) with labels like `Sep 28`
  instead of `09-28`; weekend shading; a layered grid (day hairlines, week lines, 2px month lines)
  replacing the per-day gradient haze; a today band, line and `Today` pill; rounded bars with priority
  chips and their title inside when there is room; open-ended bars fading out instead of a dashed
  edge; overdue marked by a red ring *and* stripes rather than colour alone; status named in words in
  the title column. The title column drops from 200px to 132px below 640px and hides the owner and
  priority from its metadata. Every bar-text pair measures ≥4.5:1 in both themes (worst 4.70:1) and
  the `open` bar is lifted on dark themes. *(issue #35)*

### Added
- **Set a due date from the board or the timeline.** The due badge on a card is a control now: click it
  and it turns into a date field (Enter saves, Escape cancels, the `Clear` button writes `due: none`),
  and the `⋯` menu gains "Set due date…" / "Clear due date" for keyboard use. The timeline's row chip
  does the same; clicking a *bar* still opens the note. Writes go through a pure `setTaskDue` that
  changes only the `due:` and `updated:` lines, compare-and-set guarded, with optimistic rollback and
  a notice on failure — the same discipline as the status drag. A **"Needs a due date"** chip filters
  to undated tasks so a batch can be scheduled in one pass. *(PRD 1.14 - FR-15, issue #41)*
- **The task template now carries a due date.** `Wiki/templates/task.md` ships `due: YYYY-MM-DD`
  instead of `due: none`, with the rule stated in the body; `Wiki/SCHEMA.md` makes `due` required on
  task pages and `none` a deliberate exception, so a missing date is a visible decision rather than a
  silently empty field. The action-item extraction skills keep "never invent a date" and now require
  `due: none` to be recorded so those tasks surface under *Needs a due date*. *(issue #41)*

- **Tasks view: filter by status, with Done hidden by default.** A "Status" row of chips (canonical
  four in column order, then any unmapped statuses present), each with its card count; `done` starts
  hidden, everything else — including unmapped values — stays visible. The row reports what it is
  hiding (`1 hidden — show all`, one click to clear) and the task count reflects what is shown.
  **Every column still renders**, including a filtered-out Done: it stays a drop target so a card can
  still be dragged to completion, with `+N hidden` in its header and the reason in its body. The
  timeline shares the same filter. *(PRD 1.13 - FR-15, issue #39)*

- **Tasks timeline (Gantt)** — second mode of the Tasks view (`/tasks?mode=timeline`, command
  palette "Open tasks timeline"): one bar per `type: task` note from `raised` (fallback `created`)
  to `due`; a task with no usable due date is dashed and open-ended, running to today. Day/week/
  month zoom, a fitted range padded by three days, a today line, status-coloured bars (unmapped
  statuses get their own colour) with priority badges, red outline when overdue, sticky title
  column and horizontal panning (touch included). Click a bar or its row label to open the note.
  Geometry is pure UTC-day arithmetic in `web/src/lib/gantt.ts`; no new runtime dependency, no
  server change. Deliberately no dependencies, auto-scheduling, critical path or drag-to-
  reschedule. *(PRD 1.10 - FR-16, issue #32)*
- **The Tasks mode is part of the URL again**: `tasksMode` lives in the store (not persisted) and
  `pathToUrl`/`modeFromUrl` carry it, fixing a reload of `/tasks?mode=timeline` being rewritten to
  the bare `/tasks` and silently falling back to the board. *(issue #32)*
- **Tasks view — Kanban board over `type: task` notes** (`/tasks`, `TASKS_PATH = 'tasks://view'`,
  ribbon entry, command palette "Open tasks board"): four canonical columns (`open` → Backlog,
  `in-progress` → Doing, `blocked` → Blocked, `done` → Done, plus aliases like `todo`/`wip`/`waiting`);
  an unrecognised `status` value gets its own column, a missing one lands in Backlog with a "no status
  field" marker. Drag a card (or use the "⋯" context menu) to change its column — this rewrites only
  the `status:` and `updated:` frontmatter lines through the existing file write path, with an
  optimistic-UI rollback and error notice on failure. Filter bar (folder scope, priority, owner,
  free-text) with manual refresh and vault-watcher auto-refresh. New endpoints `GET /api/tasks` and
  `GET /api/v1/tasks` (Agent API, `read` scope) return the normalised task records, backed by the
  existing search index (no extra vault walk). *(PRD 1.9 - FR-15, issue #31)*
- `GET`/`PUT /api/files/content` gain an optional compare-and-set pair (`version` on read,
  `baseVersion` on write) so a stale write — or one aimed at a note deleted/renamed meanwhile — is
  rejected with `409 version_conflict` instead of clobbering (or resurrecting) it; omitting
  `baseVersion` keeps the previous (unconditional) write behaviour. *(PRD 1.9 - FR-15)*

### Dark themes — visible caret, and CodeMirror's Find panel follows the theme

- **The caret is no longer black on a dark theme.** `drawSelection()` hides the native caret
  (`caret-color: transparent !important`) and paints its own `.cm-cursor` element, whose border
  CodeMirror hard-codes to `black` — its `&dark` variant only applies when the `darkTheme` facet is
  on, and this app themes through CSS variables instead, so the facet never is. The drawn caret
  (and the drop cursor) now takes `var(--text-normal)`; verified in a real browser as
  `#dadada` on Obsidian Dark (was `#000` on `#1e1e1e`), `#222222` on light, `#cdd6f4` on Catppuccin
  Mocha — and confirmed on a screenshot.
- **The Find & Replace panel (`Ctrl+F`) is dark on dark themes.** Same root cause: its background is
  CodeMirror's hard-coded light `#f5f5f5` (with browser-default white inputs). The panel, its text
  fields and buttons are now themed from the palette on every theme.
- Guard: `web/tests/editorTheme.test.ts` fails CI if these CodeMirror defaults are left at a literal
  colour instead of a palette variable (it goes red if the caret rule is reverted to `black`).

### Live Preview — clicking a row no longer edits the row below it

- **The caret now lands on the row you click.** CodeMirror builds its height map from border-box
  rects and assumes blocks stack directly on top of each other, so vertical `margin`s between
  blocks were invisible to it: the map ran short (a title + properties block + table made it 76px
  short) and every click below a gap resolved one or two lines further down. Spacing for the note
  title, properties block, table, the `` ```html `` render toggle, raw-HTML block and mermaid
diagram is now
  padding on the measured block, and the interactive table is `display: block; width: fit-content`
  instead of `inline-block` (an inline-block's anonymous line box added ~7px the map could not see).
  Every editor block is pixel-identical; the space the table's inline-block strut emitted is gone
  (7px tighter below tables).
- **Attachments that arrive after layout no longer desync the map.** An image (or an iframe) that
  loads after CodeMirror measured the line left the map short by the image's height until the next
  scroll or keystroke, which moved every click below it — `mediaLoadRemeasure` re-measures on
  `load`/`error`.
- **A line whose only content is a widget (an image row, say) now takes the caret too.** The
  browser's own contenteditable caret placement picked a *neighbouring* line for clicks in the blank
  part of such a row (the app's first-click fix could not stick against it). The caret is re-asserted
  once the native handling has run, and the clicked row becomes active — so clicking an image row
  behaves exactly like arriving on it with the keyboard (its embed source is revealed). Widgets that
  own their interaction (tables, properties, media players, note transclusions) and drag-select are
  untouched.
- Guards so it cannot come back: `web/tests/editorSpacing.test.ts` (CI) fails on a vertical margin
  on an editor block, and a dev-only `livePreviewGeometryGuard` warns in the console when the height
  map is shorter than the rendered content. README › *Live Preview geometry* explains the rule.
- Verified in a real browser (headless Chromium, local dev instance): 60/60 clicks across
  widget-heavy, heading-heavy and wrapped-text notes put the caret on the clicked line (before the
  fix: 17 of 22 clicks landed a line low), and every isolation note reports map height == rendered
  height.

### Docs — the vault must never be git-synced to this repository

- Added the warning to `docs/DEPLOYMENT.md` (with the recovery procedure and one-line checks) and a
  pointer in the README: pointing the app's **GitHub Sync** at this source repository pulls the whole
  source tree into the vault, where it is served as notes. Use a dedicated notes-only repo for vault
  versioning, and never store a push token for a repo your notes must not reach.

### Graph view paints correct theme colours (fixes dark-mode labels)

- **Labels are no longer black in dark themes.** The canvas read its palette once at mount, so
  text kept the light-theme ink when the graph tab was restored before the saved theme applied, or
  when the theme was toggled with the graph open. Now the graph subscribes to the active theme and
  repaints labels, node tints and edges on every change.
- **Theme-colour resolution is done properly.** The graph reads palette variables through a
  `resolveThemeColor` helper that follows `var()` alias chains and round-trips values through the
  browser, so `hsl(...)`/`calc()` accents (Catppuccin) that Pixi's parser rejected now resolve
  instead of silently using a hardcoded fallback. (Before, accent/accent-hover were always the
  fallback colours — imperceptible on the Obsidian themes, wrong on Catppuccin.)
- **Catppuccin themes are now found.** The themed root was looked up by `.theme-light, .theme-dark`,
  missing the four `theme-ctp-*` classes and falling through to `body`, which cannot see the palette
  vars — every colour became its fallback. The lookup now uses all theme classes (from `lib/theme.ts`).
- Graph "Copy screenshot" now fills its background with the resolved theme `--bg-primary`, so a
  dark-theme screenshot is no longer pasted on white.
- The existing `window.__graphCam` debug hook got the resolved palette + live label fill, so an
  automated UI check can assert ink-vs-background; new unit tests cover the colour resolver
  (`web/tests/cssColor.test.ts`), and root `npm test` now runs every web test file (was only one).

### Agent API — safe read-modify-write, and an MCP server (adopted from other forks)

- **Every read returns a `version`** (sha256 of the content — mtime-independent, so git autosync
  cannot fake a conflict) and **writes can carry `base_version`**: the write applies only if the note
  still has that version, otherwise `409 version_conflict` comes back with `currentVersion` to re-read.
  `""` means "must not exist yet". Omitting it keeps the old last-writer-wins behaviour; set
  `WEBOBSIDIAN_AGENT_REQUIRE_VERSION=1` to refuse unversioned writes (`400 missing_base_version`).
- **`PATCH {"find": …, "replace": …}`** edits a literal string in place, server-side, so a stale copy
  can never be written back. Matching is literal (no regex, no `$&` expansion); a `find` that occurs
  more than once is refused with `409 find_ambiguous` + the occurrence count unless `replaceAll: true`.
- **`GET /note-matches?path=&q=`** greps one note: every literal occurrence with its 1-based line
  number, optional `context` lines, `case_sensitive`, `limit`.
- **Segmented reads** — `GET /notes/{path}?offset=&limit=` are line numbers; the response adds
  `version`, `totalLines`, `hasMore`. Omitting `limit` still returns the whole note (no silent
  truncation for existing clients). **`GET /notes?sort=&order=&folder=`** orders the listing
  (default: most recently modified first).
- **`mcp-server/`** — new workspace: a stdio MCP server that wraps the Agent API, so MCP hosts
  (Claude Code, Codex, …) get the vault as 10 tools, with `base_version` plumbed through.
- Source: forks `blueberry6401/webobsidian` and `Absenthome/webobsidian` — re-implemented against
  this tree, credited in the code and in docs/UPSTREAM_PR_MERGES.md → "Adopted from other forks".
- Coverage: 20 new unit tests (find/replace literals, grep line numbers, version tokens), plus smoke
  scenarios D–F (agent API end-to-end, strict mode, a real MCP handshake over stdio).

### Docs — README now documents this fork's setup

- New README section **§ This fork**: what the fork contains, where it runs, the deploy-on-merge
  pipeline, **how to verify which build is live** (`GET /healthz` → `version` + `build`, image-id
  comparison, the `Deploy (LXC 107)` run log) and the **upgrade notes** that matter when coming from
  upstream `v0.1.1` (default password refused once a credential exists, `/auth/status` shape, the
  `127.0.0.1` healthcheck replacing any local override, the build-arg identity, the new `packages/webo`
  workspace, symlink behaviour).
- Quick start clones *this* fork, checks `/healthz` and says why no healthcheck override is needed;
  the shell-script table gained `npm test`, the `webo` CLI and `scripts/smoke-test.sh`.
- Security notes and Contributing updated (default-password rule, `/auth/status`, `docs/agents/`,
  "merging to `main` deploys itself — branch + PR, keep the smoke test green").
- `desktop/README.md`: fork note that the auto-login secret means `123456` is never valid on the
  desktop's loopback server, and that the bundled server carries the merged fixes.
- `docs/DEPLOYMENT.md`: where the app test pages live (vault `Testing/`) and a pointer to the README.

### Build identity in `/healthz` — "which version is running?"

- `GET /healthz` now returns `{"ok":true,"version":"<repo version>","build":"<git commit>"}`; the
  commit is baked into the image by the deploy pipeline (`--build-arg GIT_SHA=…`, surfaced as
  `WEBOBSIDIAN_BUILD_SHA`), so the running version is one curl away — locally, from the host, or over
  the public URL. `build: dev` means the image was built outside `deploy/deploy.sh`.
- `deploy/deploy.sh` passes that build arg, and its smoke test now **asserts the running `build`
  equals the deployed commit**.
- **Fixed:** a deploy could rebuild the image while the old container kept running — `docker compose up
  -d` does not always recreate when only the image content changed, and the smoke test cannot tell
  because the previous container answers the same endpoints. `ensure_running_image` compares the
  container's image id with the freshly built one, forces a recreate on mismatch, and fails the deploy
  if the container still is not running the new build.

### Deploy pipeline (LXC 107) — deploy-on-merge CI/CD

- `deploy/deploy.sh`: idempotent deploy (sync → rolling backup → keep the previous image as
  `webobsidian:rollback` → build → `up -d` → wait for healthy → smoke) with automatic rollback when
  the build or the smoke test fails; `--bootstrap`, `--rollback`, `--backup-only` modes.
- `deploy/smoke.sh`: asserts a *running* deployment (`/healthz`, the SPA bundle, `/auth/status`
  exposing only `passwordSet`, `123456` refused once a credential is configured, the operator password
  logging in) — never prints a secret.
- `.github/workflows/deploy.yml`: deploys after **CI succeeds for a push to `main`** (plus manual
  dispatch) on a self-hosted runner inside the target LXC, which is behind NAT. `workflow_run.event ==
  'push'` is checked so a fork PR can never reach the deploy runner; `concurrency` prevents overlapping
  deploys.
- `docs/DEPLOYMENT.md`: host layout, deploy path, runbook, backup/rollback, one-time runner setup.

### Fixed

- Healthcheck probed `localhost`, which resolves to `::1` inside the image while the server binds IPv4
  only — the container reported `unhealthy` forever while serving normally. Now `127.0.0.1` in both
  `docker-compose.yml` and `Dockerfile`.

### Fork integration — every open upstream PR merged

This tree is the `phamtruonghung/webobsidian` fork with all 17 open pull requests from
`xnohat/webobsidian` merged on top of `v0.1.1` (see
[docs/UPSTREAM_PR_MERGES.md](docs/UPSTREAM_PR_MERGES.md) for the table, the conflict decisions and
the bug fixes made while merging):

- **Security**: the well-known default password `123456` is refused as soon as any credential
  (`userPasswordHash`, `auth.passwordHash`, `WEBOBSIDIAN_PASSWORD`) is configured, and
  `GET /auth/status` no longer leaks `mustChangePassword` to unauthenticated callers (PRs #4 + #15);
  `PUT /api/settings` authorizes `vault.path` against operator-configured roots, not the request body
  (PR #2, with the test suite from #6/#7); shared canvases drop unsafe URL schemes (PR #3).
- **Vault**: symlinks inside the vault are listed/read/written when their target is an allowed root,
  with a realpath cycle guard (PR #23).
- **Editor & UI**: reusable preview tabs (PR #29); graph mobile touch, node dragging and ghost-node
  fix (PR #25); Catppuccin themes (PR #11); dark-mode text contrast (PR #10); Account settings tab
  and code comments in English (PRs #8/#9); percent-encoded image targets and table-cell italics
  (PRs #13/#14).
- **Tooling**: `webo` CLI process manager + graceful SIGTERM/SIGINT shutdown (PR #27); server test
  suite (vitest) and web store tests (`node --test`); dependency refresh to 0 production advisories
  (PR #24).

### Added
- **`webo` Process Manager CLI** (`packages/webo`): command-line utility to manage WebObsidian as a background daemon process (`webo install`, `webo start`, `webo stop`, `webo status`, `webo logs`, `webo restart`, `webo config`, `webo uninstall`). Configured centrally via `~/.webobsidian/.env`. *(PRD 1.6 - FR-14)*
- Server graceful shutdown handlers for SIGTERM/SIGINT signals (cleans up HTTP server, WebSockets, file watcher, and autosync timers).
- Open-source repository scaffolding: `README.md` (with logo), `LICENSE` (MIT),
  `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, GitHub issue/PR templates and a
  CI workflow (typecheck, build, Docker image).
- File tree **Copy / Cut / Paste** for files and folders (session-local clipboard;
  `POST /api/files/copy` for recursive copy). *(PRD 0.9)*

### Changed
- ⋯ **More options** menu rebuilt for parity with Obsidian Desktop: backlinks-in-document,
  open linked view, open in new window, add file property, in-note Find, export to PDF,
  reveal file in navigation, and per-file version history. *(PRD 0.8)*

## Highlights by PRD revision

- **0.9** — File tree Copy/Cut/Paste; recursive copy endpoint.
- **0.8** — ⋯ menu parity with Obsidian Desktop; per-file Git version history (FR-4).
- **0.7** — Per-note **Share dialog** (create/copy/toggle/password/delete) + globe badge.
- **0.6** — Deploy hardening for self-hosting: all deploy params via `.env`, watcher polling
  fallback on inotify limits, longer healthcheck `start_period` (FR-9).
- **0.5** — Graph node search with smooth fly-to and highlighting (FR-2).
- **0.4** — Mobile / responsive UI: drawer sidebars, edge-swipe, on-keyboard formatting
  toolbar, touch targets, safe-area insets (FR-11).
- **0.3** — Per-pane ⋯ menu (split, bookmark, rename/move, etc.) and a redesigned right
  sidebar tab strip (Backlinks incl. unlinked mentions · Outgoing links · Tags · Outline).
- **0.2** — Deep-link URLs (`/note/...`), public read-only share links with central
  management, server-side rendering for SEO (FR-10).

## Core (v1 baseline)

- Obsidian-compatible vault (works on existing `.obsidian/` vaults).
- CodeMirror 6 editor with live/source/reading views; wikilinks, embeds, tags, callouts,
  tasks, KaTeX, Mermaid; backlinks, outline, graph view.
- QMD full-text + fielded search (MiniSearch), incremental indexing, disk persistence.
- GitHub sync (pull/commit/push) with Git LFS.
- Single master password login (scrypt + JWT cookie).
- Scoped Agent API at `/api/v1` with hashed API keys and rate limiting.
- Community-plugin loader against an Obsidian-API shim (subset).
- Pure-JSON config (`data/settings.json`); one-command Docker stack.

---

> Note: WebObsidian is pre-1.0 and has not cut tagged releases yet. Once releases begin,
> each version will get its own dated section here.
