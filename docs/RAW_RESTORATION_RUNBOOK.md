# Runbook: Restore a Slide from Its RAW and Replace Its Tedography Display

A repeatable, step-by-step procedure for **Workflow A** (RAW edit → replacement display), written from the first complete run on `T001/DSC02587` (December 9–11, 2026). The background and rules are in [SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md](SLIDESCAN_TEDOGRAPHY_USER_WORKFLOW.md), section 4. This document is the checklist. For the editing itself (Camera Raw settings, Photoshop, DustMagic, and converting to sRGB for the JPEG), see [SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md](SlideScan_RAW_Editing_and_Tedography_Display_Replacement.md), the canonical editing procedure.

**Result:** the same Tedography photograph, with the same ID, ARW original, albums, date and state, now displays your restored JPEG. Its old display moves to Tedography's Trash.

## Who does what

| Step | What | Who | Changes anything? |
|---|---|---|---|
| 0 | Check the slide is ready, and whether it's in Tedography | Claude | No (read-only) |
| 1 | Make the working ARW + sidecar (`raw-edit`) | Claude | Writes into `Hand Edits/<batch>/work/` |
| 2 | Edit: Camera Raw → Photoshop → DustMagic → final JPEG | You | Your files in `Hand Edits/<batch>/` |
| 3 | Validate the JPEG and rehearse on a database copy | Claude | No (scratch copy only) |
| 4 | Register the JPEG (`display-register`) | Claude, on your OK | SlideScan's database |
| 5 | Stage just this slide (`stage-import --only`) | Claude, on your OK | Writes a manifest; reuses the ARW copy |
| 6 | Import with **Replace changed displays** | You | Tedography |
| 7 | Verify | Claude | No (read-only) |

**Never touched:** the master scans in `Slides/Scans`, and Tedography's ARW in `Slides/Library`. Your finished JPEG and working files are read, never written.

## Setting up the commands

Every command below uses these shell variables. Set them first, in the same terminal, changing the first two for your slide:

```bash
B=T001; STEM=DSC02587
H="/Volumes/ShMedia/Tedography/Slides/Hand Edits/$B"; S=/tmp/slidescan-rehearsal
```

`$S` is a scratch folder for the rehearsal in step 3. Anything there can be deleted afterward.

## Step 0 — Is the slide ready, and is it already in Tedography? (read-only)

The slide must be **Keep** in the review screen, **approved** in the Process view, and **rendered**. It also needs a Keep, tone, restoration or both state in the cull screen, which decides its `--group` in step 5.

Check whether it's already imported. To avoid touching the real database, work on a copy made with `VACUUM INTO` (never `cp`, because the database is in WAL mode):

```bash
mkdir -p $S && rm -f $S/inv.sqlite && sqlite3 ~/src/slidescanReports/inventory.sqlite "VACUUM INTO '$S/inv.sqlite'"
```

```bash
cd ~/src/slidescan && pnpm inventory import-status --db $S/inv.sqlite --reports $S && grep "$B/$STEM," $(ls -t $S/import/slides/status-*.csv | head -1)
```

This reads Tedography's database without changing it. Read the slide's row:

| `status` column | Meaning | Tedography step (step 6) |
|---|---|---|
| `imported` | Already in Tedography | **Replace changed displays** (this runbook) |
| `staged` | Staged, not imported yet | A plain import; nothing to replace |
| `not-staged` | Never staged | Steps 4–5 then a plain import |
| `trashed` | Staged, then trashed in Tedography | Ask Claude first: it needs `--restore` |
| `display-out-of-date` | Imported, but Tedography's display isn't SlideScan's current one | Usually a registered edit that hasn't been imported yet: steps 5–6 |

The row also shows the group (`keep`, `tone`, `restoration` or `both`), the Tedography ID and the albums. Note the group and the album.

## Step 1 — Make the working RAW/XMP pair

`raw-edit` copies the slide's ARW from `Slides/Scans` into `Hand Edits/<batch>/work/`, verified by SHA-256. Beside it, it writes a Camera Raw sidecar carrying SlideScan's orientation, mirroring, straightening and crop.

1. **If `$H/work/$STEM.xmp` already exists and you want SlideScan's framing,** move it aside first; `raw-edit` never overwrites a sidecar holding someone else's edits. For DSC02587 it went to `work/_archive/DSC02587.adobe-original-2026-12-09.xmp`. Never delete one.
2. Dry run, then the real run:

   ```bash
   cd ~/src/slidescan && pnpm inventory raw-edit $B/$STEM --dry-run
   ```

   ```bash
   cd ~/src/slidescan && pnpm inventory raw-edit $B/$STEM
   ```

   Expected: "ARW copied" (or "already there") and "sidecar written". It also prints the size Camera Raw should show, equal to SlideScan's render: "Camera Raw should show 4750 × 3203 (SlideScan's JPEG: 4750 × 3203)" for DSC02587.

## Step 2 — Edit (you)

1. **Camera Raw:** open `$H/work/$STEM.ARW` from Bridge, or by dragging it onto Photoshop. **Never open the ARW in `Slides/Scans` or `Slides/Library`**: Camera Raw would write a sidecar beside it. Check that it opens upright and cropped, at the size `raw-edit` printed. Make your RAW adjustments; they're saved into the `.xmp`.
2. **Photoshop:** open the result in Photoshop and do the restoration there; for DSC02587, Modern Enhancement. Save a layered PSD in `$H/`, e.g. `DSC02587-Modern-Enhancement.psd`.
3. **DustMagic (optional):** export a TIFF for it into `$H/`, e.g. `DSC02587-Modern-Enhancement-PreDustMagic.tif`. Have DustMagic save its cleaned output under a new name or in a subfolder, e.g. `$H/cleaned/`.
4. **Final JPEG:** save it **once**, under a **new name**, in `$H/`, e.g. `DSC02587-Modern-Enhancement-Cleaned.jpg`:
   - full resolution, never larger than the render; keep the `raw-edit` crop;
   - upright, EXIF orientation 1;
   - sRGB, 8-bit;
   - never over a JPEG that's already registered: each version gets a new name.
5. Keep every working file where it is. They'll be recorded with the registration, and they let you revise later.

## Step 3 — Validate and rehearse (read-only)

**3a. The JPEG's size and color profile:**

```bash
sips -g pixelWidth -g pixelHeight -g profile -g format "$H/DSC02587-Modern-Enhancement-Cleaned.jpg" /Volumes/ShMedia/Tedography/Slides/Processed/$B/$STEM.jpg
```

`sips -g` only reads. Expect `format: jpeg`, a profile starting with `sRGB`, and a width and height no larger than the render's (the second file listed).

**3b. Rehearse the registration and staging on a database copy.** `display-register` does SlideScan's own checks: complete decode, long side at least 1,000 px, EXIF orientation 1, no larger than the render, and similarity to the render of at least 0.85. Running it against the copy from step 0 runs every check without changing the real database. Make a fresh copy first if step 0 was some time ago.

```bash
cd ~/src/slidescan && pnpm inventory display-register $B/$STEM "$H/DSC02587-Modern-Enhancement-Cleaned.jpg" --work "$H/DSC02587-Modern-Enhancement.psd" --work "$H/work/$STEM.ARW" --work "$H/work/$STEM.xmp" --note "rehearsal" --db $S/inv.sqlite --reports $S
```

```bash
cd ~/src/slidescan && pnpm inventory stage-import --root-id slides --dest /Volumes/ShMedia/Tedography/Slides/Library --group keep --only $B/$STEM --dry-run --db $S/inv.sqlite --reports $S
```

Expected results (DSC02587's actual output):

- **Registration:** "compared with its render (4750×3203): similarity 0.99" and "registered …".
- **Staging:** "would be copied 0, reused 1 … missing 0, errors 0. Manifest entries: 1 (render 0, cleaned 0, hand edit 1)".

**If registration is refused:**
- **"larger than the render"** or **"picture doesn't match"**: the edit wasn't made from SlideScan's framing, or it's upside down, mirrored or a different slide. Fix the edit.
- **`--allow-mismatch`** is only for a *deliberate* difference, such as choosing a different crop in Camera Raw. It wasn't needed or used for DSC02587. If you do use it, the override is written into the note permanently.

## Step 4 — Register (writes to SlideScan's database)

Use one `--work` per working file, with full paths. Leave out any that don't exist; the command refuses a missing file. Write a note describing the workflow.

```bash
cd ~/src/slidescan && pnpm inventory display-register $B/$STEM "$H/DSC02587-Modern-Enhancement-Cleaned.jpg" --work "$H/DSC02587-Modern-Enhancement.psd" --work "$H/work/$STEM.ARW" --work "$H/work/$STEM.xmp" --work "$H/DSC02587-Modern-Enhancement-PreDustMagic.tif" --work "$H/cleaned/DSC02587-Modern-Enhancement-PreDustMagic.tif" --note "Workflow A: Camera Raw (raw-edit sidecar, SlideScan framing) -> Photoshop Modern Enhancement -> DustMagic cleanup."
```

- **Effect:** one row in SlideScan's display registrations, with the JPEG's path, SHA-256 and size, the working files and the note, plus a log entry. No image file is written.
- **Expected:** "similarity 0.99", "registered … as its display", the list of working files, then "Next: stage-import …".
- **Already has a registered display?** You'll get "already has a registered … display; use --replace". Add `--replace` only if you mean to supersede it. The old one stays in the log.
- **Undoing it:** `pnpm inventory display-unregister $B/$STEM` puts the slide back on its render. It's logged, and the files are untouched.

**From now on, never modify or re-save the registered JPEG.** Its hash is recorded, and staging refuses a slide whose registered file has changed.

## Step 5 — Stage just this slide (writes a manifest)

Use the group from step 0. Always use `--only`. Never stage a whole group for a replacement, because **Replace changed displays** applies to every entry in the manifest.

```bash
cd ~/src/slidescan && pnpm inventory stage-import --root-id slides --dest /Volumes/ShMedia/Tedography/Slides/Library --group keep --only $B/$STEM
```

- **Effect:** the ARW copy already in `Slides/Library/<batch>/` is re-hashed and **reused**, not copied or overwritten. A one-entry manifest and a report are written to `~/src/slidescanReports/import/slides/`.
- **Expected:** "copied 0, reused 1, … missing 0, errors 0. Manifest entries: 1 (render 0, cleaned 0, hand edit 1)", then:

  ```
  Report:   /Users/tedshaffer/src/slidescanReports/import/slides/stage-import-keep-<time>.txt
  Manifest: /Users/tedshaffer/src/slidescanReports/import/slides/keep-<time>.json
  ```

  For a slide not yet in Tedography, expect "copied 1" instead.

Optionally, check the manifest has one entry whose `displayPath` is your JPEG and whose `displaySha256` matches it:

```bash
cat /Users/tedshaffer/src/slidescanReports/import/slides/keep-<time>.json
```

```bash
shasum -a 256 "$H/DSC02587-Modern-Enhancement-Cleaned.jpg"
```

The manifest also appears under **Manifests** on the cull screen, with a **Copy path** button.

## Step 6 — Import in Tedography (you)

Import → **Import from SlideScan Manifest…**, paste the manifest path, then:

1. Click **Check**. **Only** your slide should show **Display changed**. If anything else does, stop.
2. Tick **Replace changed displays** and click **Check** again. Confirm that **every** row reading **Display will be replaced** is a photo you mean to replace. Here, that's exactly one.
3. If it asks for an album, choose the slide's current album (from step 0).
4. Click **Import**.

For a slide that isn't in Tedography yet, skip the checkbox: it's a plain import.

## Step 7 — Verify (read-only)

Make a fresh database copy, as in step 0, and run `import-status` again. The slide's row should now read:

- **`status`: `imported`**, not `display-out-of-date`. That means Tedography's display hash equals your registered JPEG's;
- **`display`: `hand`**;
- the **same Tedography ID, albums and state** as before.

Then check the files:

```bash
ls -la /Volumes/ShMedia/Tedography/Slides/Library/$B/.tedography-display/ | grep $STEM; find /Volumes/ShMedia/Tedography/Slides/Library/Trash/$B -iname "*$STEM*"
```

Expect your edit, named `<stem>__<first 12 of its SHA-256>.jpg` (DSC02587: `DSC02587__36d1e9da104a.jpg`), and the old display in Trash (`Trash/T001/.tedography-display/DSC02587__748e6afaa7f7.jpg`). Finally, look at the photo in Tedography.

## Revising the restoration later

1. Reopen `$H/work/$STEM.ARW` in Camera Raw, which resumes from its `.xmp`, or reopen the PSD.
2. Export a **new** JPEG with a new name (e.g. `…-v2.jpg`).
3. Repeat steps 3–7, adding **`--replace`** to the step 4 command. Since December 12, `display-register` keeps the working files already recorded, so the revision's command needs only new files in `--work` (and `--remove-work` to drop one).

**Shorter, since December 12: `display-update`** does the checks (step 3), the backup, registration (step 4) and narrow staging (step 5) in one command, keeping the recorded working files and adding new ones it finds:

```bash
cd ~/src/slidescan && pnpm inventory display-update $B/$STEM --check
cd ~/src/slidescan && pnpm inventory display-update $B/$STEM "$H/<new JPEG>" --expect-sha <SHA-256 from the check> --note "<what this version changed>"
```

`--check` writes nothing and is also the rehearsal; for extra safety, run both on a `VACUUM INTO` copy first with `--db` and `--reports`, as in step 3b. It was rehearsed this way on DSC02587's revision 2: same five working files, and a manifest identical to the one made by hand.

## Risks and rules, in one place

- `Slides/Scans` and `Slides/Library` are never edited by hand, and never opened in Camera Raw or Lightroom.
- Never re-save a registered JPEG. A new version means a new name plus `--replace`.
- Replacement manifests are always narrow (`--only`). Read Tedography's **Check** result before ticking **Replace changed displays**: it would also undo rotations made in Tedography on any other slide in the manifest.
- `--allow-mismatch` is only for deliberate differences, and it's recorded in the note.
- Back up `Slides/Hand Edits`: it holds the finished JPEG, PSD, TIFFs and working ARW with its `.xmp`. The `._` files beside them are macOS metadata from saving on ShMedia, and harmless.

## Reference: the DSC02587 run

| Item | Value |
|---|---|
| Finished JPEG | `Hand Edits/T001/DSC02587-Modern-Enhancement-Cleaned.jpg`, 4750×3203, sRGB, SHA-256 `36d1e9da104a…` |
| Similarity to render | 0.99 (minimum 0.85); `--allow-mismatch` not used |
| Working files recorded | PSD; `work/DSC02587.ARW` + `.xmp`; pre-DustMagic TIFF; DustMagic's cleaned TIFF (`cleaned/`) |
| Staging | copied 0, reused 1, errors 0; 1 entry (hand edit) |
| Manifest | `~/src/slidescanReports/import/slides/keep-2026-12-11T05-49-09.json` |
| Tedography | Same photo (`338db975-…`), album "Southwest - Spring 1999"; display replaced; old display in `Slides/Library/Trash/T001/.tedography-display/` |
