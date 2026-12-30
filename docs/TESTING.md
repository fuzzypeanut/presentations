# Tests

## Unit tests (`npm test`, Vitest in Node)

There are 34 tests in four files.

- **`tests/commands.test.ts`**
  - Slide commands: add, duplicate, delete, move and layout changes.
  - Element commands: geometry, grouping, alignment, distribution and layer order.
  - Text commands: run styles, paragraph formatting and clearing formatting.
  - Tables and animations.
  - Undo and redo, including coalescing.
  - Serialisation round trip, plus rejection of invalid files.
- **`tests/interop.test.ts`**
  - PPTX package integrity: relationships, content types and id lists.
  - PPTX and ODP round trips of five sample decks: business, charts and tables, images, complex arrangements, and masters.
- **`tests/save-limits.test.ts`**: names, characters and amounts that the service would refuse are cleaned, divided or refused with a message, so that they never stop later saves.
- **`tests/snapping.test.ts`**: smart guides, user guides, thresholds and grid.
- **`tests/show.test.ts`**: grouping build steps, which objects are visible after each step, and slideshow navigation (automatic step, hidden slides, end, going back).

## Browser tests (`npm run test:e2e`, Playwright + Chromium)

`bash tests/e2e.sh` builds the app and runs these tests in the pinned Playwright container, as CI does.
There are 29 tests against the built app. Three are skipped by default, and the output gives the reason: two need
files made with LibreOffice Impress (`FP_OFFICE_FIXTURES`), and the screenshot gallery runs on demand (`SCREENS=1`).

The tests use an HTTPS origin, like the hosted product. Browsers provide `crypto.randomUUID` only on HTTPS or
localhost, so the slideshow does not start in a standalone editor served over plain HTTP from another host.

- **`e2e/slides.spec.ts`**
  - Add, duplicate, delete, reorder (keyboard and drag), skip, undo and redo.
  - Layouts, themes, backgrounds and page size.
  - Master edits appearing on slides and thumbnails.
- **`e2e/editing.spec.ts`**
  - Text boxes: draw one, type, bold, undo and redo.
  - Mouse move, resize and rotate (15° snap); numeric position and size; nudging.
  - Marquee selection, align, group and ungroup, copy and paste, delete.
  - Connectors that follow a moved shape.
  - Tables: typing in cells and Tab between cells. Charts: the data dialog.
  - Images: upload, aspect lock and crop handles.
  - Speaker notes.
  - Switching the app to dark mode leaves the slide pixels unchanged.
- **`e2e/clipboard.spec.ts`**: tables pasted from Spreadsheets, Documents, Excel, LibreOffice and Word, hostile markup, and the limits. The markup is written in the test, not copied from those programs. The page has the content security policy of the workspace.
- **`e2e/files.spec.ts`**
  - PPTX and ODP: export, validate the package, re-import, and check the objects are still editable.
  - PDF page count.
  - Native JSON round trip and the fidelity report.
  - Autosave restoring after a reload; named versions saved and restored.
- **`e2e/content.spec.ts`** (unit tests: `tests/content.test.ts`): content of other applications, from two providers that the editor does not know, under the Shell's content policy: insertion, live and fixed, refresh, copy and paste, slideshow and files.
- **`e2e/unknown.spec.ts`** (unit tests: `tests/unknown-content.test.ts`): objects and fields of a later release stay unchanged while a deck is edited, saved, restored, presented and exported, and a file of a newer version is refused.
- **`e2e/show.spec.ts`**
  - Slideshow: keyboard and mouse navigation, hidden slides skipped, go to slide number, exit.
  - Animation steps.
  - Presenter view: notes, next preview, and timer pause and reset.
  - Transition and animation previews.
- **`tests/show-windows.mjs`**: the presenter and audience windows of the native build in one browser, with the workspace and the service simulated: staying in step, reloads, an unavailable service, lost access, a stored presentation that cannot be read, changes by members, and the messages between the windows. It also checks that an import shows its report in the new presentation, that pictures are shown and exported, that the page answers while large pictures are exported, that text has its formatting, and that text which replaces all text keeps it. A table of edits (typing, Enter, Shift+Enter, Backspace, Delete, paste and cut at each kind of place, with undo and redo) compares the stored text with what is expected, in objects and table cells. Speaker notes and the fields of an object are ordinary text fields of the browser and not part of it. Selecting an object or opening its text stores nothing. Like `tests/settings-browser.mjs`, it runs in Chromium and Firefox with the content security policy that the platform's Gateway sends. The command is in `.github/workflows/ci.yml`.
- **`e2e/perf.spec.ts`**: performance with the 300-slide deck (see PERFORMANCE.md).
- **`e2e/smoke.spec.ts`**: the editor loads; it stays usable at 768 px and 390 px widths with no horizontal overflow.

`SCREENS=1 npx playwright test e2e/screens.spec.ts` saves screenshots of the
main screens to `test-results/screens/` for visual review.
