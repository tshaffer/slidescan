# The Slides folders

**Written December 8, 2026**, from the folders' actual contents and the SlideScan and Tedography code on that date.

All slide files live under `/Volumes/ShMedia/Tedography/Slides/`. The parent folder itself isn't a Tedography storage root. Only `Slides/Library` is (root id `slides`).

| Folder | What it holds | Size (Dec 8) | Can it be recreated? | Backed up by backerUpper |
|---|---|---|---|---|
| [`Scans`](#scans) | Master archive: every slide's ARW and camera JPEG | 139 GB | **No** | Yes: Slide Scans |
| [`Processed`](#processed) | SlideScan's renders: upright, cropped, toned JPEGs | 15 GB | Yes, by `process-render` | No |
| [`Cleaned`](#cleaned) | SlideScan's automatic speck removals | 2.0 GB | Yes, by `cleanup-run` (unless registered) | No |
| [`Hand Edits`](#hand-edits) | Your finished restorations and their working files | 18 MB | **No** | Yes: Slide Hand Edits |
| [`Library`](#library) | Tedography's slide storage: copied ARWs and Tedography's own display copies | empty | Partly; Tedography's history isn't | Yes: Slides Library |
| [`Pilot`](#pilot) | The isolated Phase 4 pilot's Tedography files | 602 MB | Not needed | No (temporary) |

**Not in this folder:**
- **SlideScan's database and reports** are in `~/src/slidescanReports`: `inventory.sqlite`, the import manifests in `import/`, the review sheets, and backups.
- **Tedography's derived files** (thumbnails and display JPEGs it generates itself) are under `TEDOGRAPHY_DERIVED_ROOT`.

---

## Scans

`/Volumes/ShMedia/Tedography/Slides/Scans` — **the master archive. Read-only to everything.**

**What's in it:**
- One folder per slide tray, named for its batch: `T001`–`T008`, `TBatch-1`–`TBatch-10`, `TAaron-1`, `TAaron-2`.
- In each tray folder, a pair per slide: the Sony camera's `DSC#####.ARW` RAW file and its `DSC#####.JPG`, as captured when the slide was photographed. There are 4,626 pairs (9,252 files).
- `Slide_Tray_Inventory.xlsx`: your spreadsheet listing the trays.
- `~$Slide_Tray_Inventory.xlsx` appears only while Excel has the spreadsheet open. It's Excel's lock file, not a scan.

**Who writes it:** only you, when adding scans from a scanning session. No program writes here. SlideScan checks that every path it writes to is outside this folder, and refuses otherwise.

**Who reads it:**
- **SlideScan:**
  - the Phase 1 inventory hashes every file;
  - analysis and culling read the camera JPEGs;
  - `process-render` renders from the camera JPEGs;
  - `stage-import` copies the ARWs into `Library`;
  - `final-report` checks that nothing has changed.
- **backerUpper** copies it to SHAFFEROTO (`TedographyBackups/Slides/Scans`). rsync only reads the source.
- **Tedography never reads it.** It gets its own copies of the ARWs in `Library`.

**Who deletes from it:** nobody. Don't delete or rename files here, even ones for slides you've discarded:
- SlideScan's inventory records every file's hash, so a change shows up in `final-report` as missing or changed;
- `stage-import --restore` copies trashed slides back from here.

**Also relevant:**
- **Camera dates are wrong.** The ARW and JPEG dates come from the camera's clock on the scanning day, not from when the slide was taken.
- **Leave its permissions as they are.** SlideScan's protection is in its code, not in Finder settings.
- **`final-report --quick`** checks sizes and times. A full `final-report` re-hashes every file.

---

## Processed

`/Volumes/ShMedia/Tedography/Slides/Processed` — **SlideScan's renders.**

**What's in it:**
- `<batch>/<stem>.jpg`: one render per slide you kept in Phase 2 (3,894). Each is turned upright, un-mirrored, straightened, cropped to the slide, and toned, with EXIF orientation 1. It's made from the camera JPEG, not the ARW.
  - About 720 of these belong to slides you later discarded in the cull. They stay here, but are never staged for import.
- `tedography-manifest.json`: the Phase 3 manifest from `process-final`. It's out of date and kept only as a record. Phase 4's `stage-import` writes its own manifests to `~/src/slidescanReports/import/` instead.

**Who writes it:** SlideScan only.
- **`process-render`** writes renders. A render is redone only when the slide's settings (crop, orientation, tone) changed, or with `--force`. Each is written under a temporary name and renamed into place.
- **`process-sheet`** renders the checkpoint sample of about 100 slides.
- **`process-final`** wrote the manifest.

**Who reads it:**
- **SlideScan's review screens and sheets** show the renders.
- **`cleanup-run`** reads them as the starting point for `Cleaned`.
- **`stage-import`** puts a render's path in the manifest when the slide has no registered cleaned or hand-edited display. It checks that the render is current and approved.
- **`display-register`** compares each hand edit with the slide's render.
- **Tedography** reads a render once, during a manifest **Import**, to make its own copy in `Library`. **Check** only reads it to verify its hash.
- **You** read them as the starting point for a hand edit (Workflow B in the user guide).

**Who deletes from it:** nobody. Nothing removes renders, including those of discarded slides. Deleting one is harmless (`process-render` makes it again), but don't overwrite one by hand: save edits in `Hand Edits` instead.

**Also relevant:**
- **A re-render doesn't change what Tedography shows.** Tedography keeps its own copy, so a new render reaches Tedography only through a narrow `stage-import` and a **Replace changed displays** import.
- **A slide with a registered display** keeps that display in every later manifest, however often it's re-rendered.

---

## Cleaned

`/Volumes/ShMedia/Tedography/Slides/Cleaned` — **automatic speck removal.**

**What's in it:** `<batch>/<stem>.jpg`, one for each slide in the "Pending: cleanup" groups (486 slides: restoration 479, plus both 7). Each is the render with SlideScan's automatic dust and speck removal applied, at the same size. The before/after review sheet and `cleanup.json` (which records each file's hash and the render it came from) are in `~/src/slidescanReports/cleanup/`, not here.

**Who writes it:** SlideScan's `cleanup-run`, under a temporary name then renamed. It **refuses to overwrite** a cleaned file that's registered as a slide's display (`display-unregister` first to clean it again).

**Who reads it:**
- **The cleanup review sheet** shows before and after.
- **`cleanup-accept`** registers the ones you marked **Use cleaned**. It checks that each file still matches its hash and was made from the slide's current render.
- **`stage-import`** points the manifest at a registered cleaned file.
- **Tedography** copies it during Import.

**Who deletes from it:** nobody. Unaccepted files simply stay unused. Deleting one is harmless unless it's registered: then that slide becomes an error in the next `stage-import`, and is left out rather than falling back to the render. `display-list` shows which are registered.

---

## Hand Edits

`/Volumes/ShMedia/Tedography/Slides/Hand Edits` — **your restorations. Can't be recreated.**

**What's in it:**
- Finished display JPEGs, in batch folders: `TBatch-2/DSC04579-edit.jpg`.
- Their working files: Photoshop PSDs, and working ARW copies with Camera Raw `.xmp` sidecars, e.g. in `<batch>/work/`.
- Notes such as `TBatch-2/README.txt`.

Today it holds:
- `DSC04579-edit.jpg` (registered, the pilot's real edit);
- `DSC04579.JPG` (a Dust Magic trial output, never registered);
- `DSC04587.JPG` (a hand-cleaned file for a slide later rejected);
- a README.

**Who writes it:**
- **You**, from Photoshop, Lightroom, Camera Raw or another editor.
- **SlideScan's `raw-edit`**, only in `<batch>/work/` (or a `--dest` you name): it copies a slide's ARW there (verified, never overwriting) and writes a Camera Raw sidecar (`<stem>.xmp`) with SlideScan's orientation and crop. It replaces a sidecar only if it's its own, byte for byte, unedited; anything else is left alone. It never renames or deletes anything, and never touches the finished JPEGs.
- **New version, new name** (`_v2`, `_v3`): never save over a registered JPEG.
- **No "trial" outputs:** a trial-version export (with a watermark) isn't a finished display.

**Who reads it:**
- **`display-register`** checks a finished JPEG before recording it as the slide's display:
  - it must be a JPEG that fully decodes, at least 1,000 px on its long side, with EXIF orientation 1;
  - it must look like it was made from the slide's render: no larger than the render, and a matching picture (`--allow-mismatch` overrides);
  - it records the JPEG's hash and the paths of its working files.
- **`display-list`** is read-only. It shows each JPEG as registered, superseded, never registered, missing or changed.
- **`stage-import`** points the manifest at a registered hand edit, after checking its hash.
- **Tedography** copies it during Import.
- **backerUpper** copies it to SHAFFEROTO (`TedographyBackups/Slides/Hand Edits`).

**Who deletes from it:** only you, in Finder. Run `display-list` first:
- **superseded and never-registered files** are safe to delete;
- **a registered file:** `display-unregister` it (or register its successor with `--replace`) before deleting. Otherwise that slide becomes an error in the next manifest.

Tedography isn't affected by deletions here: it keeps its own copy of any display it has imported.

**Also relevant:**
- **Keep the RAW edits for RAW restorations** (the Lightroom catalog, or the working ARW plus `.xmp`). Without them a restoration can't be revised.
- **Never open the ARW in `Library` or `Scans` in Camera Raw.** It writes an `.xmp` beside the file it opens. Work on a copy here instead: `raw-edit` makes one.
- SlideScan records each sidecar it wrote (path and hash) in its database, table `raw_edit_files`, which is how it knows a sidecar is still its own.

---

## Library

`/Volumes/ShMedia/Tedography/Slides/Library` — **Tedography storage root `slides`.** Empty until the first real import.

**What will be in it:**
- `<batch>/<stem>.ARW`: copies of the slides' ARWs, one per imported slide. These are each Tedography photo's **original**.
- `<batch>/.tedography-display/<stem>__<sha12>.jpg`: Tedography's own copy of each slide's display image. The name carries the first 12 characters of its SHA-256, so a new display gets a new name. This hidden folder is what Tedography shows in its grid and viewer.
- `<batch>/<working name>_edited.tif` (or `.jpg`): finished **Edit Queue** versions, imported as separate photos beside the slide.
- `Trash/<batch>/…`: files Tedography has trashed or replaced. Trash keeps the original relative path, and adds ` (1)` and so on when a name is already taken.
- Briefly, while `stage-import` copies: `.<stem>.ARW.<pid>.tmp`, renamed into place once both hashes match.

**Who writes it:**
- **SlideScan's `stage-import`**, run by Claude or from the cull screen's **Stage for import** button, copies ARWs in, and only ARWs:
  - it verifies each copy's SHA-256, keeps the original's date, and records the copy in its database;
  - it never overwrites: an ARW already present with the right hash is reused, and a wrong one is an error.
- **Tedography** writes:
  - `.tedography-display` copies when you **Import** a manifest, or **Replace changed displays**;
  - a new display copy when you **rotate** a slide in Tedography;
  - finished Edit Queue files when you **Import Edited Files**;
  - `Trash/` moves.

**Who reads it:**
- **Tedography** serves originals and displays from here.
- **SlideScan's `stage-import`** checks which ARWs are already present, and **`import-status`** checks which staged ARWs are still here.
- **backerUpper** copies it to SHAFFEROTO (`TedographyBackups/Slides/Library`).

**Who deletes from it:**
- **Tedography's Trash command** deletes the photo's record and moves its ARW and display copy into `Library/Trash/`.
- **Replace changed displays** moves the old display copy into `Library/Trash/`.
- **Nothing empties `Trash/` automatically.** It's up to you, in Finder.
- **SlideScan never deletes or overwrites anything here.**

**Also relevant:**
- **Don't move, rename or delete files here by hand.** Use Discard (reversible) or Trash in Tedography.
- **A trashed slide isn't silently restaged.** The next `stage-import` reports it as missing and leaves it out. `stage-import --restore <batch/stem>` copies it back from `Scans`, and the re-import is a **new** Tedography photo: albums, dates, people and keywords must be set again.
- **Rotate slides in SlideScan, not in Tedography.** A Tedography rotation changes the display copy's hash, so a later **Replace changed displays** import would undo it.
- **Two kinds of hidden folders,** `.tedography-display` and the `Trash` folder, must both be included in backups. backerUpper's rsync copies hidden folders.
- **Tedography's database** holds everything else about these photos: albums, dates, locations, people, the Edit Queue history. backerUpper backs it up separately (Tedography → Database).

---

## Pilot

`/Volumes/ShMedia/Tedography/Slides/Pilot` — **the isolated Phase 4 pilot** (December 8, 2026). **Temporary:** delete it, together with the `tedography_pilot` database, once you've reviewed the pilot results, and only with your OK.

**What's in it:** a complete, separate Tedography setup for 11 slides. The pilot Tedography was started with every path pointed here, using `~/src/slidescanReports/pilot/pilot-env.sh`:

| Subfolder | Contents |
|---|---|
| `originals/` | Storage root `slidepilot`: 11 batch folders, each with ARWs and `.tedography-display/` copies. It also holds the Edit Queue result `T006/DSC03268__tdg7b72b615_edited.tif`, and `Trash/` with DSC06928's trashed ARW and display, and DSC04579's replaced display. |
| `derived/` | Pilot Tedography's thumbnails, and the display JPEG it generated for the edited TIFF. |
| `edit/` | Edit Queue bookkeeping: `manifest.json` and `notes.txt`. |
| `edit-export/` | The exported working ARW `DSC03268__tdg7b72b615.ARW`, and the `.xmp` Camera Raw wrote beside it. |
| `edit-return/` | Empty: the finished edit was imported from here. |
| `unrotated/`, `print-orders/` | Empty: required by Tedography's settings, unused in the pilot. |
| `PILOT-README.txt` | What the pilot is, and the pilot sign-in. |

**Who writes it:** the pilot Tedography, SlideScan's `stage-import` (into `originals/` only), and you (the Edit Queue round trip).

**Who reads it:** only the pilot Tedography, plus the verification scripts.

**Who deletes it:** you, or Claude with your OK, after the review. It's deliberately not backed up.

---

## Who may do what, at a glance

| | Scans | Processed | Cleaned | Hand Edits | Library | Pilot |
|---|---|---|---|---|---|---|
| **You (Finder, editors)** | add new scans only | read | read | write, delete | read only | delete when done |
| **SlideScan** | read | write | write (never over a registered file) | read; `raw-edit` adds working ARWs and sidecars in `work/` | add ARWs only, never overwrite | wrote ARWs (pilot) |
| **Tedography** | — | read on import | read on import | read on import | write, trash | pilot only |
| **backerUpper** | read | — | — | read | read | — |
