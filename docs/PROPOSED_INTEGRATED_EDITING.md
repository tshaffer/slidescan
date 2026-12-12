# Proposed: Editing an Imported Slide from Inside Tedography

> **Status: proposal, not built.** This describes what editing a slide would look like once Tedography can call SlideScan directly. Today's procedure is in [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md) §4–5 and [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md). Nothing here works yet.
>
> **Built so far (December 12, 2026):** Phase 1 is built. In SlideScan: `display-update`, `display-register` keeping recorded working files, and `raw-edit --json`. In Tedography: `/api/slidescan` (status, slide info and checks, Edit RAW, Continue Photoshop Edit, Edit Render, replace with read-back, Retry import, previews) and, in the Inspector, the **Edit Slide (SlideScan)** section with **Next steps** messages and the **Use Finished Edit as Display…** dialog. Tested with a stand-in SlideScan, smoke-tested against the real one on a database copy, and the dialog checked read-only on DSC02587. Phase 2 is built too: `display-history`, `display-restore` and `display-restage` in SlideScan; **Display History…** with Restore, and the **Edit in progress** reminder, in Tedography; restores rehearsed on a database copy, the dialog checked read-only. Not yet run for real: **Replace**, **Restore** and the buttons that open files (the tests below).
>
> **Revised December 12, 2026** after ChatGPT's review: recovery from a failed import, explicit confirmation of the chosen JPEG, keeping earlier working-file references, separate actions for the PSD and the RAW, safeguards, tests, and a transition plan.

## What changes

Today, after editing, you ask Claude to run `raw-edit`, then later to validate, rehearse, register and stage, and then you import a manifest by hand. In this proposal:

- **SlideScan** gets one combined command, `display-update`. It backs up its database, finds and checks your finished JPEG, registers it (as a replacement if needed) with its working files, and stages a manifest for just that slide.
- **Tedography** gets actions on a scanner photo: **Edit RAW in Camera Raw** (the main editing action), **Continue Photoshop Edit** (once a PSD exists), **Edit Render in Photoshop** (the quicker alternative), **Prepare RAW for Lightroom**, and **Use Finished Edit as Display…**. They run SlideScan's commands and import the result for that one photo.

SlideScan stays the record of which display each slide has, so a later re-stage never brings an old display back. Your editing in Camera Raw and Photoshop stays exactly as it is.

## One-time setup

1. In `apps/api/.env`, set:

   ```
   TEDOGRAPHY_SLIDESCAN_DIR=/Users/tedshaffer/src/slidescan
   TEDOGRAPHY_PHOTOSHOP_APP=/Applications/Adobe Photoshop 2027/Adobe Photoshop 2027.app
   ```

   and restart the API.
   - Without `TEDOGRAPHY_SLIDESCAN_DIR`, none of the actions below appear.
   - `TEDOGRAPHY_PHOTOSHOP_APP` is the **full path** of the Photoshop to open, because more than one can be installed (here, 2027 and the Beta). They share one bundle ID (`com.adobe.Photoshop`), so only a path picks a specific one, and the yearly name change would break anything that looked it up by name.
   - Without it, or if the path doesn't exist (checked when the API starts), the Photoshop actions become **Show in Finder** instead, saying why. Tedography never falls back to the default app for `.ARW` files, which on most Macs is Preview.
   - **After upgrading Photoshop,** change the path to the new version and restart the API.
2. Nothing else: Tedography already knows each slide's batch and stem, from its ARW's path (`T001/DSC02587.ARW`) and SlideScan's capture ID.

**Where Photoshop opens.** Tedography's API launches it with the macOS `open` command, on the Mac the API runs on, not on the device you clicked from. Clicked from the iPad, Photoshop opens on the Mac.

## Workflow A: edit from the RAW

1. **In Tedography, select the slide** and choose **Edit RAW in Camera Raw** (Inspector, or toolbar **⋯**).
   - Tedography runs `raw-edit` for it. The first time, this copies the ARW into `Hand Edits/<batch>/work/` and writes the Camera Raw sidecar with SlideScan's framing. Later times, it reuses them and keeps your earlier Camera Raw settings.
   - Tedography then opens the working ARW in the Photoshop named by `TEDOGRAPHY_PHOTOSHOP_APP` (`open -a "<that app>" "<working ARW>"`). Photoshop always opens a RAW file in Camera Raw first, which reads the sidecar, so it opens upright and cropped. You don't find or open the file yourself.
   - If Photoshop isn't configured, Tedography shows the working ARW in Finder instead, and you open it in Photoshop yourself.
   - *To confirm when built:* that this works whether or not Photoshop is already running.
2. **Edit as you do now.** Camera Raw adjustments, then **Open** into Photoshop, then retouching, DustMagic and so on.
3. **Save your working files in `Hand Edits/<batch>/`**: the PSD, and any TIFFs. Start each file name with the stem (`DSC02587-…`), so they're found as working files automatically.
4. **Export the finished JPEG into `Hand Edits/<batch>/`**, name starting with the stem, full resolution, sRGB, upright. Give each version a new name (`DSC02587-…-v3.jpg`); never save over an earlier one.
5. **Back in Tedography, choose Use Finished Edit as Display…** on the same slide. The dialog shows:
   - **the JPEG it suggests**, the newest JPEG in `Hand Edits/<batch>/` or `work/` whose name starts with the stem, with its **full file name, date and time, dimensions and a thumbnail**. It's a suggestion, not a choice: check that it's the version you mean, or **Choose another…** (the file picker only offers that slide's folders). Intermediate and test exports are easy to mistake for the final one;
   - the checks: decodes, size, color profile, orientation, and similarity to SlideScan's render, each passed or failed;
   - **the working files**, in two lists:
     - **already recorded**: every working file from the previous registration, all kept. One leaves the record only if you click **Remove** beside it;
     - **newly found**: PSDs, TIFFs, and the working ARW and `.xmp` in the slide's folders that aren't recorded yet, ticked by default. Untick any that don't belong;
   - a **Note** field, filled from the previous registration when this is a revision. Say what this version changed;
   - the current display beside the new one, large enough to compare them.
6. **Click Replace**, which confirms that exact file (by its hash: if the file changes after the dialog opened, **Replace** stops and asks you to check again). Then:
   1. SlideScan backs up its database, registers the JPEG and stages a one-slide manifest;
   2. Tedography imports that manifest for this photo only, with replacement on. The previous display goes to `Slides/Library/Trash/<batch>/.tedography-display/`, as it does now;
   3. Tedography reads the photo back, and reports success only when its display hash matches the new JPEG and its identity, albums, capture date and ARW are unchanged.

   If step 2 or 3 fails, see "If a replacement doesn't finish" below.
7. **Look at the slide.** Same photo, albums, date and ARW; new display.

If a check fails, **Replace** is disabled and the dialog says why.

**Allow mismatch is for deliberate exceptions only**, for example a much heavier crop. The box appears only when the similarity check fails, and shows which part failed and why. Ticking it requires a note explaining the difference, and the override is recorded with the registration, as `--allow-mismatch` does today. It can't override the other checks (decoding, size, color profile, orientation).

### If a replacement doesn't finish

Registering in SlideScan and importing into Tedography are two steps in two systems, so the second can fail after the first succeeded (drive disconnected, API restarted). That leaves a state SlideScan already recognizes: `import-status` calls it `display-out-of-date`, SlideScan holding a newer display than Tedography. It's the same state as between staging and import in today's manual procedure, and nothing needs undoing:

- SlideScan's registration is the intended state and is kept.
- The dialog, and the photo's Inspector, show **Replacement incomplete: the new display is registered but not yet in Tedography**, with **Retry import**.
- **Retry import** imports the same one-slide manifest again (the import is safe to repeat) and runs the same read-back check. Nothing is registered twice.
- Success is never reported until both systems agree.
- If you'd rather abandon the replacement, **Go back to the previous display** re-registers the previous JPEG (see Display History).

## Workflow B: edit from the render

1. **Select the slide** and choose **Edit Render in Photoshop**. Tedography opens, in the configured Photoshop (or shows in Finder, as above), SlideScan's render (or its automatic cleanup, if you chose **Use cleaned** for that slide).
2. **Before changing anything, Save As a PSD in `Hand Edits/<batch>/`**, name starting with the stem. This step stays yours: Photoshop doesn't let another program pick where you save.
3. **Edit, then export the finished JPEG** into the same folder, as in Workflow A, step 4.
4. **Use Finished Edit as Display…** and **Replace**, as in Workflow A, steps 5–7.

## Using Lightroom Classic for a slide

Any slide can go through Lightroom Classic instead of Camera Raw and Photoshop; the return step is the same.

**One-time:** in Lightroom, add the `Slides/Hand Edits` folder to the catalog (**Import → Add**, no files needed yet). Create an export preset, e.g. "SlideScan Display": JPEG, quality 92–100, sRGB, no resizing, output sharpening or watermark, all metadata, file name starting with the stem. Its location can be `Slides/Hand Edits/<batch>/` or "Same folder as original photo" (`work/`); both are searched.

1. **In Tedography, select the slide** and choose **Prepare RAW for Lightroom**. Tedography runs `raw-edit` (as in Workflow A, step 1) and shows the working ARW's folder. Lightroom can't be told by another program to add a photo to its catalog, so it doesn't open Lightroom.
2. **In Lightroom, right-click `Hand Edits` in the Folders panel → Synchronize Folder.** The new ARW comes in upright and cropped from its sidecar.
3. **Edit in Develop.** For retouching, **Edit in Adobe Photoshop** (⌘E) saves a TIFF or PSD beside the ARW, and it's found as a working file.
4. **Metadata → Save Metadata to File** (⌘S), so the `.xmp` holds your Lightroom edits.
5. **Export with the preset.**
6. **Use Finished Edit as Display…** and **Replace**, as in Workflow A, steps 5–7. The dialog also:
   - warns, without blocking, when the `.xmp` is older than the JPEG: your Lightroom edits may not have been saved to the file (step 4);
   - has a **Lightroom catalog** field for the note, remembered from your last use, so the record says where the edits live.

**Cautions** (the same as today, see [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md) §4, "Using Lightroom Classic"): never import `Slides/Scans` or `Slides/Library` into Lightroom; one editor per slide; keep the catalog and its backups.

## Revising an edit later

A finished slide has two kinds of saved work, and they're resumed separately:

- **The RAW development** (tone, color, crop) is in the `.xmp` sidecar, or in the Lightroom catalog.
- **The retouching** (dust, people removed, sky correction) is in the layered PSD.

Reopening the ARW doesn't bring back the PSD's layers. So when a slide has a recorded PSD, Tedography offers two actions:

- **Continue Photoshop Edit** opens the layered PSD. Most revisions start here.
- **Reopen RAW in Camera Raw** opens the working ARW with your saved Camera Raw settings, for revised RAW development. You'd then bring the result into the PSD as a new layer, or start a new PSD.

For a Lightroom slide, open it in Lightroom: the edits are in the catalog.

Either way, export a new JPEG under a new name, then **Use Finished Edit as Display…**. The dialog shows it as a revision, keeps all the previously recorded working files, and the earlier version stays in SlideScan's history.

## Going back to an earlier display

Planned as **Display History…** on the slide: every registered version, with the date and note, and whether its file is **available** (present, and its hash matches what was recorded), **missing** or **changed**. SlideScan's `display-list` already checks this. **Restore** is offered only for available files; it re-registers that JPEG and imports it as above, with the same read-back check. Choosing **SlideScan render** goes back to the automatic render (today's `display-unregister`).

## What you no longer do

- Ask Claude to run `raw-edit`, find the working ARW yourself, or type paths.
- Ask for validation, a rehearsal, registration or staging; list working files; write the note in a message.
- Pick a manifest in the Import dialog, run Check twice and tick **Replace changed displays**.

## What stays manual

- All editing in Camera Raw, Photoshop and DustMagic.
- Saving working files and exporting the JPEG into `Hand Edits/<batch>/` with a new name.
- In Workflow B, the first Save As.
- Looking at the result.

## What Tedography tells you next

Every action that runs a SlideScan step ends with a short **Next steps** message: what just happened, then numbered steps with this slide's real names and folders filled in. The message stays until you close it, with **Copy** (for the folder path) and **Help** (the full steps). When a step fails, the message says what went wrong and what to do about it, instead of a bare error.

### After Edit RAW in Camera Raw

> **Opened DSC02587.ARW in Photoshop 2027 (Camera Raw).** It's your working copy in `Hand Edits/T001/work/`, upright and cropped as SlideScan rendered it. *(First time: "SlideScan made a working copy of the ARW." Later: "Your earlier Camera Raw settings are kept.")*
>
> 1. Edit in Camera Raw, then click **Open** to continue in Photoshop.
> 2. Save your PSD (and any TIFFs) in `Hand Edits/T001/`, names starting with `DSC02587`.
> 3. Export the finished JPEG into the same folder: full size, sRGB, **a new name** (e.g. `DSC02587-…-v3.jpg`).
> 4. Come back to this photo and choose **Use Finished Edit as Display…**.

If it showed the file in Finder instead: "**Photoshop isn't set up** (`TEDOGRAPHY_PHOTOSHOP_APP` is missing, or that app isn't there). The working ARW is selected in Finder: open it in Photoshop yourself, then follow the same steps."

### After Edit Render in Photoshop

> **Opened SlideScan's render of T001/DSC02587 in Photoshop 2027.**
>
> 1. **Before changing anything, File → Save As** a PSD in `Hand Edits/T001/`, e.g. `DSC02587.psd`. Never save over the render.
> 2–3. Edit, then export the finished JPEG as above.
> 4. Choose **Use Finished Edit as Display…**.

### After Prepare RAW for Lightroom

> **The working ARW is ready:** `Hand Edits/T001/work/DSC02587.ARW`, with its sidecar.
>
> 1. In Lightroom, right-click **Hand Edits** in the Folders panel → **Synchronize Folder**.
> 2. Edit in Develop (⌘E for Photoshop retouching).
> 3. **Metadata → Save Metadata to File** (⌘S).
> 4. Export with your "SlideScan Display" preset.
> 5. Choose **Use Finished Edit as Display…**.

### In the Use Finished Edit as Display… dialog

Each failed check says what to do, for example:

- *No JPEG found:* "No JPEG starting with `DSC02587` in `Hand Edits/T001/` or `work/`. Export one there, or **Choose another…**."
- *Larger than the render:* "This looks exported from the whole camera frame. Export from your working file instead."
- *Doesn't match the render:* "It may be upside down, mirrored or a different slide. If the difference is deliberate, tick **Allow mismatch**."
- *Not sRGB or not upright:* "Export again with Color Space sRGB" / "…without a rotation tag."
- *Already registered:* "This JPEG is already the display. To change it, export a new version under a new name."
- *Allow mismatch ticked without a note:* "Say why this version differs from the render."

And one **warning** that doesn't block **Replace**:

- *Sidecar older than the JPEG (Lightroom):* "Your Lightroom edits may not be saved in the `.xmp`. If so, press ⌘S in Lightroom, then **Check again**." It's a hint, not proof: an older sidecar can be fine.

### After Replace

> **DSC02587's display is replaced** with `DSC02587-…-v3.jpg`. The previous display is in `Slides/Library/Trash/T001/.tedography-display/`; SlideScan keeps it in the slide's history.
>
> Checked: the photo's display matches the new JPEG; its identity, albums, capture date and ARW are unchanged.
>
> - Look at the photo now to check it.
> - **To revise later:** **Continue Photoshop Edit** (your PSD) or **Reopen RAW in Camera Raw** (your RAW settings), then export a new version.
> - **To go back:** **Display History…**.

### When SlideScan can't run

- *Drive not connected:* "`/Volumes/ShMedia` isn't available. Connect the drive and try again."
- *SlideScan not found:* "`TEDOGRAPHY_SLIDESCAN_DIR` isn't set, or isn't a SlideScan folder."
- *A step failed:* SlideScan's own message, plus "Nothing was changed" when that's true. `display-update` writes nothing until every check passes.
- *Registered, but the import failed:* "**Replacement incomplete.** SlideScan has the new display; Tedography still shows the old one. **Retry import**." (See "If a replacement doesn't finish".)
- *Already running:* a second click while a replacement is in progress does nothing but say so.

### A reminder that stays on the photo

Until a finished edit is used, the Inspector shows an **Edit in progress** line on the slide, for example "PSD `DSC02587-Modern-Enhancement.psd` changed after the current display; no JPEG exported yet" or "Newest JPEG `DSC02587-…-v3.jpg` isn't the display yet → **Use Finished Edit as Display…**". It appears when any of the slide's working files (PSD, TIFF, `.xmp`) or a JPEG in its folders is newer than its registered display, so an edit you set aside isn't forgotten. A **Replacement incomplete** line takes priority over it.

## Safeguards

- **Slide identity comes from Tedography's records, not the browser.** The browser sends only the photo's asset ID, and a JPEG chosen inside that slide's `Hand Edits` folders. The API works out the batch and stem from the asset's SlideScan capture ID and its ARW's path in the `slides` storage root, and refuses anything else. SlideScan independently refuses files outside its folders, and never writes in `Slides/Scans`, `Slides/Library`, `Processed` or `Cleaned`.
- **Same checks as today.** The dialog runs `display-register`'s existing checks (the ones DSC02587 passed), not new ones.
- **Database backup** before every registration, as now.
- **During implementation testing,** every run is first rehearsed on a `VACUUM INTO` copy of SlideScan's database and a scratch Tedography database, as was done for DSC02587. In daily use, `display-update --check` (the same checks, nothing written) takes the rehearsal's place.
- **One replacement at a time** per slide; repeated clicks are ignored.

## Testing before it replaces today's procedure

First on copies (SlideScan's database copy, a scratch Tedography database, a scratch library folder), then for real on one slide:

| Test | Expected |
|---|---|
| First-time RAW edit | Working ARW and `.xmp` made; opens in the configured Photoshop, upright and cropped like the render, whether or not Photoshop was already running |
| First replacement | Exactly one Tedography photo changes; its ARW, identity, albums and capture date are unchanged; the old display is in Trash |
| Second revision | All earlier working files still recorded; history shows both versions |
| Import fails after registration | Reported as incomplete; **Retry import** finishes it; nothing registered twice |
| Restore an earlier display | Only available files offered; the photo's identity and metadata unchanged |
| Lightroom | Synchronize Folder picks up a new ARW in `Hand Edits/<batch>/work/` and applies its sidecar |
| Failures | Drive disconnected, duplicate clicks, a path outside the slide's folders, a JPEG changed between preview and **Replace**, an old JPEG chosen by mistake |

The last test is a real end-to-end restoration of a slide, not just the individual commands.

## Transition plan

1. Until the integration passes the tests above, [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md) and [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md) stay the working procedure.
2. After it passes, §§4–5 and the Lightroom section of the workflow guide are rewritten around the Tedography actions, and this proposal's content moves into them.
3. The command-line procedures move to an advanced and troubleshooting appendix (and the runbook), for when Tedography can't run a step.

## The pieces to build, in order

**Phase 1, the core replacement path:**

1. **SlideScan:**
   - `display-update <batch/stem> [jpg]` with `--check` (all checks, nothing written), `--json`, a suggested JPEG and newly found working files (in `Hand Edits/<batch>/` and its `work/`), the previous registration's working files carried forward, a non-blocking warning when the `.xmp` is older than the JPEG, `--allow-mismatch` requiring a note, and an automatic database backup. Useful on its own from the command line.
   - `display-register --replace` keeps the existing working-file list by default (today it replaces it with whatever `--work` gives), with an explicit way to remove one.
2. **Tedography API:** an optional SlideScan bridge that runs those commands (`TEDOGRAPHY_SLIDESCAN_DIR`), taking only an asset ID; opening files in the configured Photoshop (`TEDOGRAPHY_PHOTOSHOP_APP`, checked at startup) or revealing them in Finder; a single-photo supplied-display import with replacement on; the read-back check; and **Retry import**.
3. **Tedography web:** the editing actions, the **Use Finished Edit as Display…** dialog, the **Replacement incomplete** state and the **Next steps** messages. SlideScan's `--json` output gives each step's facts (paths, first time or not, check results), and Tedography turns them into the messages.

**Phase 2:** **Display History…** with Restore, and the **Edit in progress** reminder.
