# Phase 3 design: orientation, mirroring, cropping and processing

Status: **approved 2026-12-05** with the decisions below. Stages A, B and C done and approved (Stage C on 2026-12-05, after T001 was processed end to end). Stage D done 2026-12-05 (every kept slide approved). **Stage E done 2026-12-05: ready for the Tedography import** (not started; Phase 4).

## Goal

Make one consistently oriented, properly cropped, visually acceptable JPEG for
each of the **3,892 kept captures**, with as little manual work as possible.
The ARW and camera JPEG originals stay untouched. Nothing is imported into
Tedography in Phase 3; the output is shaped so the later manifest writer can
use it directly.

## What the data looks like (measured 2026-12-05)

Measured on the kept captures, from Stage A's stored features and from new
tests on sample slides (comparison page:
`~/src/slidescanReports/phase3-evaluation/raw-vs-jpeg.html`).

| Fact | Number | Consequence |
|---|---|---|
| Skew | Nearly every capture is turned **−4° to −7°** (T batches average −4.7°, TBatches −5.8°). The whole rig was tilted, not individual slides. | Straightening is needed for every slide. It comes free from Stage A's slide corners. |
| Orientation | Apple's scene classifier was clearly more confident at one rotation for 26 of 60 sampled slides. **20 of those 26 were 180°.** Both slides I checked by eye were upside down. | Most slides were probably scanned upside down (projector-tray loading). The batch default is likely 180°, and calibration will confirm it. |
| Mirroring | One sample's "PARKING" sign only reads when flipped top-to-bottom. Phase 2 also saw mirrored text (TBatch-1 DSC03539). | Mirroring is real but the exception. It can only be detected automatically when there is text. |
| Faces / text | Faces in 2 of 60 sampled slides, readable text in about 3 of 60. | Too rare to drive orientation on their own, but strong evidence when present. |
| Slide area | 3,537 ok; 355 low confidence. Of these, 168 reach the frame edge and the rest have a weak boundary on one side, where a dark picture edge merges into the black surround. | Crop safeguards are described in §3. |
| Cut off | Of the 168 that reach the frame edge, the picture lost outside the camera frame is under 0.5% for 87, 0.5–2% for 41, 2–5% for 18 and 5–8% for 22. Most are at the bottom. | Under 2% is negligible. About 40 slides could be worth rescanning physically. |
| Exposure | 732 kept captures have more than 1% of their slide area clipped in the JPEG, and 256 more than 5%. | See §4: in the worst cases, the RAW is clipped too. |
| Size | The slide covers about 4,860 × 3,320 px (16 MP) of the 6000 × 4000 frame. | Output is about 16 MP. |

**Note on source safety.** While testing, `dcraw_emu -Z /dev/null` treated its
argument as a filename *suffix* and tried to write beside the original in the
source folder. The write failed and nothing was created: I checked every folder
time and looked for new entries. But the source files are writable at the OS
level, so every external tool must be wrapped (§1).

## 1. Architecture

Same shape as Phase 2: a SQLite database, a cache outside the source, and the
local review server. New code goes in `src/process/`, with a `process` view
added to the review page.

**Tables** (migration 7; keyed by `capture_id`; Phase 1 and 2 tables unchanged):

- `process_suggestions`: what the detectors propose, recomputed freely and
  never read as decisions. Columns:
  - orientation suggestion with confidence and evidence (classifier scores per
    rotation, faces, text)
  - suggested crop with confidence, and missing area per side
  - computed auto-correction parameters
  - flags
  - `suggest_version`
- `process_settings`: what the user approved or changed. Columns:
  - `orientation`: one of 8 (0, 90, 180 and 270°, each with or without a
    mirror)
  - `crop`: a quad in source pixels, or null for the suggestion
  - `corrections`: 'auto', 'off', or overrides
  - `restoration` flag and note
  - `status`: unreviewed / approved / exception
  - `updated_at`

  Changes go through the existing action log (`decision_actions`, with new
  `settings_events`), so **Z/⇧Z undo works across decisions and settings**, and
  reruns of the detectors never touch it (as in Phase 2's decision 7).
- `processed_outputs`: one row per rendered JPEG. Columns:
  - capture, `settings_hash`, source (`camera-jpeg` / `raw`) and source SHA
  - output path, output SHA-256, size
  - `processor_version`

**Repeatable and resumable.** Every output is a function of: source SHA +
effective settings + processor version, hashed into `settings_hash`. A run
renders only captures whose current hash has no output. An interrupted run
resumes. Changing one slide re-renders one slide. The same inputs give the
same bytes.

**Source safety.**
- Only the existing read-only reader opens originals.
- External tools (`sips`, the Vision helper, any RAW developer) run through one
  wrapper. The wrapper:
  - copies the input into a scratch folder under the cache first;
  - gives the tool only scratch-folder paths;
  - refuses any output path inside the source root;
  - checks folder times under the source root before and after each run, and
    stops if any changed.
- Phase 3 ends with `final-report`'s full re-hash, as Phase 2 did.
- Optional, your call: making the source folder read-only in Finder would add
  an OS-level guard. That changes folder permissions, so I won't do it without
  asking.

## 2. Orientation and mirroring

Orientation is one of the 8 symmetries of a rectangle: a rotation of 0, 90, 180
or 270°, optionally mirrored. It is **separate from skew**:
- **Skew** is the small continuous angle measured from the slide's edges
  (−4° to −7° here). It is always corrected, as part of the crop.
- **Orientation** is the quarter turns and mirror applied afterwards.

**Automatic suggestion**, from strongest to weakest evidence:

1. **Text** (macOS Vision OCR at all 8 orientations). If real words read
   clearly in exactly one orientation, that orientation wins, mirroring
   included. This is the only reliable automatic mirror signal.
2. **Faces** (Vision face landmarks). The eyes-to-mouth direction gives "up".
   Faces are found at every rotation, so the landmarks, not the count, decide.
3. **Scene classifier confidence** across the 4 rotations (Vision's built-in
   classifier, trained on upright photos). It is used only when the best
   rotation leads the next by a clear margin.
4. **Batch default**: the most common orientation in that batch, from
   calibration. Probably 180°.

Vision is part of macOS: a small Swift helper, compiled once, with no new
dependency. About 0.4 s per slide for all checks.

**Calibration first, as in Phase 2 Stage B.** You label the orientation of
about 200 random slides on a fast grid (keys below). That measures:
- the batch defaults;
- how accurate each signal is;
- the margin at which the classifier can be trusted.

A suggestion is then **confident** only above those thresholds; everything
else is **unreviewed** and shows in the review queue. A mirror is never applied
automatically without text evidence.

**Manual correction** in the grid or Loupe: R turns 90° clockwise, ⇧R turns 90°
counterclockwise, 2 turns 180°, M mirrors left-right. Each key acts at once,
can be undone, and moves on if you choose. Applying an orientation to a group
of selected tiles is one action.

## 3. Cropping and straightening

**Geometry.** Stage A's four slide corners define the picture window. The
renderer maps that quadrilateral straight onto an upright rectangle in one
resampling step, so skew correction costs no picture: it is not "rotate, then
crop in". The orientation is applied to the result without loss.

**Conservative inset.** The edge of the mount window is soft and darkened. For
each side, the renderer looks at the brightness profile across the edge and
moves in only until it levels off. The inset is capped at 1.5% per side
automatically, and is never larger. When unsure, it **keeps a thin dark
margin rather than cutting the picture**. That rule applies everywhere.

**By confidence:**

| Case | Kept | Handling |
|---|---|---|
| Slide area ok | 3,537 | Automatic crop. It can be approved in groups. |
| Weak boundary on one side (a dark picture edge) | ~187 | The weak side is placed from the three strong sides and the mount's standard 3:2-ish window shape. Then the crop is widened by a safety margin on that side, so it includes black border rather than risk cutting content. **Always reviewed.** |
| Reaches the frame edge | 168 | The crop is the part of the slide that was captured: the window clipped to the camera frame. The missing share per side is recorded. Under 0.5% (87 slides): treated as ok. Above that: reviewed. |

**Images physically cut off during scanning.** Picture that never reached the
sensor can't be recovered. The output is the captured part. It is never padded
or filled in, never silently stretched back to 3:2, and listed in a
**rescan candidates** report (capture, side, % missing). About 40 slides lose
2–8%. Whether to rescan them is your call.

**Manual crop.** In Loupe, the crop window is drawn over the uncropped,
straightened image:
- drag corners or edges with the mouse;
- or nudge with the keyboard (arrows move the selected edge; ⇧ moves it in
  bigger steps; Tab picks the edge; 0 resets to the suggestion).

A manual crop is stored as a quad in source pixels, so it survives any rerun
and is independent of output size.

## 4. Source: camera JPEG or RAW

I tested both on 8 slides chosen to be hard: the most clipped highlights, the
darkest, the flattest, plus typical ones. Each ARW was developed two ways:
- **`sips`**: Apple's RAW engine, which Tedography already uses for ARW.
- **LibRaw** (`dcraw_emu`).

Both are already installed, so no new dependency. The bundled sharp can't
read ARW.

| | Camera JPEG | RAW via sips | RAW via LibRaw |
|---|---|---|---|
| Color and contrast | Sony Standard | Practically identical to the JPEG | Flatter. A yellow cast in bright skies at default settings, so it would need tuning per slide. |
| Highlights | Clipped where the JPEG is clipped | Same default rendering, so the same clipping unless parameters are added | See below |
| Sharpness at 1:1 | Good, lightly sharpened | Same | Similar; dust is a little more visible |
| Time per slide | ~0.5 s total | +1 s to develop | +2 s to develop |
| Working storage | none | 144 MB temporary 16-bit TIFF per slide | same |
| Geometry | 6000 × 4000 | 6000 × 4000, matches the JPEG | 6024 × 4024, offset |

**How much the RAW really holds.** I counted the slide pixels the JPEG clips
and checked whether the sensor was also saturated there:

- **In the worst slides** (20–30% of the area clipped), 14–21% of the area is
  sensor-saturated too. That is film that was very bright, or a scanner
  exposure that was too high, and nothing can recover it. The RAW adds detail
  in only 5–17% of the area.
- **In typical bright slides**, nothing is sensor-saturated, and the RAW holds
  roughly 0.1–1.4 stops above the JPEG's clip point. That is enough for faint
  sky and cloud texture. But it only shows if highlights are deliberately
  compressed, which `sips`' default rendering doesn't do either.

**Recommendation: render from the camera JPEG by default.** It matches Apple's
RAW rendering, is 3–5× faster, needs no new tooling, and lines up exactly with
Stage A's geometry.

**RAW development as a per-slide option**, for slides where highlight detail
matters:
- a small Swift helper using macOS Core Image's RAW filter, which is built in
  and has exposure and highlight controls;
- used for slides you flag, plus a suggested list. The list: slides with clipped
  highlights where the RAW is *not* saturated.

I'd build this only if the review shows it's wanted, as an optional stage (D
below). Slides needing real restoration go to Lightroom or Photoshop from the
ARW either way, and Tedography keeps the ARW.

## 5. Automatic corrections

Conservative and per slide, from the slide's own histogram (inside the crop):

- **Levels**: set the black and white points from the 0.1st and 99.9th
  percentiles, but only move them up to a capped amount, and never clip more
  than the source already does.
- **Fading** (old Ektachrome turns magenta or cyan and loses contrast): a fade
  is detected when the per-channel ranges are unbalanced *and* saturation is
  low. Only then are channel levels balanced, with capped gains. Ordinary slides
  with a strong color (sunsets, tungsten light) are left alone, because their
  channels are unbalanced but saturated.
- **Exposure**: a gentle midtone (gamma) adjustment for slides much darker or
  brighter than typical (mean brightness under 60 or over 170; about 70 slides),
  capped at about ±0.5 EV.
- **No sharpening, noise reduction or dust removal by default.** The camera
  JPEG is already sharpened, and dust removal is restoration.

**Controls:**
- corrections can be set to Auto (the default), Off for one slide, or Off for
  everything;
- per-slide overrides: exposure ±, warmth ±, levels reset;
- a "compare" key flips between auto and off;
- every correction is recorded with its computed values, so you can see why a
  slide changed.

**Restoration candidates** are flagged rather than fixed:
- heavy fading beyond the capped correction;
- large sensor-saturated areas;
- very soft (5 kept) or very low contrast (2 kept) slides;
- anything you mark with the **F** key ("needs restoration").

They go in a report for Lightroom or Photoshop work later.

## 6. Review workflow

A new **Process** view in the same local review page (same server, same keys
for moving around and for undo). The approach mirrors culling: settle most
slides quickly in the grid, and spend time only on exceptions.

- **Grid** of rendered previews (oriented, cropped, corrected), in batches.
  - Tile badges: ⟳ orientation not confident, ✂ crop needs review, ⚠
    cut off, ⚑ restoration.
  - Filter by status: unreviewed / needs review / approved / exception.
- **Group approval**:
  - **⇧Enter** approves every confident tile in the batch shown, as one action;
  - **Enter** approves the selected tile.
  - Like ⇧K in Phase 2, it never touches tiles that need review.
- **Loupe compare**: the original camera JPEG (straightened, with the crop
  window drawn on it) on the left, the processed result on the right. Tab
  flickers between them in one panel. Zoom and pan stay in sync, and A shows
  1:1.
- **Keys**:
  - R / ⇧R / 2 / M: orientation;
  - C: crop editor;
  - O: corrections on/off;
  - E / ⇧E: exposure;
  - W / ⇧W: warmth;
  - F: flag for restoration;
  - Z / ⇧Z: undo and redo.
- **Previews** render at 1600 px for the grid and Loupe, and at full size on
  demand. They're cached by `settings_hash`, so going back and forth is
  instant.
- **Everything persists**: settings live in the database. Rerunning detection
  or rendering never overwrites a manual orientation, crop or override.

## 7. Output and Tedography compatibility

- **Location**: `processed/<batch>/<stem>.jpg` under an output folder you
  choose (about 18 GB; see the questions at the end). Never inside the source
  folder. Files are written to a temporary name, hashed and then renamed, so
  a half-written file never has the final name.
- **Format**:
  - JPEG quality 92, 4:4:4 chroma, about 4,800 × 3,300 px;
  - an sRGB ICC profile embedded;
  - Orientation tag 1 (the pixels are already upright).
- **Metadata**:
  - the camera's dates are **not** copied (its clock was about 259 days wrong;
    Tedography takes dates from the manifest);
  - XMP records the capture ID, the ARW SHA-256 and the processor version, so
    a file can always be traced back.
- **Association**: `processed_outputs` holds the capture ID, ARW path and
  SHA-256, and processed JPEG path and SHA-256. That is exactly what
  Tedography's manifest entries need (`originalRelativePath`,
  `originalSha256`, `displayPath`, `displaySha256`, `externalId`).
- **The manifest writer** re-hashes both files at the moment it writes the
  manifest. It belongs at the end of Phase 3 as a dry run, or in Phase 4.
- **No import into Tedography** in Phase 3.
- **Worth knowing for the import:** Tedography's supplied-display import copies
  each JPEG into `<ARW folder>/.tedography-display/`, that is, *into* the scan
  folders. That's by design: supplied displays are archival and are backed up
  with the originals. The final SlideScan verification should run before the
  import, and the verifier should then accept that folder.

## 8. Quality control

- **Statuses** are explicit for every slide:
  - auto (confident, not yet looked at);
  - needs review;
  - approved;
  - exception (failed, cut off, restoration).

  "Ready" means no slides waiting for review and no unresolved exceptions.
- **Never silent**:
  - a crop never goes inside the detected window by more than the capped inset
    without a manual change;
  - an unconfident orientation is never counted as approved;
  - mirroring is never applied without evidence or a person.
- **Reports** (`<reports>/process/`):
  - processing failures;
  - unresolved exceptions;
  - rescan candidates (cut off, % per side);
  - restoration candidates;
  - RAW candidates;
  - an HTML comparison sheet of about 100 slides, stratified by batch, status
    and correction type, showing original and processed;
  - counts by status and batch.
- **Tests** (fixtures, like Phase 2):
  - geometry: quad to rectangle; orientation composition over all 8 cases;
    the inset never exceeds the cap; a cut-off quad is clipped to the frame,
    never padded;
  - settings survive a rerun of detection;
  - same settings produce identical bytes;
  - interrupted runs resume;
  - the external-tool wrapper refuses outputs inside the source, and a tool
    that writes beside its input is caught by the folder-time check;
  - the source fixture is byte- and time-identical after the whole pipeline;
  - undo and redo of settings;
  - group approval skips needs-review tiles.
- **Integrity**: `final-report` gains a Phase 3 section, and a full re-hash of
  the sources ends the phase.

## 9. Implementation stages

| Stage | Delivers | Check before moving on |
|---|---|---|
| A | Settings model and migrations; suggestion runner (Vision helper: classifier, faces, OCR; crop suggestion; correction parameters); orientation calibration grid | You label about 200 slides; batch defaults and confidence thresholds chosen and recorded |
| B | Renderer from the camera JPEG: warp, orientation, inset, corrections, encode; incremental; comparison sheet of about 100 slides | You approve the look, the inset and the correction strength |
| C | Process view: grid with badges and filters, group approval, Loupe compare, orientation keys, crop editor, overrides | You process one batch end to end |
| D | Exceptions: weak-boundary and cut-off review queues, rescan and restoration reports; **optional** RAW developer for selected slides | Exceptions resolved or deliberately listed |
| E | Full render of the 3,892 slides, QC reports, manifest dry run, Phase 3 final report with source re-hash | Ready for the Tedography import |

## 10. Estimated performance

| Step | Per slide | All 3,892 |
|---|---|---|
| Suggestions (Vision checks at 1024 px, crop, statistics) | ~0.4–0.6 s | ~15–25 min, two at a time |
| Preview render (1600 px) | ~0.1 s | ~5 min |
| Full render from the camera JPEG (measured: 0.4–0.55 s) | ~0.5 s | ~12 min, three at a time |
| Optional RAW development (sips or Core Image) | +1–2 s | only for selected slides |
| Output size | ~4.5 MB (3.4–5.8 measured) | ~18 GB |
| Your review | | Orientation calibration about 15 min; the grid pass about 1–1.5 h, mostly confirming; flagged crops (~350) about 1 h |

## Approved decisions (2026-12-05)

1. **Output folder**: `/Volumes/ShMedia/Tedography/Slide Processed` by default,
   configurable (`processedDir`), never inside `Slide Scans`.
2. **Source**: camera JPEGs. The RAW developer is deferred until representative
   processed images have been reviewed. ARWs stay unchanged; they are the
   archival masters Tedography will import.
3. **Cut-off slides**: no assumption that they need rescanning. A report of
   *estimated* missing areas, and easy review. Missing content is never
   generated, stretched or filled.
4. **Source permissions** stay as they are. Software safeguards, scratch copies
   for external tools and the final full re-hash; strengthened if testing finds
   a weakness.

Refinements:

1. Orientation defaults are set **per batch** from the calibration (~200
   slides). The whole collection is not assumed to need 180°.
2. Mirroring is never applied automatically without strong evidence; manual
   mirroring stays one key.
3. Crops keep three classes apart: confident boundary, uncertain boundary,
   physically cut off. A narrow dark margin is preferred to removing picture.
4. Suggestions stay separate from approval. Group approval skips every
   unresolved exception and is undone as one action.
5. **Mandatory checkpoint** before full processing: a comparison sheet of
   original and processed images showing the adjustments actually applied.
6. Processed JPEGs keep capture IDs, file hashes and processing settings; the
   camera's March 2026 dates are never written as historical dates.
7. Originals untouched; all derived output outside the source folder until
   Tedography's managed import.
8. Incremental, resumable, independently verifiable; manual settings survive
   reruns and algorithm updates.
9. The approved manifest contract and one asset per slide stay. No import in
   Phase 3.

**Authorized now: Stage A only** (settings schema and migrations; orientation
and mirroring suggestions; the calibration interface; crop suggestions and
confidence; proposed correction parameters). Then a checkpoint report:
calibration results, confidence statistics, exceptions and recommended changes.

## Stage A checkpoint decisions (approved 2026-12-05)

- **Thresholds adopted** (`DEFAULT_THRESHOLDS`): classifier used at margin ≥ 0.05,
  confident at ≥ 0.2; text ≥ 5 letters; faces upright under 35° roll. On the 208
  labels: 153 right, 48.6% confident at 98.0%. Collection: 2,017 of 3,892 confident.
  Batch defaults still use the Stage A classifier margin (0.15), so they don't drift.
- **Text decides the mirror only**, never the rotation (its rotation was 0 of 5 right).
  Mirror evidence from text had no false positives once two missed mirrors in the
  labels were corrected (DSC04612, DSC04045).
- **The source guard watches only the batch folders a run reads**, so a new batch
  copied into the source (such as TAaron-1) no longer stops a run. Writes beside an
  input are still caught.

## Stage B notes

- `process-render` renders to `<processedDir>/<batch>/<stem>.jpg`; `process-sheet`
  renders the ~100-slide stratified sample through the same pipeline and writes
  `<reports>/process/sheet/stage-b-sheet.html`. Table `processed_outputs`
  (migration 8). `PROCESSOR_VERSION` 1.
- **Inset, revised:** rows that are plain black all along a side (98th-percentile
  brightness under 24) are trimmed first, up to 4%, then the soft-edge inset of up to
  1.5%. Only black is removed, so no picture is lost. Dark slides skip the black trim.
  The 1.5% cap was reached on about half the sides before; now on about 14%.
  `SUGGEST_VERSION` 3.
- **Sheet review 1 (2026-12-05), processor v2:** black was left on dark-classed and
  widened sides. The black trim now runs at render time on the warped image itself
  (measured on a fixed 1,000 px reduction, so previews and outputs agree), on every
  side of a suggested crop, up to 12%; the soft-edge inset (≤ 1.5%) follows it. A
  person's crop is never trimmed. DSC03740 set to corrections off (Ted preferred the
  original). DSC06772 and DSC06768 lost picture at the top during scanning: nothing to
  recover, rescan candidates. Note: when the detected window lies on the frame edge,
  the missing-area estimate reads 0 and understates the loss.
- Inset is not applied to a side widened for a weak edge, or on a cut-off slide to a
  side past the camera frame. Uncaptured picture renders black: never filled or
  stretched.
- Corrections 'off' drops the automatic part; a person's overrides (exposure, warmth)
  still apply.

## Stage C notes

The **Process** tab (key P) in the review screen (`pnpm inventory review`). Server: `src/review/processView.ts` and the `/api/process*` and `/image/processed/*` routes; client: `src/review/client/process.ts`.

- **Grid** of processed tiles for one batch, with filters (batch, status, badge) and counts. Tile border: amber = needs review, green ✓ = approved, red = exception. Badges: ⟳ orientation unsure, ✂ crop to review, ⚠ cut off during scanning, ⚑ restoration, M text reads mirrored.
- **Needs review** = orientation from a suggestion that isn't confident, or a suggested crop that isn't confident (including cut-off). A person's orientation or crop clears it.
- **Loupe** (Space): straightened original with the detected window (dashed) and the crop (green) beside the processed preview. Tab shows the processed image alone, V shows it with corrections off (display only), A shows it at 1:1 with drag to pan.
- **Approve**: Enter approves the selected (or picked) slides even if they need review. ⇧Enter approves every confident unreviewed slide in the batch after a confirmation; the server recomputes eligibility and never approves one that needs review. Approval freezes the orientation shown, so later suggestion changes can't turn an approved slide. U returns to unreviewed, X toggles exception.
- **Settings**: R / ⇧R / 2 / M orientation, O corrections on/off, E / ⇧E exposure ±0.25 EV, W / ⇧W warmth ±1, F restoration flag. All go through the decision log; Z / ⇧Z undo and redo. Several picked slides change together as one undo step.
- **Crop editor** (C): drag edges, corners or the whole rectangle on the oriented analysis image, or Tab between edges and nudge with the arrows (⇧ faster). Enter saves, 0 resets to the suggestion, Esc cancels. A person's crop is used exactly (no inset, no black trim). The server rejects a crop under 5% on a side.
- **Previews** are rendered on demand at 1600 px (the same renderer and settings hash as the outputs) and cached under `<cache>/process/previews/`; a preview URL carries the settings hash, so the browser never shows a stale one. Nothing is written to the processed folder from this view; final outputs come from `process-render`.
- Checked 2026-12-05 on a database copy: on T001 (80 slides, 25 needing review) ⇧Enter approved the 55 confident slides only; orientation, crop and undo worked; the source folders were unchanged.
- **Checkpoint approved 2026-12-05.** Ted processed T001 end to end: 80 of 80 approved, orientations frozen, no manual crops, correction changes or restoration flags needed. One fix came out of it: with a filter on (for example "needs review"), a slide you change now stays in view until you move off it, instead of vanishing when it stops matching.

## Stage D notes

- **Frame-edge windows.** Stage A stops a window at the camera frame, so a side lying on the frame edge measured 0 missing even when the slide continued past it. `frameEdgeLoss` (crop.ts) finds such sides (within 2 px) and estimates the loss from the slide's shape (the other axis and the batch's usual aspect, about 1.48) when that axis was found clearly; otherwise the loss is "unknown". On the collection: 18 slides, all unknown (14 are TBatch-10 DSC06762–06775, where the slide filled the frame top to bottom with weak left and right edges). Computed at review and report time from Stage A's corners; no suggestion rerun.
- **Queues** in the Process view's Badge menu, across all batches when Batch is "All batches": *weak edge queue* (187 widened crops) and *may be cut off queue* (195: 177 measured past the frame, 18 unknown). A possibly cut-off slide always needs review while its crop is the suggestion. The loupe caption says what is known and the three choices: Enter keeps what was captured, X marks it for rescan (status exception), C crops inside.
- **Report** `pnpm inventory process-exceptions` (read-only) writes `<reports>/process/exceptions/`: `exceptions.html`, `rescan-candidates.csv` (estimated missing per side, frame-edge sides, your call), `restoration-candidates.csv` (flagged with F, or suggested: heavy fading, very soft, very low contrast), `raw-candidates.csv` (≥ 10% clipped bright), `unresolved.csv`, `exceptions.json`. "Ready" = nothing waiting for review and nothing confident left unapproved; exceptions are allowed because they are listed.
- First run (2026-12-05): 3,892 kept, 80 approved, 1,959 need review, 1,853 confident not yet approved; rescan candidates 195 (missing 0.5–1%: 70, 1–2%: 46, 2–5%: 32, 5–10%: 16, over 10%: 13, unknown: 18); restoration 8; RAW 708.
- **RAW candidates are many** (708, 18%): the clipped share counts every pure-white pixel, including bright skies that hold no detail anyway. The ⚑ badge shows on these too. Worth narrowing (a higher threshold, or checking the ARW for unsaturated highlights) only if the RAW developer gets built.
- **T: trim to the captured picture** (added 2026-12-05 after Ted's review of T003/DSC02796). On a slide that ran past the camera frame, the uncaptured part renders black, and because the rig is tilted it shows as slanted wedges. T crops each selected or picked slide to the largest upright rectangle of captured picture inside its current crop (sampled 300 × 300 in the analysis image, 2 px inside the frame, pulled in one cell on trimmed sides), saved as a crop of yours (so no automatic trim follows), one undo step. Slides with nothing past the frame are left alone. Endpoint `POST /api/process/trim`.
- Held keys: in the Process view only movement keys (arrows, [ ]) auto-repeat. A held 2 or M used to flip twice and undo itself, and a held Enter would approve slide after slide.
- Image caching fix: `/image/processed/...` renders from the current settings, so after a quick change a request could carry an older hash and get the new picture, which the browser then kept for good under the old hash (seen on T003/DSC02803: "turned 180°" showing the as-scanned picture). The response is now cacheable only when `?h=` matches the current settings; the client's image URLs gained `&v=2` to leave earlier bad entries behind.
- **The RAW developer is not built** (optional per the approved decisions).


## Stage E notes

- **Ready check passed** (`process-exceptions`): 3,892 kept slides, 3,892 approved, 0 exceptions. 195 rescan candidates all kept as captured; 8 restoration candidates; 708 RAW candidates (no RAW developer).
- **Full render** (`process-render --concurrency 3`): 3,516 rendered plus 376 already current, no errors, 56 minutes (about 1.0 s per slide at three at a time, slower than the 0.5 s estimate). 16.3 GB in `/Volumes/ShMedia/Tedography/Slide Processed/<batch>/<stem>.jpg`.
  - The first run stopped after 298 slides when the source guard saw T001's file list change: opening DSC02587 in Preview created a hidden `._DSC02587.ARW` (Finder tags on exFAT). Image content was unchanged (hashes, sizes and times matched the inventory). The resumed run skipped finished slides.
- **`process-qc`**: re-reads, re-hashes and fully decodes every output, and checks it against the current settings: approved, current settings hash and processor version, recorded path/size/SHA-256, dimensions, EXIF orientation 1, ICC profile, long edge ≥ 1,000 px (Tedography's minimum), XMP capture ID and settings hash; also stray files in the processed folder and output records for slides no longer kept. Writes `<reports>/process/qc/` and a new 100-slide comparison sheet `<reports>/process/final-sheet/final-sheet.html` (same strata as stage B, a different sample). Result: 3,892 of 3,892 pass, no strays.
- **`process-final [--storage-root slides] [--exclude TAaron-1]`**: the output check, then the **manifest** `<processedDir>/tedography-manifest.json` (Tedography's supplied-display format v1, `cameraRole: 'scanner'`, `historicalDate: null`, `externalId` = capture ID; display paths relative to the manifest; every ARW and JPEG re-hashed at write time and compared with the inventory and the render record; failures left out and listed in `<reports>/process/manifest/left-out.csv`), then a full source re-hash and `<reports>/final/phase3-report.html`. Changes to non-scan files (the tray spreadsheet) are listed but don't count against the source. Result: 3,892 entries, none left out; 8,380 source files re-hashed, no slide file missing or changed.
- **Manifest dry run through Tedography's own code**: `importSuppliedDisplayManifest` with `dryRun: true` from Tedography's source, a storage root `slides` → `Slide Scans`, no database (no asset lookups) and every writing dependency set to throw. 3,892 WouldImport, 0 errors, 8.5 minutes. Result in `<reports>/process/manifest/tedography-dry-run.json`. Tedography itself was not changed.
- **For the import (Phase 4)**: Tedography has no storage root for the Slide Scans folder yet (only `tedographymedia` → `Media`); one with id `slides` is needed, or rewrite the manifest with `--storage-root`. The import copies each JPEG into `<batch>/.tedography-display/` inside the scan folders, by design; this report is the last verification before that.
