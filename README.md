# slidescan — Slide Scan Inventory

A one-time, standalone tool for inventorying the SlideSnap X1 slide scans
(Sony A5100, RAW + JPEG) before they go into Tedography. It is deliberately
separate from Tedography: nothing here touches Tedography's code or database.
When the slide project is finished, this folder and the reports folder can be
archived or deleted.

This is **step 1 (Inventory)** of the slide workflow. It tells you what files
exist, which ARW and JPEG belong to the same camera exposure, and where
anything departs from that. It does not detect visual duplicates, reject
photos, edit images or import anything. Those are later phases.

## Read-only guarantee

The tool only lists directories, reads file information and reads file
contents (to hash and check them). It never writes, renames, moves or
deletes anything under the source root, and never modifies file metadata.
(Reading a file can update its last-*access* time, which is ordinary
filesystem behavior; modification times are never changed.)

Everything it produces goes in the reports folder.

## Setup

```bash
cd ~/src/slidescan
pnpm install
```

Settings are in `slidescan.config.json`:

| Setting | Meaning |
|---|---|
| `sourceRoot` | Folder containing the scan folders (`/Volumes/ShMedia/Tedography/Slide Scans`) |
| `reportsDir` | Where reports and the database go (`~/src/slidescanReports`) |
| `excludeDirs` | Optional folders (relative to the source root) to skip |

Any of these can be overridden per command with `--root`, `--reports` and `--db`.
The database defaults to `<reportsDir>/inventory.sqlite`.

## Commands

```bash
pnpm inventory scan            # inventory the collection and write reports
pnpm inventory verify          # same, but re-hash and re-check every file
pnpm inventory report          # rewrite the reports from the database (no scanning)
pnpm inventory issues          # list open issues (--type, --severity, --folder, --all)
pnpm inventory show DSC02587   # one capture and its files (also accepts capture/file ids)
pnpm inventory dismiss <issue-id> --note "checked; fine"
pnpm inventory reopen <issue-id>
pnpm inventory runs            # history of inventory runs
```

`scan` exits with 0 when the run completed cleanly and pairing validation
passed, 2 when it completed but found problems, 130 if interrupted.

### Repeat runs and interruption

- The first scan reads every byte (about 126 GB). Later scans re-read only
  files whose size or modification time changed, so they take seconds.
  `verify` ignores that shortcut and re-reads everything, to prove no file
  has changed.
- Each file's result is saved as soon as it is examined. Ctrl-C stops after
  the files in progress; running `scan` again picks up where it left off.
- Files that disappear are never deleted from the database. They are marked
  missing and reported. Files that reappear are matched back to their records.
- If the whole collection moves (a new drive or folder), point `--root` (or
  the config) at the new location: records are matched by path relative to the
  root, so every id is kept. If a folder inside the collection is renamed,
  its files are reported as missing plus new files, with a
  `possible-relocation` warning naming the byte-identical match. Nothing is
  merged automatically.

## Phase 2: duplicate detection and visual culling (in progress)

Design: [docs/PHASE2_DESIGN.md](docs/PHASE2_DESIGN.md). Stage A (cache and
slide-area detection) and Stage B (neighbor duplicate detection and
calibration) are implemented:

```bash
pnpm inventory features        # thumbnails, slide boundary, deskewed crop, hashes, quality measures
pnpm inventory contact-sheet   # contact sheet of ~140 representative captures + slide-area-exceptions.csv
pnpm inventory neighbors       # compare each capture with the next 4: aligned, then film-level (grain, dust)
pnpm inventory calibration     # calibration sheet with label buttons, suggested repeat groups, accuracy
pnpm inventory labels <file>   # import labels downloaded from the calibration sheet, show accuracy
pnpm inventory jam-review      # jam review page: unconfirmed repeats/possibles with 1:1 crops
pnpm inventory review          # review screen at http://127.0.0.1:4510/ (Duplicates, Grid, Loupe)
pnpm inventory decisions       # export decisions.csv/.json (every capture) and check integrity
pnpm inventory rescans         # collection-wide search for the same slide scanned again (any distance apart)
pnpm inventory final-report    # re-hash every source file against the inventory, write reports/final/phase2-report.html
```

- Neighbor pairs are suggestions only: `repeat` (same film exposed again),
  `possible` (needs a look), `similar` (same scene, different photograph) or
  not alike. Nothing is marked Duplicate until a person decides (Stage C+).
- Results are stored per `detector_version` in `pair_scores`; earlier versions
  are kept for comparison. Labels (`calibration_labels`) are never changed by
  detection.
- The film-level check reads the original JPEGs read-only (needs the scan
  drive) and refuses a JPEG whose hash no longer matches its features.

- Everything goes in `<reportsDir>/cache` (thumbnails, crops) and the database
  table `capture_features`. The command refuses a cache folder inside the
  source root, and originals are only ever opened read-only.
- Features are keyed by the JPEG's SHA-256 and a feature version: unchanged
  captures are skipped, a changed JPEG is refused until `scan` has recorded it,
  and Ctrl-C keeps finished captures.
- Slide-area status is `ok`, `low-confidence` (with reasons) or `failed`
  (e.g. a possibly blank frame). Flags and quality measures are advisory and
  never reject anything.



- **Folder (batch).** Each folder that directly contains files, e.g. `T001` or
  `TBatch-3`. Folders are scanning batches (provenance), not albums.
- **File.** One file on disk, with a stable `file_…` id, its SHA-256, and
  metadata read by ExifTool.
- **Capture.** One camera exposure, with a stable `cap_…` id. For this
  collection a valid capture is exactly **one ARW and one JPEG with the same
  name (ignoring case) in the same folder**. Files are never paired across
  folders. A capture keeps its id as its files come and go.
- **Capture ≠ photograph.** Scanner jams sometimes captured one slide several
  times. Those are separate, valid captures here; spotting them is the next
  phase's job.
- **Camera dates are meaningless.** The scans were made December 2–4, 2026,
  but the camera's clock was about 259 days behind, so `DateTimeOriginal` (and
  the files' modification times, which come from the same clock) read March
  18–20, 2026. They are recorded as-is, labeled "camera clock" in reports, and
  never treated as either the scan date or the photograph's date. They are
  still useful for comparing the two files of a pair with each other.

## What is checked

| Check | How |
|---|---|
| Content hash | SHA-256, streamed (large files never loaded into memory) |
| JPEG readability | Decoded with libvips; a truncated or damaged JPEG fails |
| ARW readability | ExifTool must identify it as ARW, and every declared image block (raw data, preview, thumbnail) must end within the file, which catches truncation. The raw sensor data itself is not decoded. |
| Metadata | DateTimeOriginal, make, model, Sony internal serial number, shutter count, dimensions, orientation |
| Pair consistency | ARW and JPEG must agree on DateTimeOriginal, model, serial number and shutter count |
| Later edits | ARW and JPEG modification times must be within 2 minutes of each other |

## Two separate verdicts

- **Inventory execution status**: *Completed* or *Completed with errors*.
  "Errors" means something could not be examined properly: unreadable or
  invalid files, metadata failures, unreadable folders, missing or changed files.
- **Pairing validation**: *Passed* only if every image file present belongs to
  exactly one valid ARW+JPEG capture and no pairing conflicts remain.

## Issue types

| Type | Severity | Meaning |
|---|---|---|
| `missing-jpeg` | error | ARW with no JPEG of the same name in its folder |
| `missing-raw` | error | JPEG with no ARW of the same name in its folder |
| `ambiguous-pairing` | error | More than one ARW or JPEG with the same name in a folder |
| `pair-metadata-mismatch` | warning | ARW and JPEG disagree on capture time, model, serial or shutter count |
| `modified-after-capture` | warning | One file of a pair was saved more than 2 minutes after the other (the camera writes both together), so another app may have re-saved it. Compare with the backup. |
| `unreadable-file` | error | File could not be read, decoded, or is truncated |
| `metadata-failed` / `metadata-missing` | error / warning | ExifTool failed, or expected camera fields are absent |
| `file-missing` | error | Previously inventoried file no longer found (record kept) |
| `possible-relocation` | warning | A missing file's exact bytes exist at another path |
| `content-changed` | error | A file's contents changed since it was inventoried |
| `identical-content` | warning | Byte-identical files at different paths (each keeps its own record) |
| `duplicate-filename` | info | Same filename in more than one folder (not proof of anything) |
| `non-image-file` | info | Something other than ARW/JPEG (e.g. the tray spreadsheet) |
| `walk-problem` | error | A folder or file could not be listed |
| `skipped-symlink` | info | A symbolic link was found and not followed |

Hidden files (`.DS_Store`, macOS `._…` AppleDouble files) are ignored.
Issues that stop applying are marked *resolved*, never deleted. Dismissed
issues stay dismissed.

## Reports (in the reports folder)

All are regenerated from the database on every `scan` or `report`. Nothing is
ever read back from them, so regenerating can't lose anything.

| File | Contents |
|---|---|
| `summary.txt` | Human-readable summary, folder table and issue counts |
| `summary.json` | The same, structured (`summaryVersion`) |
| `folders.csv` | One row per folder |
| `captures.csv` / `captures.json` | Manifest: one row per capture with both files' ids, paths, hashes and status (`manifestVersion`). This is what later phases build on. |
| `files.csv` | One row per file with all recorded metadata |
| `issues.csv` | Open and dismissed issues, errors first |
| `inventory.sqlite` | The database itself (source of truth) |

## Code layout

```
src/cli.ts        command-line entry point
src/config.ts     settings
src/db.ts         SQLite schema (node:sqlite) and migrations
src/walk.ts       read-only directory traversal
src/examine.ts    hashing, ExifTool metadata, readability checks
src/pairing.ts    RAW/JPEG pairing rules
src/scan.ts       the inventory run
src/issues.ts     exception detection and reconciliation
src/summary.ts    summary statistics
src/reports.ts    report files
test/             automated tests (pnpm test)
```

`pnpm test` runs the acceptance tests on synthetic folders. Three extra tests
use a real ARW/JPEG pair from the collection and are skipped when the scan
drive isn't connected. `pnpm typecheck` checks types.
