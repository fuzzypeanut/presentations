# PRD 0071 — Presentations settings

Status: **Done** for Presentations on AMD64. Implements the [shared Office requirements](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0071-office-settings-levels.md) in the standalone editor. O-2, the default page setup, applies to Documents only. Installing a signed release is part of [PRD 0052](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0052-component-repositories.md).

| Requirement | Expected behavior | Verification |
| --- | --- | --- |
| O-1 | Signed settings, scoped storage, revision checks, idempotent changes and authorized diagnosis | `tests/manifest.sh`, Rust tests and `tests/run-settings.sh` |
| O-3 | A browser choice is imported only if the member has none on the server, then removed locally. Other browsers read the saved value. | `tests/settings-browser.mjs` and `tests/preferences.test.ts` |
| O-4 | When settings cannot be read, the editor opens with the last known values and shows a warning above it. | `tests/settings-browser.mjs` |

## Behavior

- All settings are personal: grid, snap to grid, smart guides, rulers, guides, speaker notes and their height, format options, grid size and theme.
- The theme setting is named `theme` and accepts `system`, `light` or `dark`, as in Documents and Spreadsheets. `system` is the default and follows the workspace theme. Members can change it under **View > App theme**.
- A change sends only the values that differ, so unchanged defaults are not stored.
- The earlier editor stored the theme `light` with every save, although it had no effect when hosted. It is not imported.
- The last known values are cached by organization and member. If a browser choice has not been imported yet, it is used and kept for the next attempt.
- The application can add settings receipts and audit rows but cannot change or remove them. Diagnosis records do not contain values.
- The standalone editor keeps its browser preferences.

## Verification on 2026-12-27

These checks passed locally on AMD64 with the platform at `03cc2137db6d0cd5290253c8be7d723251dcbed3`. The pull request workflow runs them too.

- The Docker builds in README.md, with their Rust tests and 45 web tests. One Office client fixture test was skipped because it needs a fixture directory.
- `tests/manifest.sh` signs the native module and settings declarations with a temporary key and a synthetic image digest.
- `tests/run-settings.sh` runs the application against PostgreSQL and Authorization, restarts it, and validates live responses against the settings v1 schemas. It also starts a second deployment for another organization on the same database: one account keeps separate settings and diagnoses in each (0066 S-11).
- `tests/settings-browser.mjs` mounts the built library and editor in separate Chromium contexts with simulated settings and presentation services.
