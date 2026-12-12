# SlideScan → Tedography: User Workflow After the Phase 4 Pilot

**Prepared December 8, 2026**  
**Basis:** Claude's `PHASE4_DESIGN.md` (draft dated December 8, 2026), plus the existing Tedography external-editing workflow discussed for this project.  
**Revised by Claude, December 8, 2026:** checked against Tedography's code. The changes are:
- a new §9 subsection on why "Replace changed displays" must be used with narrow manifests;
- where to fix orientation and crop after import;
- never re-saving over a registered JPEG;
- not editing ARWs inside `Slides/Library`;
- smaller wording fixes in §§2, 4, 5, 12 and 13.

**Approved by Ted (with ChatGPT), December 8, 2026, as the canonical Phase 4 user guide.** It's kept at `slidescan/docs/SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md`. The same document will be updated after the pilot to reflect verified behavior.

**Later updates (December 8):**
- all slide folders under `/Volumes/ShMedia/Tedography/Slides/`, with Tedography's root at `Slides/Library`;
- `display-list` for removing rejected hand edits;
- `stage-import --batch`;
- clarifications of *upright*, the manifest, when Tedography copies displays, the setup step, and how slides are chosen.

**Additions on approval:**
- a required check of every **Display will be replaced** row before a replacement import;
- keeping the Lightroom catalog edits or working-copy XMP sidecars from RAW restorations.

**Updated after the pilot (December 8, 2026):** the isolated pilot passed all eight steps (results in `PHASE4_DESIGN.md` §5, "Pilot results"). This guide now reflects what the pilot verified:
- the manifest path must be absolute, and albums must exist before import;
- the restore command and what a restore does and doesn't bring back;
- where Tedography's Trash really is;
- what the Edit Queue round trip gives a slide;
- `display-register` now refuses a hand edit that doesn't look made from the slide's render (added after the pilot).

> **Status (December 12, 2026):** Phase 4 is implemented and in production use. The isolated pilot passed on December 8, 2026. Production setup (§2) is done: Tedography has the `slides` storage root at `Slides/Library`, and slides are imported into production Tedography from SlideScan manifests. Workflow A (§4) has been completed end to end on T001/DSC02587, with two display replacements on December 11 (step by step in [SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md](SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md) and [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md)). A proposal to run these steps from inside Tedography is in [PROPOSED_INTEGRATED_EDITING.md](PROPOSED_INTEGRATED_EDITING.md); until it's built and tested, this guide is the working procedure.
>
> Two behaviors were **not** tested in the pilot and are marked **Not tested in the pilot**. The Phase 4 plan excludes historical dating and new Tedography features. Camera Raw sidecars for RAW hand editing were added afterward (`raw-edit`, Workflow A).

## 1. The big picture

You will have **one Tedography photograph per imported slide** by default:

- **Original:** a copy of the Sony `.ARW` RAW file, owned and managed by Tedography.
- **Display:** a processed, upright JPEG copied and stored by Tedography alongside the RAW. *Upright* means its pixels are already the right way up: turned (usually 180°), un-mirrored, straightened and cropped by SlideScan, with EXIF orientation 1 ("show as is"), so no viewer has to rotate it. This is what you normally see in the grid and image viewer.
- **Stable link:** SlideScan's capture ID is stored as the photograph's `externalSourceId` so a later replacement JPEG can be associated with the same original.

The camera JPEG and ARW captured during scanning remain untouched in the separate **`Slides/Scans` master archive**. You can make a better display JPEG later **without adding a second Tedography photograph**. If instead you deliberately want a separate edited version, you can use the existing **Edit Queue**.

### Where the files live

All slide folders live under one parent, `/Volumes/ShMedia/Tedography/Slides/` (moved there before implementation; see Phase 4 design, Step 0). The parent is **not** a Tedography storage root; only `Slides/Library` is.

| Folder | Purpose | Who may change it? |
|---|---|---|
| `/Volumes/ShMedia/Tedography/Slides/Scans` | Master archive: original ARW **and** camera JPEG pairs | Neither SlideScan processing nor Tedography import writes here |
| `/Volumes/ShMedia/Tedography/Slides/Processed` | SlideScan's normal processed JPEGs | SlideScan rendering |
| `/Volumes/ShMedia/Tedography/Slides/Cleaned` | Automatically cleaned JPEG candidates | SlideScan cleanup process, subject to registered-file safeguards. These are the automatic speck removals made for the "Pending: cleanup" slides; one is used only if you choose **Use cleaned** on the cleanup sheet |
| `/Volumes/ShMedia/Tedography/Slides/Hand Edits` | Finished hand-edited JPEGs and their working files: PSDs, and working ARW copies with their `.xmp` sidecars | Your external-editing workflow |
| `/Volumes/ShMedia/Tedography/Slides/Library` | **Production Tedography** storage root: copied ARWs, its own `.tedography-display` JPEGs, and its own Trash | Tedography owns this storage; SlideScan may stage verified ARWs but never overwrite them |
| `/Volumes/ShMedia/Tedography/Slides/Pilot` | The isolated pilot's ARW copies, derived files and Edit Queue folders; removed after the pilot is reviewed | The pilot copy of Tedography |
| `~/src/slidescanReports` | SlideScan database, import manifests, logs and reports | SlideScan |

**Crucial distinction:** SlideScan stages **ARWs only** into `Slides/Library`. A manifest points at a display JPEG in `Slides/Processed`, `Slides/Cleaned`, or `Slides/Hand Edits`; Tedography makes its own permanent copy of that JPEG and checks its hash. SlideScan does **not** copy a JPEG directly into `Slides/Library`.

**The manifest** is a JSON file that `stage-import` writes. It has one entry per slide:
- the ARW's path inside `Slides/Library`, and its hash;
- the display JPEG's path, and its hash;
- the slide's capture ID.

It's saved in `~/src/slidescanReports/import/<root>/`, one file per run and group, and is never placed in Tedography's storage. You give its path to Tedography's import dialog and never edit it.

**When Tedography copies the display JPEG:**
- on **Import**, not on **Check** (Check only validates, including the hashes);
- also on a replacement import, which makes a new copy the same way.

Each copy goes into `.tedography-display/` beside its ARW, and its hash is checked after copying.

## 2. What you will do to import slides

### One-time production setup (done)

This step uses no Tedography screens: a configuration line, a restart, your backup check, and SlideScan commands in the terminal.


1. **With your OK,** Claude adds a separate Tedography storage root named `slides`, pointing at `/Volumes/ShMedia/Tedography/Slides/Library`. It's one line in Tedography's `apps/api/.env` (`TEDOGRAPHY_STORAGE_ROOTS`), and Tedography is restarted afterward.
2. **You** confirm that your Tedography backup covers this **new** folder. Backing up `Slides/Scans` alone is not enough to preserve Tedography's updated displays and metadata.
3. Claude verifies that the chosen slides are approved in Phase 3, have current processed JPEGs, and have a final cull decision appropriate to the import group.
4. Claude runs SlideScan's `stage-import` for the appropriate group (optionally one batch at a time with `--batch`). This copies each selected original ARW into the `Slides/Library` root, verifies its SHA-256, registers the staging copy, and writes a manifest and report.

**How slides are chosen:**
- **By your SlideScan decisions,** not by batch. A slide is eligible once it's approved in Phase 3 (Process view) and has a cull decision. Keep puts it in the keep group, Pending: tone or cleanup in that group, and Discard is never imported.
- **By default,** a group takes its slides from **all batches** at once.
- **`--batch`** (e.g. `--batch T001,T002`) stages one or more batches at a time, if you prefer smaller imports.
- **`--only`** names individual slides, as for the pilot and display replacements.

**Batches only shape the folders:** copies keep the batch folders (`Slides/Library/T001/DSC02587.ARW`). In Tedography, each manifest's photos go into the one album you choose at import.

You will **not** use Tedography's ordinary file-import button to import these ARWs. That would not automatically attach their SlideScan-processed display JPEGs.

### Or stage slides yourself from the cull screen

Instead of having Claude run `stage-import`, you can pick the slides yourself.

1. Start the cull screen with `pnpm inventory cull` in the SlideScan folder, and open `http://127.0.0.1:4510/cull` in Chrome.
2. Choose a **Batch** and a **Show** filter, then select slides in the grid: click, ⇧-click for a range, ⌘-click to add or remove one, ⌘A for everything shown. In the loupe, the button stages the slide on screen.
3. Click **Stage N for import…**. A confirmation lists:
   - how many slides go into each group (keep, tone, restoration, both);
   - how many are already staged (reused, not copied again);
   - which are skipped because they're in no import group (discarded or not reviewed);
   - slides staged before but since trashed in Tedography. They're left out unless you tick **Copy them again (restore)**.
4. Click **Stage**. It runs the same `stage-import`, once per group, into `Slides/Library`, with the same checks: ARWs verified, nothing overwritten, unapproved or out-of-date slides reported and left out. You can keep culling while it copies.
5. When it's done, the window lists each group's manifest, with a **Copy path** button, and any problems. Import each manifest in Tedography as below.

To find a manifest later, click **Manifests** in the toolbar. It lists the newest 50, newest first, with when each was written, its group, how many slides it holds and which batches they come from. Each has a **Copy path** button. That includes manifests from `stage-import` run on the command line. The files themselves are in `~/src/slidescanReports/import/slides/`, named after the group plus the date and time, such as `keep-2026-12-09T14-30-05.json`. Importing a manifest twice does no harm: slides already imported show as AlreadyImported.

**In the grid:**
- staged slides carry an **S** badge;
- a slide staged before but now gone from the Library shows **S?**;
- two Show filters, **Staged for import** and **Not staged (keep or pending)**, list each set.

The root comes from `importRootId` and `importRoot` in `slidescan.config.json` (`slides`, `Slides/Library`).

### Your actions in Tedography

1. Open Tedography and its normal **Import** dialog.
2. Choose **Import from SlideScan Manifest…**.
3. Enter the manifest path Claude provides (located under `~/src/slidescanReports/import/slides/`). **It must be the full path,** starting `/Users/tedshaffer/…`. The dialog refuses `~` ("manifestPath must be an absolute path on the server").
4. Choose the destination album for that manifest. **The album must already exist:** the dialog lists only existing albums and can't create one. Create it first in Tedography's album tree.
5. Click **Check**. Review its validation and entry statuses. The check alone does not import photographs.
6. If the results are correct, click **Import** and review the result summary.
7. Open several imported slides to confirm orientation, crop, image quality, and that **Download Original** returns the ARW. Confirm the capture date is **Unknown** unless you later establish a true historical date.

You can import in groups or return to additional slides later. An unchanged manifest entry reports **AlreadyImported** and doesn't create a duplicate (verified in the pilot).

**Each new photo arrives with:**
- **Captured:** blank (unknown);
- **State:** New;
- **Display:** shown as "ARW → JPG" in the info bar.

### See what's imported and what isn't

Ask Claude to run **`import-status`**. It's read-only on both sides: it only queries SlideScan's database and only reads Tedography's.

**How it works:** it matches SlideScan's capture IDs with the photos in Tedography's database, since each imported slide carries its capture ID as its External ID. It sorts every slide into one of these:

| Status | Meaning |
|---|---|
| imported | In Tedography, showing the display SlideScan would use now. |
| imported, display out of date | In Tedography, but SlideScan now has a different display for it, such as a newly registered hand edit. Stage it with `--only` and import with **Replace changed displays**. |
| imported, no longer in a group | In Tedography, but discarded or rejected in SlideScan since. |
| staged, not imported | Its ARW is in `Slides/Library`, but its manifest hasn't been imported. |
| trashed | Copied before, but gone from `Slides/Library` and not in Tedography. The report gives the `--restore` argument. |
| not staged yet | In an import group, not copied yet. Slides that aren't ready to stage (not approved, or an out-of-date render) are listed separately. |

**What you get:**
- a summary by status and group, in the terminal;
- a report with a by-batch table and the slides needing attention;
- a CSV with one row per slide: its Tedography album and review state.

They're in `~/src/slidescanReports/import/slides/status-<time>.txt` and `.csv`.

### Albums for import and deferred editing

Phase 4 plans separate manifests, with one group per slide:

| SlideScan cull group | Initial Tedography album |
|---|---|
| `keep` | An album you choose for approved keepers |
| `tone` | `Needs Tone` |
| `restoration` | `Needs Restoration` |
| `both` | `Needs Tone and Restoration` |

These are **albums, not automatically transferred keywords**. Phase 4 adds no per-entry keyword support. You may subsequently reorganize slides into historical/family/travel albums within Tedography; batch/tray folders do not determine their eventual organization.

**Important:** The manifest's selected album applies at import time to newly imported photographs. Running the same manifest a second time with a different album is **not** a general add-to-album mechanism for already-imported slides. Use Tedography's normal album management after import. **Not tested in the pilot.**

## 3. Editing a slide: choose which result you want

There are **two fundamentally different outcomes**, regardless of whether you work from RAW or JPEG:

| Your goal | Use | What Tedography looks like afterward |
|---|---|---|
| **Improve the existing slide's normal display** (tone, dust, scratches, crop, etc.) | Create an approved **replacement JPEG**, register it with SlideScan, rebuild the manifest, and use **Replace changed displays** | **One existing photograph**, with the same ARW original and an updated display JPEG |
| **Keep a distinct creative/edited version alongside the original** | Existing **Tedography Edit Queue** | **A separate edited photograph/version** is imported next to the source |

**Editing the RAW vs. editing the JPEG is a choice of input material.** It does **not** by itself decide whether Tedography creates one asset or two. The **return path** determines that.

## 4. Workflow A — edit from the RAW, then replace the existing display

**Step-by-step versions, from the first complete run (T001/DSC02587):** [SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md](SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md) for the editing procedure, and [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md) for the commands, checks and rehearsal.

Choose this for serious tonal recovery (especially clipped JPEG highlights), local Lightroom/Camera Raw masks, or substantial retouching when you want the improved result to become **the existing slide's normal image**.

1. **Get a ready-to-edit RAW/XMP pair.** Find the slide in Tedography or SlideScan (e.g. `TBatch-2/DSC04579`), then run, in the SlideScan folder:

   ```bash
   pnpm inventory raw-edit TBatch-2/DSC04579
   ```

   - It copies the slide's ARW from `Slides/Scans` into `Slides/Hand Edits/<batch>/work/` (verified; never overwriting), and writes a Camera Raw sidecar beside it, e.g. `DSC04579.ARW` and `DSC04579.xmp`.
   - The sidecar opens the ARW **as SlideScan rendered it: turned, mirrored, straightened and cropped**. It carries no tone settings, so you start from Adobe's defaults.
   - It prints both paths, and the size Camera Raw should show next to SlideScan's JPEG size. They match for nearly every slide.
   - Several slides at once: `pnpm inventory raw-edit TBatch-2/DSC04579 TBatch-2/DSC04580`. Somewhere else: `--dest <folder>`. To see what it would do: `--dry-run`.
   - **An existing sidecar is never replaced**, unless it's SlideScan's own and nobody has edited it (then it's brought up to date if the slide's framing changed in Phase 3). Anything else may hold your edits, and is left alone with a note. To start a slide over from SlideScan's framing, move its `.xmp` aside and run `raw-edit` again.
   - **Cut-off slides** (31 of them: part of the slide wasn't captured, and SlideScan shows that part black): Camera Raw can't crop outside the picture, so it crops a little tighter. `raw-edit` says so and gives the size.
   - It refuses to put working copies in or around `Slides/Scans`, `Slides/Library`, `Processed` or `Cleaned`.
   - **Edit only the working copy.** Never open the ARW in `Slides/Scans` (the master) or `Slides/Library` (Tedography's storage) in Camera Raw or Lightroom: Camera Raw saves its settings as an `.xmp` beside the ARW it opens, and Lightroom can too.
   - **Don't use an Edit Queue export for this.** That starts Workflow C: Tedography then waits for an `_edited` file to come back as a separate photo, while this workflow replaces the display with `display-register` instead.
2. **Open the working ARW in Camera Raw or Lightroom Classic.**
   - **Camera Raw:** open the ARW from Bridge, or drag it onto Photoshop. Camera Raw reads the `.xmp` beside it and opens it already upright and cropped. Your adjustments are saved back into that `.xmp`.
   - **Lightroom Classic:** Import the ARW from `work/` with **Add** (not Copy or Move, so it stays there). Lightroom reads the sidecar on import (it uses the same Camera Raw settings; validated in Camera Raw 19.0, not yet tried in Lightroom). If the photo was already in the catalog before the sidecar was written, use **Metadata → Read Metadata from File** instead. Your edits live in the catalog; **Metadata → Save Metadata to File** (⌘S) also writes them into the `.xmp`.
   - Then apply highlight and shadow recovery, white balance, exposure, local masks, etc. The crop is an ordinary Camera Raw crop: adjust it if you like.
3. **SlideScan's automatic cleanup isn't carried over** (only the framing is). Use SlideScan's processed JPEG as a visual reference for dust and scratches.
4. For complex scratches or pitting, continue in Photoshop. Save a **layered PSD** if you want a revisable working file.
   - **Keep the RAW edit too.** Your RAW adjustments exist only as Lightroom catalog edits or as the `.xmp` sidecar beside your working copy of the ARW. Without them, the restoration can't be revised later.
   - **Lightroom:** keep the catalog, and its backups.
   - **Camera Raw:** keep the working ARW copy together with its `.xmp` in `Slides/Hand Edits/<batch>/work/`, where `raw-edit` put them. To revise later, open the same ARW again: Camera Raw picks up where you left off.
   - The Photoshop and Lightroom work should be preserved independently of Tedography.
5. **Export a full-resolution, upright JPEG** into `/Volumes/ShMedia/Tedography/Slides/Hand Edits/`, in a subfolder named for the batch, e.g. `Slides/Hand Edits/TBatch-2/DSC04579.jpg`.
   - The name is for your convenience; registration names the slide separately.
   - **Each new version gets a new name** (`DSC04579_v2.jpg`, `_v3`, …). **Never save over a JPEG that's already registered:** its hash is recorded, so an overwritten file makes that slide an error, and it's left out of the next manifest. The image must fully decode, have its long side at least **1,000 pixels**, and have EXIF Orientation **1** (or no orientation tag). Use a sensible color profile such as sRGB for the JPEG. *Do not confuse this finished display JPEG with the original camera JPEG.*
   - **It must look made from SlideScan's render.** `display-register` compares it with the slide's render and refuses it if either check fails:
     - it's larger than the render in either direction (a sign it came from the uncropped camera frame);
     - its picture doesn't match: upside down, mirrored, uncropped, or a different slide.

     Dust and tone fixes, a tighter crop, or a smaller export all pass. In the pilot, a Dust Magic trial output of the uncropped camera frame was refused this way.
   - **When the difference is deliberate,** for example a RAW edit (Workflow A) with a different crop, Claude adds `--allow-mismatch`. The override is recorded in the registration's note.
   - **Still look at it yourself:** the check doesn't see watermarks, and a near-symmetric picture can pass even when flipped. A trial-version export is never a finished display.
6. Have Claude/SlideScan run **`display-register`** for that capture, recording the hand-edited JPEG's file path and SHA-256, plus the working files with `--work`: the PSD, the working ARW copy and its `.xmp`.
   - `--work` takes **file paths** only, one per `--work`. Name a Lightroom catalog in `--note` instead.
   - With no working files, leave `--work` out. If a previous replacement is already registered, intentional replacement requires `--replace`.
   - **Working files accumulate.** When the slide already has a registered hand edit, its recorded working files are kept; `--work` only adds. To drop one from the record, use `--remove-work <path>`.
   - **Or steps 6 and 7 in one command: `display-update`.** `pnpm inventory display-update TBatch-2/DSC04579 --check` lists the slide's JPEGs in `Hand Edits/<batch>/` and `work/` (newest first, a suggestion only), runs every check (decodes, size, upright, sRGB, matches the render) and lists the recorded and newly found working files, writing nothing. Then `display-update TBatch-2/DSC04579 "<the JPEG>" --note "<what this version changed>"` backs up the database, registers it (replacing the previous display) with the working files, and stages just this slide, printing the manifest path. The note is required when it replaces a different JPEG. Running it again with the same JPEG re-stages it, to retry an import. See `pnpm inventory --help` for its options.
7. Have SlideScan run **`stage-import` for just this slide** (`--only TBatch-2/DSC04579`), or for just the slides you're replacing. Don't use a whole-group manifest for this; see §9, "Replace changed displays applies to the whole manifest". The ARW staging copy is verified and reused, and the manifest now points to your registered edited JPEG.
8. In Tedography: **Import → Import from SlideScan Manifest… → Check**.
   - Confirm that **only** the slides you meant to replace show **Display changed**.
   - Then tick **Replace changed displays** and click **Check** again.
   - **Required before importing:** go through **every** row that reads **Display will be replaced**, and confirm each one is a photograph you intend to replace, by file name and batch. If any row is unexpected, don't import; find out why first (see §9).
   - Only then click **Import**.
9. Open the slide and verify the repaired display. Its **original ARW, identity, albums, date, and other library metadata should remain unchanged**. The prior display moves into the storage root's Trash: `Slides/Library/Trash/<batch>/.tedography-display/` (verified in the pilot). A later `process-render` and manifest rebuild keep your hand edit as the display.

**Result:** One Tedography photograph, now displaying your restored JPEG; its unchanged ARW is still available as the original.

**Do not do this:** overwrite the ARW. RAW adjustments normally live as Lightroom catalog instructions or Camera Raw XMP settings; the *output* is a new JPEG. The plan does not include replacing or modifying the stored ARW itself.

### Using Lightroom Classic instead of Camera Raw and Photoshop

Any slide can be edited in Lightroom Classic. SlideScan only sees the finished JPEG and the working files, so which program you use is up to you, slide by slide. *Lightroom reading SlideScan's sidecar hasn't been tested yet (only Camera Raw 19.0 has); check that the first slide comes in upright and cropped like the render.*

1. **Get the working pair** with `raw-edit`, as in step 1.
2. **Bring it into Lightroom with Import → Add**, not Copy or Move, from `Slides/Hand Edits/<batch>/work/`. Lightroom reads the sidecar on import. If the photo was already in the catalog before the sidecar was written, use **Metadata → Read Metadata from File**.
   - Alternative: add the whole `Slides/Hand Edits` folder to the catalog once. After each `raw-edit`, right-click that folder in the Folders panel → **Synchronize Folder** to pick up the new ARW.
3. **Edit in the Develop module.** For retouching, **Photo → Edit In → Edit in Adobe Photoshop** (⌘E) saves a TIFF or PSD beside the ARW in `work/` and adds it to the catalog.
4. **Save your Lightroom edits into the sidecar:** **Metadata → Save Metadata to File** (⌘S). Your edits live in the catalog; without this, the `.xmp` recorded as a working file doesn't hold them. Mention the catalog in the registration note.
5. **Export the finished JPEG** into `Slides/Hand Edits/<batch>/` (or leave it in `work/`; say where when you register it). Step 5's rules apply: a new name for each version, full size, sRGB, upright. An export preset saves retyping:
   - **Image Format** JPEG, **Quality** 92–100, **Color Space** sRGB;
   - **Resize to Fit** off, **Output Sharpening** off;
   - **Metadata** All, no **Watermark**;
   - **File Naming** starting with the stem, e.g. `DSC02587-LR-v1`.
6. **Register, stage and import** as in steps 6–9.

**Cautions:**

- **Never import `Slides/Scans` or `Slides/Library` into Lightroom.** With **Catalog Settings → Metadata → Automatically write changes into XMP** on, Lightroom would write sidecars beside the master ARWs or Tedography's copies. Only add files from `Hand Edits/…/work/`.
- **One editor per slide.** Camera Raw keeps its settings in the `.xmp`; Lightroom keeps them in its catalog. Editing the same slide in both can leave them disagreeing. To move a slide from Camera Raw to Lightroom, Add it (Lightroom reads the sidecar); to move back, save metadata to the file first.
- **Keep the catalog and its backups.** It holds your Lightroom edits.

## 5. Workflow B — edit the JPEG, then replace the existing display

Choose this when the JPEG already contains enough usable detail and the job is mainly **dust removal, scratch/pitting repair, minor color/tone adjustments, or Photoshop retouching**. It avoids redeveloping the RAW and re-creating SlideScan's crop and orientation.

No file needs copying first: you open SlideScan's JPEG and immediately save your working file under a new name in `Slides/Hand Edits`.

**How many JPEG saves, and when B is good enough.** You never save JPEG over JPEG while editing: you work in a PSD or TIFF and export the JPEG once (steps 2–3). But the render you start from is already the second JPEG save:

1. the camera's JPEG, written beside the ARW;
2. SlideScan's render of it, at quality 92 with 4:4:4 color (full color detail);
3. your finished display.

Workflow A has one JPEG save: it starts from the ARW and exports once. At quality 92 with 4:4:4 color, the effect of one extra save is small, though not zero, and usually hard to see on film grain, so it's rarely the deciding reason. What matters more:

- **Bit depth and range:** B starts from 8-bit pixels, and whatever the camera JPEG clipped in the highlights or crushed in the shadows is gone. A edits 16-bit data straight from the sensor.
- **Starting point:** B starts with SlideScan's color correction, crop and black-border trim already done. A starts from Adobe's defaults (with SlideScan's crop) and you redo tone and color yourself.

Use B when the render already looks right and the job is retouching: dust, scratches, small tone fixes. Use A for slides you care most about, or any that need real tonal work.

1. **Open the starting JPEG** in Photoshop or another JPEG-capable editor:
   - usually SlideScan's render, `Slides/Processed/<batch>/<stem>.jpg` (already upright, straightened and cropped), e.g. `Slides/Processed/T001/DSC02587.jpg`;
   - or, if there is one, SlideScan's automatic cleanup, `Slides/Cleaned/<batch>/<stem>.jpg`, when it's a better start.

   **Never open the camera JPEG in `Slides/Scans`:** it's the uncropped camera frame, and `display-register` would refuse the result. Tedography's display copy in `Slides/Library/<batch>/.tedography-display/` is the same picture as the render, so you don't need it.
2. **Before changing anything, Save As your working file** into `Slides/Hand Edits/<batch>/`, e.g. `Slides/Hand Edits/T001/DSC02587.psd`.
   - Use **PSD** (or TIFF), not JPEG. Every JPEG save recompresses the image a little, and a layered PSD can be revised later.
   - Saving under a new name in `Hand Edits` leaves the file you opened untouched. **Never save back over a file in `Processed` or `Cleaned`:** they're SlideScan's outputs, and SlideScan can make them again over your work.
   - A tool that only writes JPEGs (Dust Magic, for example) should save its output into `Slides/Hand Edits/<batch>/` under a new name. Treat that as an intermediate step, not the finished display.
3. **Finish the restoration, then export the final JPEG once**, full resolution and upright, into the same folder, e.g. `Slides/Hand Edits/T001/DSC02587.jpg`. Workflow A, step 5's rules apply: a new name for each version (`_v2`, `_v3`, …), never over an already-registered file, long side at least 1,000 pixels, EXIF Orientation 1, sRGB.
4. Register the new JPEG with SlideScan using **`display-register`**; record any PSD/work files. If it supersedes another registered hand edit, use the intentional replacement process.
5. Rebuild the manifest with `stage-import --only` for the slides you replaced. Then in Tedography:
   1. **Check:** only those slides show **Display changed**.
   2. Tick **Replace changed displays** and **Check** again.
   3. **Confirm every Display will be replaced row is a photograph you intend to replace** (required, as in Workflow A, step 8).
   4. **Import.**
6. Verify the result in Tedography.

**Result:** Same slide asset and ARW original, updated display, no new edited photograph.

**Limitation:** A JPEG that already contains pure-white clipped highlights cannot recover the original scene detail from those clipped pixels. For that, edit from the ARW (Workflow A) if the sensor data contains recoverable detail.

## 6. Workflow C — use the Edit Queue for a *separate* edited version

Choose this **only when you intentionally want an additional edited photograph**, such as a black-and-white interpretation or a separate artistic edit.

1. In Tedography, add the slide to its **Edit Queue** and export it through the established external editing workflow. The exported original for a slide is the ARW.
   - The ARW opens in Camera Raw as the **whole uncropped camera frame**: none of SlideScan's orientation, crop or color is carried over. Re-crop and re-orient it yourself.
   - If what you want is a cleaned-up version of the same slide, Workflow B is usually easier.
2. Import/open the exported working ARW in Lightroom Classic and edit as desired. Photoshop can be called from Lightroom for detailed retouching.
3. Follow the existing Tedography external-editing file naming and export conventions. Use the appropriate `_edited`-named finished file and avoid filename collisions. **Consult the current `Docs/EXTERNAL_EDITING.md` for the definitive naming, folders, and steps.** This Phase 4 plan does not supersede that guide.
4. Back in Tedography, use **Import Edited Files**. Its **Classify Edited Files** step requires your Manual/AI classification choice and **Confirm Import** before the edited file is actually imported.
5. Verify the new edited version beside the original.
   - **It lands in the slide's album** and is linked to the slide.
   - **Its capture date stays unknown,** even though the finished file carries the scanning camera's date.
   - **It isn't marked as a scanner photo** and has no SlideScan capture ID. That's expected: it's an edited version, not the slide.

**Result:** The original slide remains, **plus an additional edited photograph/version**. A new Edit Queue version does **not** replace the existing supplied-display JPEG.

**Pilot verification:** a full round trip passed in the pilot (Camera Raw and Photoshop, returned as an `_edited.tif`). The slide's date stayed unknown, and the slide itself was unchanged.

## 7. What if I want to "update the RAW file" itself?

For archival safety, **you will not update the original ARW's pixels or replace the ARW on disk** as part of any approved Phase 4 workflow. This is deliberate.

- Lightroom and Camera Raw normally make **non-destructive adjustments** stored in a Lightroom catalog and/or `.xmp` sidecar. Such changes to a working copy do **not** automatically change the JPEG Tedography displays.
- To update Tedography's normal appearance, export a **new JPEG** and follow **Workflow A** (registered display replacement).
- To create a separately represented edited version, follow **Workflow C** (Edit Queue).
- `raw-edit` makes a working ARW copy with a sidecar that carries SlideScan's orientation, mirroring, straightening and crop into Camera Raw or Lightroom (Workflow A, step 1). It never writes a sidecar beside the master or Tedography's ARW.

## 8. Automatic cleanup results

If SlideScan has produced an automatic cleaned JPEG in `Slides/Cleaned`:

1. Review its before/after comparison sheet.
2. Choose **Use cleaned**, **Keep as is**, or **Needs hand fix** for each reviewed slide.
3. Copy the review sheet's choices file as instructed by SlideScan.
4. Claude/SlideScan runs **`cleanup-accept <choices file>`**. Accepted cleanups become registered replacements with their hashes; those needing hand fixes remain unregistered.
5. Rebuild the manifest and, if already imported, perform **Replace changed displays** in Tedography.

Accepted automatic cleanup takes precedence over SlideScan's normal render, just like registered hand edits. `process-render` will not silently undo it, and a changed/missing registered file is reported as an error instead of falling back to the older render.

## 9. Repeating, replacing, restoring, and recovering

### Rerun an import or stage operation

- An unchanged entry should be **AlreadyImported**; no duplicate Tedography photo is created.
- A correct ARW staging copy is **reused**, not overwritten. A hash mismatch is an **error**.
- If a registered display JPEG is missing or has changed since registration, that capture is **excluded from the manifest**, rather than silently reverting to the processed render.
- Changing a display is **not automatic**. It requires the approved replacement path and the Tedography import dialog's replacement choice.

### Replace changed displays applies to the whole manifest

**"Replace changed displays" is one checkbox for the whole manifest, not for one slide.** With it ticked, Tedography replaces the display of **every** entry whose display differs from the one Tedography has. That includes slides you didn't mean to change.

**This matters because some changes made in Tedography also count as a changed display.**
- **Rotating a slide in Tedography** writes a new display copy with a new hash.
- A later manifest still lists SlideScan's render for that slide, so the slide shows as **Display changed**.
- Importing that manifest with the box ticked **undoes the rotation without warning.**

**Rules:**
- **Narrow manifests:** use `stage-import --only` for the slides being replaced.
- **Read the Check result before ticking the box:** every **Display changed** row should be a slide you meant to replace. If any other slide appears, stop and find out why.
- **Required before every replacement import:** after ticking the box and checking again, confirm that **every** **Display will be replaced** row matches a photograph you intend to replace. Import only when all of them do.
- **Fix orientation and crop in SlideScan, not in Tedography:**
  - orientation: the cull screen (R / ⇧R / U / M);
  - crop: the Process view.

  Then run `process-render`, a narrow `stage-import`, and replace. This keeps SlideScan's record and Tedography's display in agreement, so nothing reverts later.
- **Ordinary group re-runs, without the box ticked, are always safe.** Changed slides are only reported, never changed.

### Discard or Trash an imported slide

- Tedography's active library is authoritative about whether a slide remains imported; SlideScan's earlier Keep decision is just import eligibility.
- **Trash** in Tedography deletes the photo's record and moves its ARW and display copy into `Slides/Library/Trash/<batch>/`.
- `stage-import` remembers having copied that ARW. Once it's gone, the slide is **reported as missing and left out** of later manifests. It's **not** silently copied back into the library.
- **To bring a trashed slide back deliberately,** name it: `stage-import … --restore TAaron-1/DSC06928`. The "missing" line in the report prints this exact argument. SlideScan copies the ARW again from `Slides/Scans`, verifies its hash, and writes a manifest; then you import it.
- **A restored slide is a new Tedography photo.** It has the same capture ID and display as before. Anything you had set in Tedography is gone with the old record and must be set again: albums beyond the import album, dates, locations, people, keywords and rating. (Verified in the pilot.)
- **Discard is the reversible choice.** Use Trash only for slides you never want back.
- Do not manually move or delete files in Tedography's managed `Slides/Library` storage to perform culling.

### Roll back a display edit

- Keep the previous edited JPEGs, the layered PSD, the RAW edits (the Lightroom catalog, or the working ARW copy with its `.xmp`), and the registration history in `Slides/Hand Edits` and SlideScan records.
- A `display-unregister` returns future manifests to the ordinary SlideScan render. **It does not by itself change an image already imported into Tedography**; you must stage a new manifest and explicitly replace the display.
- Do not treat Tedography's Trash as a permanent archive of every earlier display image.

### Remove rejected hand edits

1. Run **`display-list`** (optionally `--batch …`). It's read-only and shows each file in `Slides/Hand Edits` as one of:
   - **registered:** the slide's current display; don't delete.
   - **superseded:** an earlier version that was replaced or unregistered.
   - **never registered.**
   - **registered but missing or changed:** fix before the next `stage-import`.
2. **Delete what you no longer want in Finder.** Superseded and never-registered files are safe to delete. SlideScan never deletes hand edits itself.
3. **To retire the current hand edit:** first `display-unregister` it, or register its successor with `--replace`. Deleting a registered file makes that slide an error in the next manifest; it's never silently replaced by the render.
4. **Tedography is unaffected:** it keeps its own copy of any display it already imported.

## 10. Metadata, dates, and backup responsibilities

- **Historical dates are unknown at import.** The camera clock was wrong; the Phase 4 manifest specifies `historicalDate: null`. Assign true capture dates later in Tedography where you know them. Phase 4 does **not** automatically date the slides.
- A slide's Sony camera information is identified as **scanning equipment**, rather than the historical camera that originally photographed the scene.
- The RAW original is available for future editing; the normal display is the processed/restored JPEG. Downloading the original and downloading/viewing the display are **not interchangeable**.
- The **`slides` Tedography storage root must be backed up**, including hidden `.tedography-display` folders, *as well as* the Tedography database, which holds dates, locations, albums, and people.
- Preserve `Slides/Scans` independently as the master source archive. For significant restorations, separately back up `Slides/Hand Edits` (finished JPEGs, PSDs, and working ARW copies with their `.xmp` sidecars) and your Lightroom catalog.
- Batch names are staging provenance, not required final album organization. Move imported photographs into subject, trip, family, or date albums as you see fit.
- The current plan does **not** transfer keywords per manifest entry. The `Needs Tone`, `Needs Restoration`, and `Needs Tone and Restoration` albums are initial workflow flags.

## 11. What is and isn't automated

| Capability | Intended after a successful pilot? | Notes |
|---|---|---|
| Verified copying of approved ARWs to Tedography-managed storage | **Yes** | SlideScan `stage-import`; separate root |
| Manifest generation / grouping | **Yes** | Claude/SlideScan runs CLI; you use Tedography's dialog |
| One slide asset with original ARW + processed display JPEG | **Yes** | Core supplied-display import |
| Rerun unchanged imports without duplication | **Yes** | `AlreadyImported`; verified in the pilot |
| Replace displayed JPEG later without creating a new photo | **Yes** | Register → stage → Check/Replace → Import |
| Accept automatic cleaned images | **Yes** | `cleanup-accept` from reviewed choices |
| Save hand-edit association and working-file paths (PSD, working ARW + XMP) | **Yes** | `display-register --work` |
| List hand edits by status, to clean up rejected ones | **Yes** | `display-list` (read-only); you delete in Finder |
| Stage one batch at a time | **Yes** | `stage-import --batch` |
| Pick slides to stage on screen | **Yes** | Cull screen: select, then **Stage N for import…** |
| Report what's imported, staged, trashed or not yet staged | **Yes** | `import-status` (read-only on both sides) |
| External editing of RAW from Adobe | **Yes, using existing Adobe tools** | Does **not** change archived ARW or automatically update display |
| Separate edited version through Edit Queue | **Yes, existing Tedography workflow** | Verified on a slide in the pilot; the date stays unknown |
| Carry SlideScan's orientation, mirroring, straightening and crop into Camera Raw / Lightroom | **Yes** | `raw-edit`: working ARW + sidecar in `Hand Edits/<batch>/work/`; validated in Camera Raw 19.0 for 180°, 90° and mirrored slides. Cut-off slides crop slightly tighter |
| Automatically recover JPEG-clipped highlight detail | **No** | Requires RAW development and potentially local edits |
| Automated historical date assignment | **No** | Set dates later in Tedography |
| Automatic per-slide keywords from manifest | **No** | Use albums |
| Automatic restoration of a trashed Tedography photo and all metadata | **No** | `--restore <slide>` restages the ARW; the re-import is a new photo |
| Self-service Tedography UI for SlideScan registration/staging | **Not specified** | Current plan is CLI-based, operated by Claude/SlideScan |

## 12. Pilot acceptance checklist

Results of the isolated pilot, December 8, 2026 (11 slides; details in `PHASE4_DESIGN.md` §5):

- [x] The real `stage-import` copies **only** ARWs to the pilot root, verifying SHA-256 and leaving master scans untouched.
- [x] Tedography's manifest importer can read JPEGs from **absolute paths outside** the storage root and copy them into `.tedography-display` safely.
- [x] Ordinary, rotated, mirrored, manually cropped, and cut-off slides display as expected.
- [x] One ARW + supplied JPEG becomes **one** Tedography asset. The original is the ARW and the display is the supplied JPEG. (**Download Original** itself wasn't clicked.)
- [x] Rerun unchanged manifest → `AlreadyImported`.
- [x] Registered hand edit replaces only the display on the **same** asset; a later `process-render` and manifest rebuild preserve that selection.
- [x] Each of the three pending album groups imports correctly (including the combined tone/restoration group).
- [x] Edit Queue exports an ARW, accepts a returned `_edited` version, and preserves slide metadata/date handling.
- [x] Trash followed by ordinary `stage-import` **does not resurrect** a trashed slide; explicit restore behavior is documented (§9).
- [ ] A slide rotated in Tedography shows **Display changed** in a later group manifest. **Not tested in the pilot;** the behavior follows from Tedography's code, so the §9 rules stand.
- [x] No production Tedography database, production storage, or master scan folder is changed by the **isolated pilot**.
- [ ] After the pilot, normal Tedography starts and its production library loads correctly.
- [ ] The pilot report is reviewed **before** authorizing full import.

## 13. Quick decision guide

**I only want a better-looking version of the same slide.**  
Edit from **RAW or JPEG**, save a finished JPEG in `Slides/Hand Edits`, register it in SlideScan, rebuild the manifest, and choose **Replace changed displays** in Tedography.

**I need to recover detail from blown highlights or deep shadows.**  
Start from the **ARW in Lightroom or Camera Raw**, adjust locally as needed, export a finished JPEG, then replace the display.

**I mainly want to remove dust or scratches.**  
Usually start from the **already-cropped processed JPEG**, save it as a PSD in `Slides/Hand Edits`, edit that, and register the finished JPEG. Use RAW first only if you also need RAW-only tonal recovery.

**I want an additional creative version, not to replace the normal display.**  
Use the **Tedography Edit Queue** and its canonical external-editing instructions.

**I am unhappy with a replacement.**  
Register an earlier saved version with `display-register --replace`, or `display-unregister` to go back to the SlideScan render. Then stage a narrow manifest and explicitly replace Tedography's display again.

**A slide's orientation or crop is wrong after import.**  
Fix it in SlideScan (cull screen or Process view), re-render, stage a narrow manifest, and replace the display. Avoid rotating it in Tedography (see §9).

**I want to erase the original scans because they're now in Tedography.**  
**Do not.** The `Slides/Scans` archive is deliberately maintained independently, and the Tedography `Slides/Library` root needs its own backup and retention policy.

---

*Documentation note: This guide was updated after the Phase 4 pilot to match verified behavior. The definitive Tedography Edit Queue procedures remain in the latest `Docs/EXTERNAL_EDITING.md`, not in this guide.*
