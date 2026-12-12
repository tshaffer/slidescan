# Proposed: Editing an Imported Slide from Inside Tedography

> **Status: proposal, not built.** This describes what editing a slide would look like once Tedography can call SlideScan directly. Today's procedure is in [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md) §4–5 and [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md). Nothing here works yet.

## What changes

Today, after editing, you ask Claude to run `raw-edit`, then later to validate, rehearse, register and stage, and then you import a manifest by hand. In this proposal:

- **SlideScan** gets one combined command, `display-update`. It backs up its database, finds and checks your finished JPEG, registers it (as a replacement if needed) with its working files, and stages a manifest for just that slide.
- **Tedography** gets two actions on a scanner photo, **Edit RAW in Camera Raw** and **Use Finished Edit as Display…**. They run SlideScan's commands and import the result for that one photo.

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
   - the JPEG it found: the newest JPEG in `Hand Edits/<batch>/` whose name starts with the stem. **Choose another…** if that isn't the one;
   - the checks: decodes, size, color profile, orientation, and similarity to SlideScan's render, each passed or failed;
   - the working files it found (PSD, TIFFs, working ARW and `.xmp`). Untick any that don't belong;
   - a **Note** field, filled from the previous registration when this is a revision. Say what this version changed;
   - the current display beside the new one, so you can compare them.
6. **Click Replace.** Tedography has SlideScan back up its database, register and stage the slide, then imports that one-slide manifest with replacement on. The previous display goes to `Slides/Library/Trash/<batch>/.tedography-display/`, as it does now.
7. **Look at the slide.** Same photo, albums, date and ARW; new display.

If a check fails, **Replace** is disabled and the dialog says why. When a difference is deliberate (for example, a much heavier crop), there's an **Allow mismatch** box; ticking it records the override in the note, as `--allow-mismatch` does today.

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
   - warns when the `.xmp` is older than the JPEG: your Lightroom edits probably weren't saved to the file (step 4);
   - has a **Lightroom catalog** field for the note, remembered from your last use, so the record says where the edits live.

**Cautions** (the same as today, see [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md) §4, "Using Lightroom Classic"): never import `Slides/Scans` or `Slides/Library` into Lightroom; one editor per slide; keep the catalog and its backups.

## Revising an edit later

Choose **Edit RAW in Camera Raw** again: your Camera Raw settings are still in the sidecar. (For a Lightroom slide, just open it in Lightroom: the edits are in the catalog.) Open your PSD to continue retouching. Export a new JPEG under a new name, then **Use Finished Edit as Display…**. The dialog shows it as a revision, and the earlier version stays in SlideScan's log.

## Going back to an earlier display

Planned as **Display History…** on the slide: every registered version, with the date and note. Picking one re-registers that JPEG and imports it as above. Choosing **SlideScan render** goes back to the automatic render (today's `display-unregister`).

## What you no longer do

- Ask Claude to run `raw-edit`, find the working ARW yourself, or type paths.
- Ask for validation, a rehearsal, registration or staging; list working files; write the note in a message.
- Pick a manifest in the Import dialog, run Check twice and tick **Replace changed displays**.

## What stays manual

- All editing in Camera Raw, Photoshop and DustMagic.
- Saving working files and exporting the JPEG into `Hand Edits/<batch>/` with a new name.
- In Workflow B, the first Save As.
- Looking at the result.

## The pieces to build, in order

1. **SlideScan:** `display-update <batch/stem> [jpg]` with `--check` (all checks, nothing written), `--json`, automatic JPEG and working-file discovery (in `Hand Edits/<batch>/` and its `work/`), a warning when the `.xmp` is older than the JPEG, and an automatic database backup. Useful on its own from the command line.
2. **Tedography API:** an optional SlideScan bridge that runs those commands (`TEDOGRAPHY_SLIDESCAN_DIR`); opening files in the configured Photoshop (`TEDOGRAPHY_PHOTOSHOP_APP`, checked at startup) or revealing them in Finder; and a single-photo supplied-display import with replacement on.
3. **Tedography web:** the actions and the dialog above.
