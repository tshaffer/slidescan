# Phase 4: import into Tedography — implementation plan

Status: **draft for review, December 8, 2026. Not implemented.**
Agreed by Ted and ChatGPT in the December 8 design discussion. See
`slidescanReports/PILOT_PLAN_2026-12-08.md` for the reasoning behind it. The approved
user-facing guide is `docs/SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md`; update it after the pilot.

## 1. Settled decisions

1. **Slides/Scans is never written by anyone.** It's the immutable master archive (ARW + camera JPEG).
2. **Tedography gets its own copies of the ARWs,** in a separate storage root: `slides` → `/Volumes/ShMedia/Tedography/Slides/Library`.
   - It's separate from the main `Media` root, so the copies never appear in Tedography's ordinary Import dialog.
   - Tedography owns everything in it, including its `.tedography-display/` and `Trash/` folders.
3. **SlideScan copies ARWs only.** Each manifest entry points at its display image where it already lives:
   - `Slides/Processed` (renders);
   - `Slides/Cleaned` (accepted automatic cleanups);
   - `Slides/Hand Edits` (hand restorations).

   Tedography copies that file into its own storage and checks its hash. SlideScan never writes a JPEG into `Slides/Library`.
4. **Import first, restore later.** A restored image replaces a slide's display through a rebuilt manifest and Tedography's **replace displays**, so each slide stays one Tedography photo. The Edit Queue is only for a deliberately separate edited version.
5. **The pending flags become albums,** one manifest per group:

   | Group | Cull state | Tedography album |
   |---|---|---|
   | keep | Keep | the album Ted chooses at import |
   | tone | Pending: tone only | Needs Tone |
   | restoration | Pending: cleanup only | Needs Restoration |
   | both | Pending: tone and cleanup | Needs Tone and Restoration |

   Pending slides Ted doesn't want are discarded in the cull screen first.
6. **After import, Tedography decides whether a slide stays.** SlideScan's Keep means "eligible for import", not "must exist in Tedography".
7. **First a pilot in an isolated copy of Tedography,** using exactly the commands and code the real import will use. Then a review of the results. Only then the real import.
8. **All slide folders live under one parent,** `/Volumes/ShMedia/Tedography/Slides/` (Ted, December 8):

   ```
   Slides/
     Scans/        master archive (was Slide Scans), read-only
     Processed/    SlideScan renders (was Slide Processed)
     Cleaned/      automatic speck cleanups (was Slide Cleaned)
     Hand Edits/   hand restorations and their working files (was Slide Hand Edits)
     Library/      Tedography's "slides" storage root: ARW copies (new)
     Pilot/        the isolated pilot's files (new; removed after review)
   ```

   The parent is **not** a Tedography storage root; only `Library/` is. Otherwise Tedography's Import dialog would offer everything in `Scans/` as importable photos.

## 1a. Step 0: move the folders (before any implementation)

**Done December 8, 2026, at 9:34 AM, with Ted's go-ahead:**
- **Database backup:** `backups/inventory-before-folder-move-20261208-0934.sqlite`.
- **File counts identical before and after:** 9,321 / 3,895 / 493 / 6.
- **`scan`:** 9,252 valid, no open errors or warnings.
- **`final-report --quick`:** source unchanged (9,254 files; 0 missing, 0 changed, 0 folders changed).
- **`process-render`:** 3,894 current, 0 rendered.
- **typecheck and 169 tests:** pass.
- **SlideScan's settings:** `slidescan.config.json`, the defaults in `src/config.ts`, the help text and the test sample paths now use the new folders.

The move is done once, with Ted's go-ahead, and checked before anything else. It's a rename on the same drive: no file is rewritten, copied or opened for writing.

1. **Stop everything first:** no SlideScan server or command running, and Tedography not running. Back up the database (`VACUUM INTO`).
2. **Create `Slides/`, then rename the four folders into it** with `mv -n` (never overwrite), one at a time, checking each:
   - `Slide Scans` → `Slides/Scans`
   - `Slide Processed` → `Slides/Processed`
   - `Slide Cleaned` → `Slides/Cleaned`
   - `Slide Hand Edits` → `Slides/Hand Edits`
3. **Update `slidescan.config.json`** (`sourceRoot`, `processedDir`, and a new `cleanedDir` and `handEditsDir`). The database stores paths relative to these folders, so no record changes.
4. **Verify:**
   - `scan` reports no new, missing or changed files;
   - `final-report --quick` passes;
   - `process-render` finds every render current;
   - the cleanup sheet's images still load.
5. **Ted checks that his backup tool handles the renamed folders.** The SHAFFEROTO copy keeps its own layout; it may need its paths updated, or may see the folders as new.
6. **Notes:**
   - The old `tedography-manifest.json` from Phase 3 (in `Processed/`) has stale contents anyway. It's replaced by `stage-import`'s manifests and is left as a record.
   - The `~/Desktop` test folders aren't affected.


## 2. Component 1: registered display images

The goal: an approved cleaned or hand-edited JPEG takes the place of the slide's render in every later manifest, so the old render can never come back.

### Data

A new table, `display_replacements`, with one row per capture:
- **capture ID**
- **kind:** `cleaned` (from `Slides/Cleaned`) or `hand` (from `Slides/Hand Edits`)
- **path:** relative to its folder
- **SHA-256, width and height**
- **note**
- **work files:** paths of the PSD or other working files, as a JSON list
- **when it was registered**

Every register and unregister is also appended to a log table, so the history is kept and Z-style undo is possible.

### Commands

**`display-register <batch/stem> <file> [--work <path>…] [--note "…"]`**
- **The file must be inside `Slides/Hand Edits`.** Hand edits are kept there permanently, so Tedography's copy is never the only one.
- **Checks before anything is recorded:**
  - it's a JPEG that fully decodes;
  - it's at least 1,000 px on its long side;
  - its EXIF orientation is absent or 1 (already upright, like SlideScan's renders);
  - the capture is a Phase 3 slide.
- **Then it records the file's SHA-256.**
- **Replacing an existing registration** needs `--replace`, and the old one stays in the log.

**`display-unregister <batch/stem>`:** the slide goes back to its render. This is logged.

**`display-list [--batch <name,…>]`:** read-only. It lists every JPEG in `Slides/Hand Edits` (working files are listed with their JPEG) by status:
- **registered:** the slide's current display; don't delete.
- **superseded:** registered before and since replaced or unregistered. Safe to delete, though kept by default as history.
- **never registered:** safe to delete.
- **registered but missing or changed:** an error to fix before the next `stage-import`.

It also lists registered `cleaned` files from `Slides/Cleaned`, with the same statuses. Deleting is always done by Ted in Finder; SlideScan never deletes hand edits. A file already imported into Tedography is unaffected by deleting it here, because Tedography keeps its own copy.

**`cleanup-accept <choices file>`:** reads the cleanup sheet's **Copy choices** output.
- Every slide marked "Use cleaned" is registered as `cleaned`, with the SHA of its file in `Slides/Cleaned`.
- "Needs hand fix" slides are listed but not registered.

### Guards

- **The manifest refuses a changed file.** If a registered file is missing, or its SHA differs from the one registered, that slide gets an error and is left out of the manifest. It never falls back to the render silently.
- **`cleanup-run --force` refuses to overwrite a registered cleaned file.**
- **`process-render` is unaffected:** it writes only to `Slides/Processed`. The registration, not the render, decides what the manifest uses.

## 3. Component 2: `stage-import`, the copy-and-manifest command

```
pnpm inventory stage-import --root-id <id> --root <dir> --group <keep|tone|restoration|both>
                            [--batch <name,…>] [--only <batch/stem,…> | --only-file <list>] [--dry-run]
                            [--restore <batch/stem,…>]
```

The same command serves the pilot (`--root-id slidepilot --root /Volumes/ShMedia/Tedography/Slides/Pilot/originals`) and the real import (`--root-id slides --root /Volumes/ShMedia/Tedography/Slides/Library`).

### Selection

- **Every Phase 3 slide in the requested group,** from its cull state, across all batches.
- **Narrowing:** `--batch` limits the selection to the named batch folders (e.g. `--batch T001,T002`); `--only` limits it to named slides. They can be combined.
- **Batch-by-batch imports:** these are just runs with `--batch`. Each run writes its own manifest, and a slide already copied in an earlier run is reused.
- **Every selected slide must be approved in Phase 3, with a current render.** Otherwise it's an error, and it's left out.

### Copy registry

A new table, `import_copies`, keyed by **root ID + capture ID**. It records:
- the root's path;
- the relative path (`<batch>/<stem>.ARW`);
- the expected SHA-256 and size;
- when the copy was made.

A separate table, `import_roots`, records each root ID's path. If the same root ID is used with a different path, that's an error. **Pilot and production state never mix.**

### For each selected slide

| State | Action |
|---|---|
| No copy recorded, no file at the destination | Copy from Slides/Scans (to a temp name in the same folder, verify the SHA-256, rename; never overwrite), then record it |
| No copy recorded, file already at the destination | Use it if its SHA matches the inventory, and record it; otherwise an error. It's never overwritten |
| Copy recorded, file present, SHA matches | Reuse; nothing written |
| Copy recorded, file present, SHA differs | Error; left out of the manifest |
| Copy recorded, file **missing** (e.g. Tedography trashed it) | Reported as *missing* and **left out of the manifest**. It's copied again only with `--restore` for that slide |

**Also:**
- **Re-hashing reused copies:** every run re-hashes them. With `--quick`, it checks size and modification time only.
- **What it may write:** ARWs into the root, and rows in the two tables. It never deletes or moves anything in the root.
- **Where it refuses to write:** a root that's inside `Slides/Scans`, `Slides/Processed`, `Slides/Cleaned` or `Slides/Hand Edits`, or the reverse.
- **Source checks:** every copy reads from Slides/Scans only after checking the source file's SHA against the inventory.

### Manifest

The manifest is written to `<reports>/import/<root-id>/<group>-<timestamp>.json`. It's never written inside the root.

Its format is the existing `tedography-supplied-display-manifest` v1, reusing `writeManifest`:
- `storageRootId`: the root ID.
- `originalRelativePath`: `<batch>/<stem>.ARW`.
- `originalSha256`: from the inventory.
- `displayPath`: an **absolute path** to the registered replacement if there is one, otherwise the render in `Slides/Processed`.
- `displaySha256`: re-hashed at manifest time.
- `externalId`: the SlideScan capture ID.
- `historicalDate`: null.

### Report

Each run writes a report beside the manifest, `stage-import-<timestamp>.txt` (plus JSON). It lists counts and per-slide lines:
- copied, reused, restored;
- missing and excluded;
- errors;
- the display source used (render, cleaned or hand).

A dry run reports the same, with no copies made and no rows written.

## 4. Tests

These are added to the existing test suite, using temporary folders and a temporary database:

**Registration**
1. Register a hand edit, and the manifest uses it. Unregister, and the manifest uses the render again.
2. A registered file whose SHA has changed, or that's missing, is an error and is left out. It never falls back.
3. Registration refuses a file outside `Slides/Hand Edits`, a non-JPEG, a small image, or EXIF orientation ≠ 1.
4. `cleanup-accept` registers "Use cleaned" choices. `cleanup-run --force` won't overwrite them.

**Copying**

5. The first run copies and verifies. A second run reuses everything, writes nothing, and produces the same manifest.
6. A destination file with the wrong SHA is an error, the file is untouched, and the slide is left out.
7. A recorded copy that's deleted (simulated Trash) is reported missing and left out. `--restore` copies it back.
8. A file already present but never recorded is adopted if its SHA matches.
9. **Two roots stay independent:** a missing copy in one root doesn't affect the other. The same root ID with a different path is refused.

**Safety**

10. Copying never writes to the source tree. Like the earlier phases' tests, this checks that the source tree is byte-identical afterward.
11. Roots inside the protected folders are refused.

**Groups and manifests**

12. **Groups:** keep, tone, restoration and both select by cull state. A slide is never in two group manifests.
13. **`--batch`** selects only the named batches, and combines correctly with `--only`. An unknown batch name is an error.
14. **`display-list`** classifies registered, superseded, never-registered, and missing or changed files correctly, and writes nothing.
15. **Manifest fields:** absolute display paths, SHAs re-hashed, capture IDs present.
16. **Tedography accepts the manifest.** This isn't a SlideScan test, since Tedography's code isn't touched: it happens in the pilot. Tedography's Import dialog always runs a dry run first, and that dry run checks every entry, including display files outside the root given as absolute paths (ChatGPT's point 1). The import then confirms the copy into `.tedography-display/` and the hash check.

## 5. The pilot

### Slides

About 8 approved keepers:
- a plain 180° slide;
- a 90° slide;
- a mirrored slide;
- a cut-off slide;
- a slide with a manual crop;
- **TBatch-2/DSC04579,** which has Ted's hand-cleaned JPEG;
- one slide each from two other batches.

Plus **3 pending slides** (one tone, one cleanup, one both), so the album groups can be tested.

### Isolated Tedography

**What it uses:**
- **Folder:** `/Volumes/ShMedia/Tedography/Slides/Pilot/`, with `originals/`, `derived/`, `edit/`, `edit-export/` and `edit-return/`.
- **Database:** a separate one, `tedography_pilot`, on the same cluster, set with environment variables at startup:
  - `MONGODB_URI` (database name changed);
  - `TEDOGRAPHY_STORAGE_ROOTS=slidepilot|Slide Pilot|/Volumes/ShMedia/Tedography/Slides/Pilot/originals`;
  - the derived and Edit Queue paths;
  - the people pipeline off.
- **No change to `.env`.**

**Checks before starting:**
- Ports 4000 and 3000 are free, and no Tedography process is running.
- Print the pilot API's effective settings (database name, storage roots, derived root, edit paths) and confirm none of them points at the production database, `Media` or `Slides/Scans`.

**Start:** the pilot API on port 4000, and the web app as usual.

**Afterward:** stop the pilot API, then start Tedography normally and confirm the production library loads.

**Keep the pilot database and folder** until the results are reviewed. Delete them only with Ted's OK.

### Steps

Claude prepares; Ted runs every import from Tedography's Import dialog.

1. **`stage-import` dry run, then the real run, into `slidepilot`:** keep group, plus the 3 pending slides in their groups.
2. **Import the keep manifest into a "Slide Pilot" album.** Check:
   - one photo per slide;
   - the ARW is the original;
   - the display is correct and upright;
   - the date is unknown;
   - scanner role;
   - `externalSourceId` = capture ID;
   - the display copies are in `originals/<batch>/.tedography-display/`.
3. **Import the same manifest again:** everything is `AlreadyImported`.
4. **Import the tone, restoration and both manifests** into their albums. Each slide ends up in exactly one album.
5. **DSC04579 replacement:**
   1. Register Ted's hand-cleaned JPEG.
   2. `stage-import` again: DSC04579 now has the hand edit as its display, and every ARW is reused.
   3. Import with **replace displays**: same photo, new display, albums and metadata unchanged, old display in the pilot `Trash/`.
   4. `process-render` plus `stage-import` again, then import: `AlreadyImported`, and the display is still the hand edit.
6. **Trash a slide in the pilot Tedography,** then `stage-import`: reported missing and left out of the manifest. Then `--restore` it, and re-import.
7. **Edit Queue round trip on one slide:** export the ARW, edit in Camera Raw or Lightroom, return the `_edited` file. It arrives as a separate photo and keeps the slide's unknown date and location.
8. **Source check:** `final-report --quick` confirms Slides/Scans is unchanged.

### Report

Pass or fail for each step, with screenshots, for Ted and ChatGPT to review.

## 6. After a successful pilot (not part of this work)

- **Ted's OK, then** add `slides|Slides|/Volumes/ShMedia/Tedography/Slides/Library` to Tedography's `TEDOGRAPHY_STORAGE_ROOTS`.
- **Confirm** that Tedography's backup covers `/Volumes/ShMedia/Tedography/Slides/Library`.
- **`stage-import` per group into `slides`,** then Ted imports each manifest.
- **The pending slides** can join later with the same command, once Ted has decided on them.
- **Restorations over time:** register the file, run `stage-import`, then import with replace displays.

## 7. Out of scope

- No Tedography code changes.
- No keyword support in the manifest (albums instead).
- No XMP sidecar generation, unless Ted's Camera Raw test succeeds. That's a separate decision.
- No dating.

## 8. Estimate

**Sizes:**
- Step 0, the folder move: no code beyond the config change; about an hour including checks.
- Component 1, with `display-list`: about 300 lines.
- Component 2, with `--batch`: about 430 lines.
- Tests: about 480 lines.

Most of it reuses the existing inventory, hashing and manifest code. The pilot preparation takes an hour or two of setup and checks, plus Ted's import steps.
