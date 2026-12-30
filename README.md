# FuzzyPeanut Presentations

[Application PRDs](prds/README.md)

## Standalone builds

Run from this repository with Docker. The backend uses the Rust SDK and Office provider from the platform revision in `compat/suite.json`. The frontend uses the design system at the same revision. Update the Cargo manifest, lockfile and suite pin together.

```sh
docker build -f Web.Dockerfile .
bash tests/e2e.sh
docker build --target test .
docker build .
```

The web build checks types, runs unit tests and builds both the standalone editor and the native module. The final web image carries the native distribution under `/dist`. Signed installation and retained-data qualification remain open under PRD 0052.

A browser-based presentation editor for the FuzzyPeanut groupware suite, written
in Svelte 5, TypeScript and Vite. It edits, presents, imports and exports real
presentations and runs entirely in the browser. It has no account, server or
billing code. Hosts plug in persistence, collaboration, sharing, comments and
assets through TypeScript adapters.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build` | Builds the static app into `dist/` (relative base `./`, so any static host works). |
| `npm run check` | Type-checks TypeScript and Svelte. |
| `npm test` | Runs the unit tests (Vitest, Node). |
| `npm run test:e2e` | Runs the browser tests (Playwright) against `dist/` (build first). No server is started: requests are answered from `dist/` by a route handler. Set `CHROMIUM_PATH` if no Playwright Chromium is cached. |

URL options:

- `?sample=business|charts|images|arrangement|masters|welcome|large` opens a sample deck.
- `?present=1` starts the slideshow.
- `?readonly=1` makes the editor view-only.

## What is in it

- **Workspace**
  - Menu bar, contextual toolbar and slide list (thumbnails render only while visible).
  - Canvas with zoom, rulers, draggable guides, a grid, smart guides and snapping.
  - Properties panel (Format, Slide and Animate tabs), speaker notes, context menus and a status bar.
  - Light and dark app themes; neither changes how slides look.
- **Slides**
  - Create, duplicate, delete, reorder (drag or keyboard), skip and copy/paste.
  - Nine standard layouts plus custom layouts, edited in master view.
  - Themes, backgrounds (colour or image) and slide sizes (preset or custom).
- **Objects**
  - Text boxes, 21 shapes, lines and arrows, and straight or elbow connectors that stay attached.
  - Tables, column/bar/line/pie charts, images and hyperlinks.
  - Select one or many (click or marquee); move, resize and rotate. Shift constrains, Alt resizes from the centre.
  - Align and distribute, group and ungroup, layer order.
  - Duplicate, cut, copy and paste (also between tabs, via the system clipboard).
  - Numeric position, size and rotation; image crop with aspect lock.
- **Text**
  - Fonts and sizes, bold/italic/underline/strike, super/subscript, colour, highlight and links.
  - Alignment, line and paragraph spacing, bulleted and numbered lists with indent levels.
  - Insets, vertical alignment, wrap and autofit (shrink text, or resize the shape).
- **Delivery**
  - Full-screen slideshow with keyboard, mouse, wheel and touch-pad navigation.
  - Skips hidden slides; black/white screen; go to a slide by number.
  - Presenter view with current slide, next slide, notes, timer and a separate audience window.
  - 6 transitions and 7 animation effects (on click, with previous, after previous), with previews in the editor.
- **Files**
  - PPTX and ODP import and export of editable objects.
  - PDF export, printing (with or without notes) and the native `.fpslides.json` format.
  - Every import and export reports what could not be carried over.
- **History and persistence**
  - Undo and redo for every change (objects, text, slides, masters).
  - Autosave to IndexedDB and named versions.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): model, commands, undo, rendering, adapters.
- [docs/INTEROP.md](docs/INTEROP.md): PPTX/ODP/PDF behaviour, fidelity reporting and what is not supported.
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md): measured latency, memory and playback numbers.
- [docs/TESTING.md](docs/TESTING.md): what the automated tests cover.
- [docs/LICENSES.md](docs/LICENSES.md): third-party licences.

## Native personal Presentations

The signed library and editor are built with `npm run build:native`. Build
the backend from the repository root with
`docker build -f Dockerfile .`. The independent
backend database stores authenticated personal presentations, versioned slide
parts and embedded assets. Use the existing Registry signing, connected
workload and activator lifecycle with `package.py`.

See the [qualification evidence](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/verification-presentations.md)
for supported workflows and outstanding interoperability and production work.
Third-party frontend and font notices are included in
[THIRD_PARTY_FRONTEND.md](THIRD_PARTY_FRONTEND.md).

## Files and Mail

Presentations requires Files 1.0.0-dev.16 or later 1.x. The Registry refuses to install it with `DEPENDENCY_MISSING` until a compatible Files is active, and Files can't be removed while Presentations is installed. The signed manifest contributes `open-editor` to the `org.fuzzypeanut.files.office-editors` extension point, so Files offers Presentations to members who may use it (platform [PRD 0043](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Done/0043-office-editors-require-files.md)). Content, versions and grants stay in Presentations. Files stores only references.

Presentations provides the `org.fuzzypeanut.presentations.resources` 1.0.0 capability ([contract](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/contracts/capabilities/office-resources.openapi.json)). In the same organization:

- Files can create a deck from a folder, or link an existing one, and open it here.
- Mail, when installed, can attach a copy of a deck, directly or through its Files link.

Copies are exported only in the native `.fpslides` format (`application/json`), up to 8 MiB. Standard formats such as PPTX, ODP and PDF are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the deck, and a copy grants the recipient no access to the original. [Interoperability record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/evidence/native-interoperability-integration/README.md)

### Content of other applications

Insert → From another application lists the applications that provide tables or pictures (interface `fp.content.provider` 1.0.0, platform PRD 0101). The Shell shows the application's picker. Presentations never runs code or markup of a provider: it checks the table or PNG picture and draws it itself.

- A fixed copy, the default, is part of the presentation. Everybody who can read the presentation can read it. Refresh takes a new copy with the access of the member who refreshes.
- Live content stores only the reference and the member's own description. Each reader gets the newest content with their own access, and in a slideshow the audience sees what the presenter sees. Earlier revisions show today's content too, and say so. Values that are on the screen stay there until the reader refreshes or opens the presentation again. After that, a reader who lost access sees none.

The object has the type `content` (`src/model/content.ts`). One that breaks a rule is kept and shown as an unknown object. A file with such an object has version 2, which earlier releases refuse. The text of a table is as large as its place allows, at least 6 points. PPTX, ODP and PDF files get an ordinary table or picture without the reference. The library's previews read no live content.

A member adds up to 50 such objects to a presentation. Undo, revisions, drafts and members who add at the same time can take it over that number, and nothing is removed. At most 60 different live sources are read at a time. A print or an exported file waits for them. The member sees that, and can cancel or go on without the rest. After 20 seconds, only the member decides how it goes on. The place of missing content then says that it could not be loaded.

The audit records a saved change that puts in, copies or renews such content as `insert_content` beside the change itself, also in a layout or master. Restoring a revision, duplicating a presentation and importing a file have only their own record (`restore`, `duplicate`, `import`), also when there is such content in them. A file opened in the editor is saved as a new presentation and does have both. The source records when it refuses content to a member, because only it knows, and a browser could leave it out.

Pull requests use the platform revision in `compat/suite.json`. Weekly and manually dispatched CI test the same application against the newest platform `v*` tag's contracts and deployment fixtures (main until the first tag). The SDK and design system stay pinned. These checks do not authorize a release or change the suite manifest.

## Access and earlier versions

Viewers and commenters read only the present presentation. The revision history, earlier versions of a part, removed slides with their discussions, and removed pictures are for the owner and editors, because they can hold content that was removed before the presentation was shared.

Every accepted change is stored at once: each slide, picture or other part that it changes. The revision history does not keep every revision. It keeps the one before a change

- after an interval of five minutes, an hour from 64 MiB of such revisions and a day from 256 MiB,
- when it has new work of another member: after a minute, or at once when members replaced 1000 bytes of slides since the last kept revision,
- always before a large change: a restore, a removed slide, ten replaced slides, or a part that loses more than half of its content and at least 4 KiB.

A kept revision takes the space of the parts that were replaced after it. Each of the three kinds has its own share for each presentation: 1 GiB, or a quarter of what the histories of the owner's presentations have left of 20 GiB, and always at least 64 MiB. When a share is full, the oldest revision gives way. Revisions from before large changes stay for 30 days. If they fill their share earlier, the history panel says so, and revisions at intervals go on. Replaced parts that no kept revision has stay for a minute, and the newest 16 MiB of them longer, so that members who work on the same slide do not lose their changes. An editor that still works from an older one loads the present presentation first and then joins its changes. Sizes are those that PostgreSQL stores, after compression.

A member can store presentations of 10 GiB, not counting the history. A server administrator changes this in the setting "Presentation space of each member". At the limit, presentations can still be read, edited and deleted, but no new ones stored. Deleted presentations count, because their content stays in the database: deleting does not free space.

## Amounts

A presentation has at most 1000 slides and a name of 160 characters. A change of any number of slides is stored as a whole. If it does not fit in one request, new slides go ahead, which nobody sees before the last request. Only a change of present slides that is itself larger than a request (2.7 MB) reaches other members in steps. A larger file is imported in steps too, and removed again if one of them is refused. Pictures are stored apart from the slides. The text and objects of one slide can have 2.6 MB; an edit beyond that is refused with a message.

## Memory

The service stays within the 384 MiB of its manifest. Parts of a presentation stay text on their way between the editor and PostgreSQL. Only an imported or exported file is checked as a tree, after its values are counted. Before a request loads content, it reserves memory from budgets that all requests share (`backend/json.rs`, the same file as in Documents and Spreadsheets). One member gets at most half of a budget. A request that gets no memory within two seconds is refused with 503 and can be tried again. `tests/limits.py`, which `tests/run-settings.sh` runs, sends the largest accepted requests one by one and at the same time.

## Settings

The hosted editor keeps each member's editor preferences on the server ([PRD 0071](prds/Done/0071-presentations-settings.md)). Without a choice, the editor follows the workspace theme. After building the images, `tests/run-settings.sh` checks the settings service against PostgreSQL and Authorization, and `tests/settings-browser.mjs` checks migration and offline use in Chromium. The commands are in `.github/workflows/ci.yml`.

## Deleting an organization's data

An uninstall keeps the data. [maintenance/README.md](maintenance/README.md) describes the operation that deletes one organization's data, for the platform's purge. `bash tests/purge.sh` checks it against every migration, and fails when a migration adds a table that the operation does not know.
