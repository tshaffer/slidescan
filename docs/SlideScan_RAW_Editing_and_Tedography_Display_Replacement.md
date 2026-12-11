# SlideScan → Tedography: Repeatable RAW Editing and Display Replacement

**Worked example:** `T001/DSC02587`  
**Completed:** December 11, 2026  
**Revised:** December 11, 2026, incorporating Claude’s post-import verification and technical corrections  
**Workflow:** Existing Tedography slide → prepare a RAW/XMP working pair → enhance in Adobe Camera Raw → finish in Photoshop → optionally clean with DustMagic → export a finished JPEG → register in SlideScan → stage a *single-slide* manifest → replace the existing Tedography display.

> **Status and scope.** This documents the procedure actually followed for `DSC02587`, plus explicit guidance for repeating it on another slide. Claude confirmed the underlying SlideScan commands against its code, rehearsed registration and staging on a throwaway database, then performed the actual registration and staging. The user subsequently completed the Tedography import. This is **Workflow A: edit from RAW and replace the display**, not an Edit Queue import that creates an additional edited version. Other workflows and unusual slides may require different steps.

## 1. What this workflow preserves—and what it changes

- **Preserved:** archival RAW in `Slides/Scans`, Tedography-managed RAW in `Slides/Library`, and the identity, albums, and established metadata of the existing Tedography photo.
- **Editable working source:** a copied `.ARW` with an adjacent `.xmp` sidecar recording SlideScan's geometry and subsequent Adobe Camera Raw edits. The `.ARW` pixels are not changed by these nondestructive adjustments.
- **Retained intermediate files:** Photoshop `.psd`, optional pre-/post-DustMagic TIFF files, and the final JPEG.
- **Changed in Tedography:** the existing photo's *display image* is replaced with the finished JPEG through **Replace changed displays**. The original ARW is not replaced and no duplicate photo should be created.
- **Reversibility:** SlideScan has `display-unregister` to remove a registered replacement in its own database, but that alone does **not** establish that a display already replaced in Tedography is restored automatically. Handle a Tedography reversal as a separate checked operation.

## 2. Folder layout and naming

For the example slide:

```text
/Volumes/ShMedia/Tedography/Slides/
├── Scans/T001/DSC02587.ARW                 # archival source: don't modify
├── Library/T001/DSC02587.ARW               # Tedography-managed original: don't modify
├── Processed/T001/DSC02587.jpg             # SlideScan reference render
└── Hand Edits/T001/
    ├── work/
    │   ├── DSC02587.ARW                     # working RAW copy
    │   ├── DSC02587.xmp                     # crop/orientation + ACR adjustments
    │   └── _archive/                        # any preserved earlier XMP
    ├── DSC02587-Modern-Enhancement.psd     # layered Photoshop source
    ├── DSC02587-Modern-Enhancement-PreDustMagic.tif
    ├── cleaned/
    │   └── DSC02587-Modern-Enhancement-PreDustMagic.tif
    └── DSC02587-Modern-Enhancement-Cleaned.jpg  # finished display
```

The two TIFFs have the same basename but different **folders**; do not confuse their roles. In this example, the TIFF directly under `T001/` was the *input* to DustMagic, and `T001/cleaned/` was the *output*. Claude inferred these roles from the file locations and modification times (the `T001/` file at 5:17, the `cleaned/` file at 5:21). The roles were **not independently verified by a user-performed visual comparison**.

For a different slide, use its actual SlideScan **batch/stem identifier** (such as `T001/DSC02587`), batch folder, and names; do not assume every slide is under `T001` or that each finished edit needs all intermediate files.

## 3. Prepare a ready-to-edit RAW/XMP pair

1. Identify the slide in SlideScan by its **batch/stem name** (example: `T001/DSC02587`). This is not its internal capture ID, which has a separate `cap_…` identifier; the CLI accepts either. Prefer a slide whose SlideScan render is current.
2. In Terminal run the **verified** SlideScan command:

   ```bash
   cd ~/src/slidescan
   pnpm inventory raw-edit T001/DSC02587
   ```

3. The command prepares/reuses the working ARW and writes a matching XMP under `Slides/Hand Edits/<batch>/work/`. It uses SlideScan's orientation, mirroring, straightening, and crop in Adobe-compatible form. The raw-edit implementation checks the source, working destination, and sidecar status; consult its output and heed any warnings.
4. **Existing XMP warning:** `raw-edit` protects manually edited or unrecognized sidecars. It will **not** overwrite them just because the command is rerun. For our first test, Claude moved a preexisting `DSC02587.xmp` unchanged into `work/_archive/`, then ran `raw-edit`. On later slides, preserve any genuine edits rather than replacing an existing sidecar. Don't treat moving an XMP as a routine step when you want to retain its edits.
5. In Finder, right-click the **working** `.ARW` in `Hand Edits/<batch>/work/` → **Open With → Adobe Photoshop (Beta)** (or another Adobe RAW-capable workflow). It should first open in Adobe Camera Raw.
6. Confirm the image is upright, straightened, correctly mirrored, and framed like SlideScan's JPEG. The example displayed **4750 × 3203**; this is *not* a universal target size.

**Known exception and validation scope:** Claude’s geometry analysis found that **3,863 of 3,894 slides have crops inside the original camera frame**, with predicted framing differences under 2 pixels; that is **not** a claim that all 3,863 were individually opened in Camera Raw or verified to match exactly. Four representative slides (orientations 3, 4, 7 and 8) were validated in Camera Raw. The other 31 have portions outside the captured frame; Camera Raw crops those tighter than SlideScan's rendered JPEG (usually by a little, by up to about 14% in the worst case), and `raw-edit` warns and reports expected dimensions.

## 4. Enhance in Adobe Camera Raw (ACR)

1. Adjust the RAW nondestructively in Camera Raw. **These exact values were trial settings for DSC02587, not a global preset for historical slides:**

   | Control | DSC02587 final value |
   |---|---:|
   | Exposure | 0.00 |
   | Contrast | 0 |
   | Highlights | −60 |
   | Shadows | +50 |
   | Whites | +15 |
   | Blacks | 0 |
   | Temperature | 4700 |
   | Tint | 0 |

2. Assess clipping warnings and important details, particularly faces and textured regions. For this slide we deliberately left the shadowed rock dark rather than adding a local mask.
3. We tested **Distraction Removal → Dust → Apply** at 100% and found little visible improvement. We **left Apply unchecked**. On another slide this tool may work better; test it before deciding.
4. Click **Done** to write nondestructive settings to the adjacent working `.xmp`. Reopen the working ARW and verify the crop and settings persisted. This verification succeeded for DSC02587.
5. Reopen as needed and click **Open** to send the developed image into Photoshop. The example opened at **4750 × 3203, RGB/16-bit**.

**Sidecar importance:** Camera Raw writes subsequent development settings into the `.xmp` and SlideScan's `raw-edit` knows to preserve modified sidecars. Keep the `.ARW` and `.xmp` together and make backups.

## 5. Create and retain the Photoshop working file

1. In Photoshop, save the developed photograph via **File → Save As…** as a `.psd` under `Hand Edits/<batch>/`, *outside* the `work/` folder. Our name was `DSC02587-Modern-Enhancement.psd`.
2. Keep the original enhanced pixels in a **Background** layer and use separate layers for later work. Before DustMagic's first attempted Photoshop-plugin run, we duplicated the Background (`Command+J`) and named the duplicate `DustMagic Test`.
3. Save the PSD after actual cleanup or edits. Our final layered PSD had the Background below a placed, cleaned TIFF Smart Object. It was saved again using **Command+S**.
4. Avoid accidentally overwriting this layered, wide-gamut PSD with a flattened or sRGB-converted export variant.

## 6. Optional dust cleanup with DustMagic (standalone route verified)

**Why standalone:** The Photoshop **File → Automate → DustMagic Batch** integration froze twice in our environment. Activity Monitor showed Photoshop **Not Responding** while DustMagic processes were idle. Do not make the Photoshop integration a required part of this recipe unless that defect is resolved.

### 6A. Export an intermediate TIFF from Photoshop

1. Open the saved PSD. Choose **File → Save a Copy…**, Format **TIFF**, in `Hand Edits/<batch>/`.
2. For DSC02587, the intermediate was `DSC02587-Modern-Enhancement-PreDustMagic.tif`.
3. In **TIFF Options** we chose **ZIP** image compression, **Interleaved (RGBRGB)** pixel order, **Macintosh** byte order, and **Discard Layers and Save a Copy** for a flattened TIFF suitable for external processing. We retained the 16-bit image and embedded color profile. These settings produced an intermediate that DustMagic successfully imported.
4. Preserve the PSD and working ARW/XMP separately.

### 6B. Clean in the standalone DustMagic application

1. Launch **DustMagic.app** directly from Applications. We used **DustMagic 1.5.1**.
2. Click **Import Images** and select the TIFF, not the original ARW or managed Tedography file.
3. Confirm it opens at the expected dimensions; our file was **4750 × 3203**.
4. Trial settings that worked for DSC02587:
   - **Dust Type:** Dark (slides)
   - **Sensitivity:** 0.15 (conservative default)
   - **Detection Res:** 2375 px / Half (Recommended)
   - **Content-aware fill for larger defects:** enabled
   - **Only when exporting (faster previews):** unchecked
5. View suspected dust at **100%** and inspect the orange detection marks, especially in the sky and near actual scenery. We saw **110 detections**. Not every detected region is necessarily an artifact; inspect the subject.
6. Click **Process Batch (1)**. DustMagic reported **1 processed, 110 dust spots removed**, and exported a cleaned TIFF under a `cleaned/` subfolder.
7. Compare input and output TIFFs at **View → Actual Size** (`Command+0`) in Preview, or compare in Photoshop at 100%. For DSC02587, sky specks were substantially reduced and the cliff edge remained visually intact. Do not infer quality from compressed file size alone.
8. We did **not** increase sensitivity or do another automatic cleanup pass. More aggressive cleaning risks altering legitimate fine details.

### 6C. Bring the cleaned result into the PSD

1. In Photoshop open the original layered PSD → **File → Place Embedded…** → select `cleaned/<TIFF name>`.
2. Accept placement without scaling (**Return**). Check alignment visually; our imported TIFF became a Smart Object above Background.
3. Toggle the top layer's **eye** on and off at **100%** to compare cleaned and uncleaned pixels. Inspect both smooth areas and textured objects.
4. Save the PSD (**Command+S**) with the clean layer visible.

## 7. Export the finished, full-resolution sRGB JPEG

1. From the final PSD, use **File → Save a Copy…** and give the final image a descriptive name under `Hand Edits/<batch>/`. For DSC02587:

   ```text
   /Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/DSC02587-Modern-Enhancement-Cleaned.jpg
   ```

2. Our PSD was **Display P3**. In the **Save a Copy** dialog, it initially offered **Embed Color Profile: Display P3**. Do **not** simply remove or relabel the profile. We canceled that dialog and used **Edit → Convert to Profile…**, selecting:
   - Destination **sRGB IEC61966-2.1**
   - **Adobe (ACE)** engine
   - **Relative Colorimetric** intent
   - **Use Black Point Compensation:** checked
   - **Flatten Image to Preserve Appearance:** checked for this final JPEG conversion
3. Then **File → Save a Copy…**, Format **JPEG**, **Embed Color Profile: sRGB IEC61966-2.1** checked, **Quality 12 (Maximum)**.
4. Verify the JPEG visually and check its full dimensions and color profile before registration. The actual example passed as **4750 × 3203, embedded sRGB, 8-bit, EXIF orientation 1, JPEG 4:4:4**.
5. **Do not save the converted/flattened document over the layered Display P3 PSD.** Close or discard unsaved changes to the converted document as appropriate after export.

## 8. Validate and register the finished display in SlideScan

**Important:** The following CLI steps change SlideScan state. The exact commands were checked by Claude against the implementation and rehearsed on a disposable database before being run against the real project. Substitute the real **batch/stem name** (or internal `cap_…` capture ID) and paths when repeating.

### 8A. Check the JPEG before registration

For this specific example, Claude used a temporary read-only scratch script to inspect decoding, dimensions, ICC profile, EXIF orientation, similarity, and SHA-256. That scratch script path was transient and is **not** a general-purpose command to copy into future recipes.

The production `display-register` command itself enforces its own size/similarity checks, but **does not independently validate the color profile**. Check that separately when preparing a new JPEG. DSC02587 passed with **similarity 0.99** against SlideScan's render; the stated minimum was **0.85**.

### 8B. Register the edited JPEG

Exact command used in substance for DSC02587, including all five retained working-file references:

```bash
cd ~/src/slidescan
pnpm inventory display-register T001/DSC02587 \
  "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/DSC02587-Modern-Enhancement-Cleaned.jpg" \
  --work "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/DSC02587-Modern-Enhancement.psd" \
  --work "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/work/DSC02587.ARW" \
  --work "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/work/DSC02587.xmp" \
  --work "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/DSC02587-Modern-Enhancement-PreDustMagic.tif" \
  --work "/Volumes/ShMedia/Tedography/Slides/Hand Edits/T001/cleaned/DSC02587-Modern-Enhancement-PreDustMagic.tif" \
  --note "Workflow A: Camera Raw (raw-edit sidecar, SlideScan framing) -> Photoshop Modern Enhancement -> DustMagic cleanup. TIFFs: Hand Edits/T001/ is the pre-DustMagic export; Hand Edits/T001/cleaned/ is DustMagic's cleaned output."
```

What registration does:
- Records the finished JPEG's path, size and SHA-256 plus the working-file references and note in SlideScan's database/log.
- Does **not** change pixels or import anything into Tedography.
- Does **not** require `--allow-mismatch` for a matching-size, closely matching edit such as ours. If registration fails, investigate rather than automatically overriding. Claude described `--allow-mismatch` as for intentional compositional differences and noted that using it is permanently recorded.

Example result:

```text
T001/DSC02587: compared with its render (4750×3203): similarity 0.99
T001/DSC02587: registered T001/DSC02587-Modern-Enhancement-Cleaned.jpg
(4750×3203, SHA-256 36d1e9da104a…) as its display.
```

**Never alter the registered JPEG in place.** Re-saving it changes its hash and can make later staging fail. For a revised version, create a **new filename** and confirm the current command's `--replace` procedure with Claude/SlideScan help. `display-unregister T001/DSC02587` removes the registered replacement in SlideScan; it does not, by itself, undo a display replacement already done in Tedography.

## 9. Stage a manifest for **only that slide**

The slide must be a valid member of the selected group. DSC02587 was marked **Keep**, was already present in production Tedography, and had its original ARW staged in `Slides/Library/T001`.

Optional dry run (as described by Claude):

```bash
cd ~/src/slidescan
pnpm inventory stage-import \
  --root-id slides \
  --dest /Volumes/ShMedia/Tedography/Slides/Library \
  --group keep \
  --only T001/DSC02587 \
  --dry-run
```

Real narrow staging:

```bash
cd ~/src/slidescan
pnpm inventory stage-import \
  --root-id slides \
  --dest /Volumes/ShMedia/Tedography/Slides/Library \
  --group keep \
  --only T001/DSC02587
```

The successful staging report said:

```text
Group keep into root "slides" (.../Slides/Library): 1 slide(s).
copied 0, reused 1, adopted 0, restored 0; missing 0, errors 0.
Manifest entries: 1 (render 0, cleaned 0, hand edit 1).
```

**Critical checks:**
- Exactly **one** entry, for the intended batch/stem slide.
- The manifest's display path refers to the registered **finished JPEG**, with the expected hash.
- The managed ARW is **reused** (`copied 0, reused 1`), and no source or edited files are overwritten.
- `errors 0`. If not, stop and investigate.

The actual manifest for our completed import was:

```text
/Users/tedshaffer/src/slidescanReports/import/slides/keep-2026-12-11T05-49-09.json
```

That path is a **historical example**. Every new staging run will have its own path in the command's **Manifest:** output and/or the SlideScan cull screen's **Manifests** list. Do not reuse the DSC02587 manifest for another slide.

## 10. Replace the display in Tedography (user-operated UI)

Because DSC02587 was **already imported** in Tedography, this was a display replacement, **not a first import**. Claude had confirmed its existing album **Southwest - Spring 1999** and its current display was the SlideScan render.

1. Open Tedography → **Import** → **Import from SlideScan Manifest…**.
2. Paste the **new narrow manifest's absolute path**.
3. Click **Check**. Confirm **exactly one row**, for your capture, displays **Display changed**. Stop if additional slides are listed or the state is unexpected.
4. Select **Replace changed displays**.
5. Click **Check** again. Confirm that the same single row reads **Display will be replaced**.
6. Click **Import**. If prompted for an album, select the existing slide's album (for DSC02587, **Southwest - Spring 1999**).
7. Confirm completion. Open the photo in Tedography and **visually verify the new display** is the expected finished edit; check that its existing photo identity, ARW and metadata are retained. The user completed the import. **Claude subsequently verified the result read-only** against Tedography’s records and files: same photo ID, album, and review state; display hash equal to the registered JPEG; and the new managed display byte-for-byte identical to the finished JPEG. A visual check in the Tedography UI remains a good user habit, but it is not an unverified import outcome.

Claude **confirmed on disk** that the previous display was moved to `Slides/Library/Trash/T001/.tedography-display/`. This is verified for DSC02587, not merely inferred from code. Do not manually move/delete those files. Do not delete the old display or master ARW to reclaim space during this workflow.

**Never use a whole-group manifest with “Replace changed displays” merely to update one photo.** Doing so could affect unrelated display changes (for example, slides rotated inside Tedography). Always stage with `--only` for a single-photo edit.

## 11. Completion checklist

- [ ] Chosen slide and source batch/stem identifier verified; current render available.
- [ ] `raw-edit` produced or safely reused working `.ARW` plus adjacent `.xmp`.
- [ ] ACR opened with correct orientation, mirror, straightening and crop.
- [ ] Desired ACR adjustments saved in XMP and confirmed after reopening.
- [ ] Layered `.psd` saved in `Hand Edits/<batch>/`, outside `work/`.
- [ ] Optional DustMagic standalone pass checked at 100%; cleaned TIFF kept separately.
- [ ] Final JPEG exported at full size with embedded **sRGB** and inspected.
- [ ] JPEG registration passed dimension/similarity/hash checks; `--work` paths and note recorded.
- [ ] `stage-import --only` produced **one** manifest entry with correct finished JPEG; zero errors.
- [ ] Tedography **Check** → **Replace changed displays** → **Check** → **Import** completed for the single existing photo.
- [ ] Updated Tedography display visually confirmed; original RAW and working source files still intact.
- [ ] Save the manifest path, registration/staging report, and any meaningful exceptions for the editing record.

## 12. Troubleshooting and cautions

| Situation | Action |
|---|---|
| Working `.xmp` already contains manual edits | Do not overwrite. `raw-edit` should preserve it. Investigate before archiving or generating another. |
| ACR crop is tighter or differs from SlideScan | Check `raw-edit` warnings; some source captures have missing/cut-off edges. Do not assume every output will match the JPEG exactly. |
| ACR setting doesn't persist | Click **Done** to save, then reopen the *working* `.ARW` and inspect its adjacent `.xmp`. |
| Dust Removal in ACR has little effect | Disable it; consider an external cleanup tool. This was our DSC02587 result, not a universal judgment. |
| Photoshop DustMagic Batch locks up | Use standalone DustMagic on a copied TIFF; avoid repeated plugin attempts. Keep Photoshop work saved first. |
| DustMagic detects genuine rock/hair/people detail | Inspect at 100% and lower sensitivity or manually reject corrections. Detection count alone is not a quality measure. |
| JPEG profile is Display P3 | **Convert to sRGB**, then embed sRGB on the JPEG copy; don't merely reassign the profile or overwrite the layered PSD. |
| Registration fails size/similarity | Inspect reasons. Do not reflexively add `--allow-mismatch`. |
| Finished JPEG edited after registration | Create a new version with a new filename and re-register according to SlideScan's verified `--replace` rules. |
| Staging includes more than one image | Stop. Use a narrow `--only <batch/stem>` manifest. |
| Slide is *not* already imported | Don't follow the replacement-only UI path blindly. Follow the initial SlideScan manifest import procedure instead. |

## 13. Exact worked-example outcome

- Photo: `T001/DSC02587`; Tedography album **Southwest - Spring 1999**.
- Modern Enhancement ACR settings saved in `work/DSC02587.xmp`; RAW and XMP reopened successfully.
- DustMagic standalone **1.5.1**, **Dark (slides)**, **Sensitivity 0.15**, **Half/2375px detection**, **110 spots removed**.
- Final JPEG: `DSC02587-Modern-Enhancement-Cleaned.jpg`, **4750 × 3203**, **sRGB**, EXIF orientation **1**.
- SlideScan similarity **0.99**; registration SHA-256 begins **`36d1e9da104a`**.
- Staging: **copied 0, reused 1, errors 0**, one entry, **hand edit 1**.
- User reported: **Tedography import completed**.
- **Post-import verification completed by Claude (read-only):** same Tedography photo ID, album and state; registered JPEG hash matched the new display; managed display `.tedography-display/DSC02587__36d1e9da104a.jpg` was byte-for-byte the finished JPEG; previous display confirmed under `Slides/Library/Trash/T001/.tedography-display/`. A separate visual review in the Tedography UI remains recommended for future restorations.

---

## Related runbook

For the more operational copy-and-run commands, including **`import-status`** and rehearsing against a **database copy**, see Claude’s companion [RAW_RESTORATION_RUNBOOK.md](RAW_RESTORATION_RUNBOOK.md). This guide concentrates on the Camera Raw, Photoshop, DustMagic, and user-facing replacement process; use both documents together.

**Principle for the collection:** Keep archival/raw data and nondestructive edits; make finished displays replaceable, traceable and verifiable. Let each actual photo dictate its enhancement and cleanup settings rather than applying DSC02587's adjustments to every slide.
