# SlideScan User Guide

How to take a batch of slide scans from the camera to Tedography with SlideScan: adding new scans, reviewing duplicates, approving orientation and crop, culling, and staging for import. It also covers the two browser screens and their keys.

Related documents:

- [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md): importing into Tedography and editing slides afterward (Workflows A, B and C).
- [SLIDES_FOLDERS.md](SLIDES_FOLDERS.md): what each folder under `Slides/` holds, who writes it, and what's safe to delete.
- The `PHASE*_DESIGN.md` files: the design behind each stage, for background only.

## 1. The big picture

SlideScan is a standalone command-line tool (`~/src/slidescan`) with two browser screens. It keeps its database and reports in `~/src/slidescanReports`, separate from Tedography.

Every scan goes through the same stages:

| Stage | What happens | Who | Where |
|---|---|---|---|
| 1. Add | Copy the new scans into `Slides/Scans/<batch>/` | You | Terminal or Finder |
| 2. Inventory | Record, hash and pair every ARW and JPEG | Claude | `scan` |
| 3. Find duplicates | Find scanner jams and slides scanned twice | Claude | `features`, `neighbors`, `rescans` |
| 4. Review | Resolve duplicates; mark each capture keep or reject | You | Review screen, Duplicates / Grid / Loupe |
| 5. Process | Suggest orientation, crop and corrections for the keepers | Claude | `process-suggest` |
| 6. Approve | Check and approve each keeper's orientation and crop | You | Review screen, Process view |
| 7. Render | Make the upright, cropped JPEG for each keeper | Claude | `process-render` |
| 8. Cull | Mark each rendered slide Keep, Discard or Pending | You | Cull screen |
| 9. Stage | Copy the ARWs to Tedography's storage and write a manifest | You or Claude | Cull screen, or `stage-import` |
| 10. Import | Import the manifest | You | Tedography |

Stages 2, 3, 5 and 7 are commands Claude runs for you. You can also run them yourself; see section 8.

### Rules that keep the archive safe

- **`Slides/Scans` is the master archive.** You only ever *add* new batch folders to it. Never edit, rename, move or delete anything in it. SlideScan only reads it.
- **Don't open files in `Slides/Scans` in Preview or another app.** Preview can leave `._` files behind, and an editor can change a file. Edit copies instead; see the editing workflow guide.
- **Never edit files in `Slides/Library` yourself.** Tedography manages that folder.
- **Imports happen only in Tedography**, by you.

## 2. Adding new scans

1. **Back up the new scans** first, as you normally do.
2. **Pick a batch name** for each tray or transfer folder, following the existing names (`T001`, `TBatch-3`, `TAaron-1`, `TNoah-4`). Avoid spaces. Each folder directly under `Slides/Scans` becomes a batch.
3. **Copy each folder into `Slides/Scans`** under its batch name. `rsync -a` keeps the file dates, which SlideScan uses to tell whether a file has changed:

   ```bash
   rsync -a "/path/to/new scans/Xfer 1/" "/Volumes/ShMedia/Tedography/Slides/Scans/TNoah-1/"
   ```

   Keep both trailing slashes. If the source folder has Finder duplicates (`DSC07213 2.ARW` next to `DSC07213.ARW`), check that they're identical, and leave them out with `--exclude '* 2.*'`.
4. **Tell Claude the copies are done.** Claude checks the folders, backs up the database, and runs `scan`, then `features`, `neighbors` and `rescans`. The scan reports any problem: an ARW without its JPEG, an unreadable file, a gap in camera numbers. `rescans` compares the new slides with the whole collection, so it also finds any you scanned before. On about 2,000 new slides, all four steps take a little over an hour.
5. **Keep your original copy** until the scan has come back clean.

## 3. The review screen

Start it with:

```bash
cd ~/src/slidescan && pnpm inventory review
```

Then open **http://127.0.0.1:4510/** in Chrome. Every key press is saved immediately; there's no Save button.

**If the page says "This site can't be reached,"** the server isn't running. Its terminal tab was probably closed, so start it again. The review screen and the cull screen use the same port, so **only one can run at a time**. Press Ctrl-C in one's terminal before starting the other.

The header has five tabs, each with its key:

| Tab | Key | Use it to |
|---|---|---|
| **Duplicates** | J | Resolve jams and rescans. The screen opens here. |
| **Grid** | G | Mark captures keep or reject, many at a time |
| **Loupe** | Space | Look at one capture large |
| **Orient** | O | Label orientation for calibration. Not needed for new batches. |
| **Process** | P | Approve orientation and crop (stage 6) |

The header also shows **decided N/M**, your progress over the whole collection. **H** shows or hides the key help for the current view. **Z** undoes and **⇧Z** redoes, in every view.

To get back to Duplicates from Process, click the **Duplicates** tab. **J** and **E** also work, but the tab also clears Process's selection and any crop in progress.

### 3.1 Duplicates: jams and rescans

Two modes, chosen by the links at the top:

- **Jams (J):** the same slide captured twice in a row, or within 4 captures. This is usually the scanner not advancing.
- **Rescans (E):** the same slide captured at two separate times: further apart, in another batch, or turned or flipped.

Each group shows its captures side by side. SlideScan's suggestions are labeled:

- **rescan / repeat (same film):** the grain and dust specks line up at full size. It's the same piece of film.
- **possible (same image):** the pictures match, but the film check wasn't conclusive. It may be a retake or a duplicate slide rather than the same slide. Look at 1:1 before deciding.

Keys:

| Key | Action |
|---|---|
| 1–4 | Make that panel the keeper; the others become its duplicates |
| Enter | The selected capture is the keeper |
| K / X | Keep / reject the selected capture |
| D | Duplicate of the keeper (★) |
| N | The selected capture is *not the same slide* as the rest |
| B | (Rescans) Same image, but keep both |
| ⇧Enter | (Rescans) Accept the suggested keeper in every group marked "run" |
| ? / 0 | Needs review / back to undecided |
| ← → | Previous / next capture in the group |
| [ ] | Previous / next group |
| { } | Previous / next *unresolved* group |
| Tab | Flicker: show the selected capture in every panel |
| + − (or wheel), A, F | Zoom, actual pixels, fit. Drag to pan. |
| R | Show everything turned 180° (display only) |

**Runs:** when one stretch of a tray was scanned again, the rescan groups line up one-for-one in a run. ⇧Enter accepts all of a run's suggested keepers at once. Look through the "possible" groups first.

### 3.2 Grid and Loupe: keep or reject

Everything that isn't a duplicate needs a decision. **Only captures marked Keep move on**; everything else waits.

| Key | Action |
|---|---|
| K | Keep (then moves on) |
| X / ⇧X | Reject / reject with a reason |
| D | Duplicate (of its jam group's keeper, or pick a neighbor) |
| ? | Needs review |
| 0 | Back to undecided |
| ⇧K | **Keep every undecided capture in this batch** |
| ⇧Delete | **Reject every undecided capture in this batch** |
| Arrows, Home / End | Move |
| [ ] | Previous / next undecided |
| U | Undecided only |
| F | Flagged only (grid) |

The menus above the grid filter by decision (undecided, keep, reject, duplicate, needs review) and by batch.

A quick way through a batch is to resolve its duplicates first, reject the captures you don't want, and then press ⇧K to keep the rest.

## 4. Approving orientation and crop (Process view)

When you've marked a round of keepers, tell Claude. Claude runs `process-suggest`, which works out each keeper's rotation, mirroring, straightening, crop, and exposure and warmth corrections, using macOS Vision to help with orientation. It only processes keepers that haven't been processed yet.

Then open the review screen's **Process** tab (P). Choose your batch in the **Batch** menu; it shows how many slides each batch has left to review. The **Show** menu filters to needs review, confident but not yet approved, approved, or exceptions. The **Badge** menu filters by what's flagged:

| Badge | Meaning |
|---|---|
| ⟳ | Orientation unsure |
| ✂ | Crop to review |
| ⚠ | May be cut off: part of the slide ran past the camera frame |
| ⚑ | Restoration (flagged or suggested) |
| M | Mirrored text |

Keys:

| Key | Action |
|---|---|
| Enter | Approve the selected slide (then the next) |
| ⇧Enter | Approve **every confident slide in this batch**. Slides needing review are never included. |
| U | Back to unreviewed |
| X | Exception: leave it out; for example, to rescan it |
| R / ⇧R / 2 / M | 90° clockwise / counterclockwise / 180° / mirror |
| C | Edit the crop by hand |
| T | Trim to the captured picture (drops the black where a slide ran past the frame) |
| O | Corrections on or off |
| E / ⇧E | Exposure up / down |
| W / ⇧W | Warmth up / down |
| F | Flag for restoration |
| [ ] | Previous / next slide needing review |
| Space, double-click | Grid ↔ loupe |
| Tab (loupe) | Side by side ↔ processed alone |
| V (loupe) | Look without corrections |
| A (loupe) | Full size 1:1, drag to pan |

⇧-click picks a range and ⌘-click adds one. Keys then apply to every picked slide, with one undo.

**Crop editor (C):** drag an edge or corner, or drag inside to move the crop. Tab picks the next edge, and the arrows move it (⇧ for faster). **Enter** saves, **0** goes back to the suggested crop, and **Esc** cancels. A crop you set is used exactly, with no automatic trim.

The usual pass through a batch: ⇧Enter to approve the confident slides, then [ ] through the ones needing review, fixing and approving each one with Enter.

When you're done, tell Claude, who runs `process-render` to make the JPEGs in `Slides/Processed/<batch>/`.

## 5. Culling (the cull screen)

The cull screen shows every rendered keeper, upright and cropped, and asks whether it belongs in Tedography. Stop the review screen first (Ctrl-C), then start it:

```bash
cd ~/src/slidescan && pnpm inventory cull
```

Open **http://127.0.0.1:4510/cull** in Chrome.

The header shows progress, counts for each state, and the **Show** and **Batch** filters. Show offers: All, Not discarded, Not reviewed, Keep, Discard, Pending (any), Pending: tone, Pending: cleanup, Orientation changed, Staged for import, and Not staged.

| Key | Action |
|---|---|
| K or 1 | Keep: import it as it is |
| X or 2 | Discard: don't import it |
| T or 3 | Pending: tone. It needs tone work, for example blown highlights. |
| C or 4 | Pending: cleanup. It needs dust or scratch removal. |
| 0 or 5 | Not reviewed |
| hold ⇧ | Mark without moving on |
| R / ⇧R / U / M | Turn clockwise / counterclockwise / 180° / mirror |
| G, Space, F | Grid, grid ↔ loupe, full screen |
| hold \\ | Show the camera original |
| − = (grid) | Thumbnail size |
| + − / A / drag (loupe) | Zoom, actual pixels ↔ fit, pan |
| ⇧ arrows, ⇧-click, ⌘-click, ⌘A | Select a range, add or remove one, select all shown |
| Esc | Back to one selected |
| Z / ⇧Z | Undo / redo |
| H | Hide the key help |

Nothing is moved or deleted when you mark a slide. If you turn a slide here, its tile shows the turn right away, and the header's **⟳ To render** count goes up. Tell Claude, who runs `process-render` to make those JPEGs again before they're staged.

## 6. Staging for import

Staging copies the chosen slides' ARWs into `Slides/Library/<batch>/`, which is Tedography's `slides` storage root. It verifies each copy's SHA-256 and never overwrites anything. Then it writes one import manifest per group (keep, tone, restoration, both).

**From the cull screen:**

1. Select the slides: use Show and Batch to narrow the view, then ⌘A, or ⇧/⌘-click.
2. Click **Stage N for import…**. The preview lists what will be copied and what will be left out, and why: for example, not approved or out of date. Slides already staged keep their verified copy (it's reused, not copied again) and are listed in the new manifest too.
3. Tick **Copy them again (restore)** only to bring back slides you trashed in Tedography.
4. Click **Stage**. You can keep culling while it copies.
5. When it's done, each manifest has a **Copy path** button.

To find a manifest later, click **Manifests**. It lists the newest 50 with their dates, groups, slide counts and batches. The files are in `~/src/slidescanReports/import/slides/`.

Tiles show **S** for staged and **S?** for staged but the copy is now missing (for example, trashed in Tedography).

**In Tedography:** Import dialog → **Import from SlideScan Manifest…**, paste the path, and choose the album. Importing a manifest twice does no harm. Details, including replacing displays, are in [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md), section 2.

## 7. Working in rounds

You don't have to finish a batch in one sitting, or decide every capture before moving on. Each stage only takes what's ready:

- `process-suggest` and `process-render` handle only **Keep** captures, and only those not done already.
- The Process view lists only keepers that have been processed.
- The cull screen lists only keepers that have a render.
- Staging takes only slides approved in the Process view with a current render. Slides already staged keep their copy; it's reused rather than copied again.

An **undecided** capture is simply left out until you decide it. It doesn't block anything else, including editing or importing other batches.

**One round:**

1. Review screen: decide as many captures as you like.
2. Claude: `process-suggest` for the new keepers.
3. Process view: approve them.
4. Claude: `process-render`.
5. Cull screen: Keep / Discard / Pending, then stage.
6. Tedography: import the manifests.

Repeat until every capture is decided.

**One caution:** decide both captures of a rescan pair in the same round. If you keep one capture now and leave its twin undecided, a later round could import the same slide a second time.

To see where everything stands, ask Claude for **`import-status`**. It lists, by group and batch, which slides are imported, which are staged but not imported, trashed, or not staged yet.

## 8. Command reference

Run these from `~/src/slidescan` as `pnpm inventory <command>`. Claude normally runs them for you. `pnpm inventory` with no command prints the full list with every option.

| Command | What it does |
|---|---|
| `scan` | Inventory `Slides/Scans`: discover, hash, pair and report. Unchanged files aren't re-read. |
| `issues` | List open problems (`--all` includes dismissed ones) |
| `show DSC02587` | One capture and its files |
| `features` / `neighbors` / `rescans` | Duplicate detection (incremental) |
| `review` | The review screen |
| `decisions` | Export every capture's decision to `<reports>/decisions/` |
| `process-suggest` | Orientation, crop and correction suggestions for new keepers |
| `process-render` | Render keepers' JPEGs from their current settings (incremental) |
| `cull` | The cull screen |
| `cull-report` | Every slide's cull state, to `<reports>/cull/` |
| `stage-import` | Stage from the command line: `--group`, `--batch`, `--only`, `--restore`, `--dry-run` |
| `import-status` | What's imported, staged, trashed or not staged |
| `display-update <batch/stem> [jpg]` | Check a finished hand edit (`--check`), then register it and stage just that slide in one step (editing workflow). `--check` also lists files changed since the display was registered |
| `display-history <batch/stem>` | Read-only: every display the slide has had (registered JPEGs and the render), with notes and whether each file is still there |
| `display-restore <batch/stem> --to <render \| path>` | Go back to an earlier display: checked, backed up, registered (or unregistered for the render) and staged |
| `display-dismiss-pending <batch/stem>` | "Edit in progress" was a false alarm (say, Photoshop re-saved an unchanged PSD): files changed so far count as no edit; a later change shows again. Tedography's **Dismiss** link |
| `display-restage <batch/stem>` | Stage just this slide with its current display, registering nothing (to retry an import) |
| `display-register` / `display-list` | Register or list hand-edited displays (editing workflow) |
| `raw-edit <batch/stem>` | Make a working ARW with a Camera Raw sidecar for hand editing (editing workflow) |
| `tone-sheet`, `cleanup-run`, `cleanup-accept` | Tone and speck-cleanup help for Pending slides |

## 9. When something goes wrong

| Symptom | What to do |
|---|---|
| "This site can't be reached" | The screen's server isn't running. Start it again (sections 3 and 5). |
| A screen won't start (address already in use) | The other screen is running. Ctrl-C it first. |
| A slide doesn't appear in the Process view | It isn't marked Keep yet, or `process-suggest` hasn't run since you kept it |
| A slide doesn't appear in the cull screen | It hasn't been rendered. Ask for `process-render`. |
| Staging leaves a slide out as "not approved in Phase 3" | Approve it in the Process view |
| Staging says "no render" or "the render is older than the current settings" | Its orientation or crop changed, or it was never rendered. Ask for `process-render`, then stage again. |
| The scan reports a changed source file | Don't fix it yourself. Tell Claude; the master copy may need restoring from backup. |
