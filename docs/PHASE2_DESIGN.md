# SlideScan Phase 2 — Duplicate Detection and Visual Culling (design)

Status: **approved 2026-12-04 with the decisions below; Stages A and B approved, Stage C in progress.** Builds on the Phase 1 inventory
(`inventory.sqlite`, stable `cap_…` / `file_…` ids). Independent of Tedography.

## Goal

Review the 4,189 captures quickly, reliably and reversibly:

1. Find captures that are **repeated exposures of the same slide** (scanner
   jams) and confirm which one to keep.
2. Find the **same slide scanned again** in another batch.
3. Let the user mark every capture **Keep, Reject, Duplicate or Needs Review**
   from the keyboard, with undo and resume.

Phase 2 never modifies, moves or deletes an ARW or JPEG. Everything it creates
goes in the reports folder.

## What the data looks like (measured 2026-12-04)

| Fact | Consequence |
|---|---|
| 4,189 paired captures in 19 batch folders; sequence numbers 2587–6775 with no gaps across batches | "Neighbor" means the next sequence number, even across a folder boundary. |
| Every JPEG is 6000×4000, orientation 1 | One code path. The JPEG is the source for all review images; the ARW is never decoded in this phase. |
| 87% of consecutive captures are exactly 3 s apart (camera clock); 66 gaps exceed 30 s | Timing shows pauses (tray changes) but **not** jams: a jam repeat is also 3 s later. Detection has to be visual. |
| Each frame is the slide on a black surround, usually upside down, often turned 90°, slightly skewed | Features must be computed on the **slide area only**, not the whole frame. |
| Thumbnail of 512 px with libvips shrink-on-load: 113–133 ms per capture from the USB drive | The full cache builds in about 9–10 minutes and is incremental after that. |
| Probe on TBatch-1 (516 captures), 256-bit difference hash of the border-trimmed image: the closest neighbor pairs (distance 14, 25, 34) looked like the same slide photographed again, shifted and rotated a little. **Corrected in Stage B:** at 1:1 these three pairs (DSC03829/30, 03854/55, 03877/78) are different photographs of one scene (different shutter speed, pose, framing). | Look-alike neighbors are common because the photographer often took several frames in a row. Only film-level evidence (grain, dust) shows one physical slide. |
| Different photographs of the same scene (DSC02596/02597, Monument Valley) are at distance 45; the closest unrelated non-neighbors are at 41–48 | Hash distance alone cannot tell "same slide" from "similar photograph". A second, aligned comparison is required. |

## 1. Cache of thumbnails and features

Stored under `<reportsDir>/cache/`, keyed by the **JPEG's SHA-256** (from the
inventory), not by path. If a file changes, its hash changes and its features
are rebuilt. Each record also stores `feature_version`, so a change to the
algorithm rebuilds everything without touching decisions.

Per capture:

| Item | Size | Use |
|---|---|---|
| `thumb/<sha>.jpg`, 512 px long edge | ~60 KB | Grid |
| `preview/<sha>.jpg`, 2048 px long edge, made on first request | ~600 KB | Side-by-side comparison and zoom |
| Slide quad: four corners of the slide area in full-resolution pixel coordinates, plus its angle | — | Feature crop now; **starting crop and deskew in Phase 3** |
| Normalized crop: the slide area deskewed and resampled to 256×256 grayscale (kept as raw bytes in the database) | 64 KB | Aligned comparison |
| pHash (64 bit) of the normalized crop, for all **8 orientations** (4 rotations × mirror) | 8 × 8 bytes | Collection-wide search |
| Mean color, luminance histogram, sharpness (variance of the Laplacian), percent clipped | small | Blank-frame detection; suggest the better of two repeats |

Slide-area detection: threshold the 512 px image against the black surround,
take the largest bright component, and fit a minimum-area rectangle to its
convex hull. If it fails (blank frame, very dark slide), the record says so
and the capture is flagged instead of guessed.

Table: `capture_features(capture_id, jpeg_sha256, feature_version, quad_json,
angle, crop BLOB, phash8 BLOB, mean_rgb, sharpness, clipped_pct, blank_flag,
status, error, computed_at)`.

## 2. Repeated captures among neighbors (scanner jams)

For each capture, compare it with the next **4** captures in sequence order.
That tolerates a blank frame or two between repeats; consecutive repeats are
chained into one group (union-find).

Verification of a candidate pair:

1. Both normalized crops already have the slide's skew removed.
2. Remove the remaining offset with **phase correlation** and check a small
   rotation range (±2° in 0.5° steps).
3. Score with **normalized cross-correlation** on the overlap, plus an edge
   (gradient) correlation that responds to grain, dust and scratches. Those
   are identical in two exposures of one slide and different in two photos of
   the same scene.
4. Classify:
   - **Repeat (high confidence):** both scores above the high threshold.
   - **Possible repeat:** between the thresholds; goes to Needs Review.
   - **Different:** below.

Thresholds are **not** guessed. Stage B produces a calibration contact sheet
of the top few hundred neighbor pairs with their scores; the user labels a
sample in the review UI; thresholds are set from those labels and recorded
with `detector_version`.

## 3. Collection-wide search (same slide in another batch)

The slide may have been reinserted turned or flipped, so each capture's pHash
is compared under all 8 orientations: about 4,189²/2 × 8 ≈ 70 million 64-bit
Hamming comparisons, a few seconds in TypeScript. No index is needed.

Pairs under a loose hash threshold are verified with the aligned comparison in
§2, after applying the matching orientation. Verified pairs from different
batches, or more than 4 apart in sequence, form **cross-batch groups**.

## 4. Repeated capture vs. similar photograph

These are separate kinds of relationship, never merged:

| Kind | Meaning | How it's found | Default suggestion |
|---|---|---|---|
| `repeat` | Same physical slide, exposed again (jam), neighbors | §2, verified | Keep the sharpest, best-exposed, best-framed; mark the rest Duplicate |
| `rescan` | Same image found again in another batch or far away in sequence: either the same slide scanned twice or a duplicate slide | §3, verified | Same, but always needs a human decision |
| `similar` | Different slides that look alike (same scene, seconds apart) | Hash candidates that **fail** verification | Nothing. Shown only as context, never marked duplicate automatically |

Detection only **suggests**. Nothing becomes Duplicate or Reject without a
human decision.

Table: `relations(relation_id, capture_a, capture_b, kind, transform,
hash_distance, ncc, edge_score, confidence, detector_version, created_run)`.
A group is derived from relations, so relations can be recomputed without
touching decisions.

## 5. Review interface

**Server.** A local server (`pnpm inventory review`) bound to `127.0.0.1`
only. It serves a small static web app and a JSON API. Images are requested by
**capture id**; the server looks up the cached file. The browser never sends a
file path, and the server never opens an original for writing.

**Frontend.** Plain TypeScript bundled with esbuild (already present through
tsx). No framework is needed, which keeps it fast and dependency-light. The
grid is virtualized (only visible rows exist in the page), so all 4,189
thumbnails scroll smoothly.

Three views share one keyboard model:

1. **Duplicates** (work this queue first). One group at a time, side by side
   (2-up, or up to 4-up). Pan and zoom are synchronized, and there is a flicker
   toggle (Tab) to swap images in place. Shows each image's sharpness and
   exposure, the suggested keeper, the relation kind and its score, the batch
   and sequence number.
2. **Grid** (culling everything). All captures in sequence order with batch
   headers. Filters: undecided, decision, batch, flagged (blank, possible
   repeat). Each tile shows a decision badge.
3. **Loupe.** One capture large, with ← / → through the current filter.

An option rotates the view 180° for upside-down slides. It is display-only in
Phase 2 and stored per browser, not as a decision. Orientation belongs to
Phase 3.

### Keys

| Key | Action |
|---|---|
| ← → ↑ ↓ | Move |
| Space | Loupe / back |
| **K** | Keep |
| **X** | Reject |
| **D** | Duplicate. In a group: of the selected keeper. In the grid: of the neighbor it was grouped with. If there is none, a picker opens. |
| **?** | Needs Review |
| 0 | Clear the decision (back to undecided) |
| 1–4 | In a group: choose the keeper. The others become Duplicate of it in one action. |
| N | In a group: "not the same slide". Splits the pair and records it so it is not suggested again. |
| Z / Shift+Z | Undo / redo |
| Tab | Flicker between the pair |
| ] / [ | Next / previous group or undecided capture |

Every action saves immediately. Progress (decided / total, by batch) is always
visible.

## 6. Decisions: model, undo and resume

Decisions are keyed by **capture id** and stored as an **append-only event
log**. The current state is derived from it.

```
decision_events(
  event_id, capture_id, decision,        -- 'keep'|'reject'|'duplicate'|'needs-review'|'undecided'
  duplicate_of,                          -- capture id; required when decision = 'duplicate'
  reason, note,                          -- e.g. 'keeper chosen in group', 'blank frame'
  batch_action_id,                       -- groups several events made by one keystroke
  undoes_action_id,                      -- set on events written by Undo
  session_id, created_at)

capture_decisions(capture_id PRIMARY KEY, decision, duplicate_of, event_id, updated_at)
                                         -- current state, updated in the same transaction

relation_verdicts(capture_a, capture_b, verdict, event_id)   -- 'same-slide' | 'not-same-slide'
review_sessions(session_id, started_at, last_view, last_capture_id, filters_json)
```

- **Undo** writes new events that restore the previous state of every capture
  in the last action (one keystroke may change four captures). History is
  never deleted, so undo is itself undoable and the log is a full audit trail.
- **Resume**: on start, the app returns to the last view, filter and capture
  of the most recent session.
- **Integrity rules**, enforced in one transaction:
  - A capture can't be Duplicate of itself, or of a capture that is itself
    Duplicate. Chains are re-pointed to the final keeper.
  - Rejecting or un-keeping a keeper that others point to asks first, then
    moves their reference or marks them Needs Review.
- **Independence from detection**: decisions never reference relation ids.
  Re-running detection with new thresholds changes suggestions only.
- **Export**: `decisions.csv` / `decisions.json` (capture id, files, hashes,
  decision, duplicate_of, last change), regenerated like the other reports.

## 7. Source-file safety

- All reads of originals go through one module that opens files read-only.
  No Phase 2 code calls write, rename, unlink or utimes on a source path.
- Every derived file goes under `<reportsDir>/cache/`. Paths are built from
  hashes and ids, never from request input.
- `pnpm inventory verify` (Phase 1) proves the originals unchanged at any time.
  Phase 2 adds a test that runs the whole pipeline on a fixture tree and
  compares every file's bytes and modification time before and after.

## 8. Compatibility with later phases

- **Orientation and cropping (Phase 3)** start from the cached slide quad and
  angle, so deskew is free. They add their own tables keyed by capture id.
- **Processing** selects captures whose decision is Keep, plus anything the
  user explicitly includes.
- **Manifest generation** (the Tedography import) uses capture id, ARW path
  and hash, the processed JPEG, and the capture id as `externalId`. A
  Duplicate or Reject capture is simply not exported. Nothing is deleted.
- Phase 2 adds only tables and migrations. The Phase 1 schema, ids and reports
  are unchanged.

## 9. Tests

Synthetic fixtures are generated in the test (as in Phase 1): slide-like
images on a black surround, with controlled shift, skew, rotation, flip,
grain, blur and blank frames.

- **Detection:**
  - Repeats with shift and skew are grouped.
  - Two different photos of one scene are not.
  - Rotated or flipped rescans in another batch are found.
  - Blank frames are flagged.
  - Results don't depend on processing order.
- **Cache:**
  - A changed hash rebuilds its features.
  - An unchanged run is a no-op.
  - Interrupting and resuming loses nothing.
- **Persistence and decisions:**
  - Every decision type is saved.
  - Choosing a keeper writes the group in one action, and undo restores every
    member.
  - Undo of an undo restores the original.
  - Duplicate chains collapse to the final keeper.
  - Rejecting a keeper is guarded.
  - "Not the same slide" verdicts survive re-running detection.
  - Resume returns to the saved place.
- **Source safety:** a full run (cache, detection, review API with decision
  changes) leaves every fixture file byte-identical with the same modification
  time. The API refuses path-like ids.
- **Real data** (skipped if the drive isn't connected): the three known jam
  pairs in TBatch-1 (DSC03829/30, 03877/78, 03854/55) are grouped, and
  DSC02596/02597 are not.

## 10. Implementation stages

| Stage | Delivers | Check before moving on |
|---|---|---|
| A | Cache: thumbnails, slide quad, normalized crop, features (`pnpm inventory features`) | Contact sheet of slide-area detection on 200 random captures looks right |
| B | Neighbor verification and a calibration report (HTML sheet of ranked pairs with scores) | The user labels about 150 pairs; thresholds chosen and recorded |
| C | Decision model, event log, undo/redo, resume, export, with tests | Tests pass; no UI yet |
| D | Review server and Duplicates view | The user works through the jam groups |
| E | Grid and Loupe views, filters, full keyboard culling | The user culls one batch end to end |
| F | Collection-wide search and cross-batch groups in the Duplicates view | The user reviews rescans |
| G | Final report: counts by decision and batch, source verification | Ready for Phase 3 |

Stages A–C have no UI and can be checked from reports. D is the first thing to
use day to day.

## Approved decisions (2026-12-04)

1. **Keeper suggestion** favors completeness first (the whole slide inside the
   frame, nothing meaningful cut off), then sharpness, exposure, and framing.
   A sharper but incomplete scan is never preferred. Every suggestion needs
   approval; quality scores are advisory.
2. **Reject reasons** are optional, with quick picks: Faded/Damaged, Poor
   Photograph, Unwanted Subject, Other. Duplicate is a separate decision tied
   to a retained capture.
3. **Duplicate slides exist.** Independently produced copies of one slide are
   possible, so a visually equivalent pair is reported as "same image", never
   asserted to be a scanner jam unless it is a neighbor repeat. The user may
   keep both.
4. **Slide-area detection is validated first**, with a contact sheet of
   100–150 representative captures (rotated, dark, faded, skewed, unusual),
   before duplicate detection is calibrated.
5. **No automatic rejection.** Low sharpness, contrast, exposure or apparent
   blankness only raise flags.
6. **Unreviewed is a real state.** No decision never means Keep. Export
   includes only explicitly approved captures, including any the user
   deliberately bulk-accepts.
7. **Re-running detection never overwrites** Keep, Reject, Duplicate, Needs
   Review or Not Same Slide.
8. **Display orientation is separate from processing orientation.** Phase 2
   rotation is review-only. Phase 3 stores persistent transforms (rotation and
   horizontal mirroring) and generates processed JPEGs.
9. **Calibration reports** false positives and missed known duplicates, from
   labeled examples. Broad candidate generation, conservative verification.
10. **No silent merging** of groups; cross-batch candidates always need review
    before they are treated as the same photograph.
11. **Source files stay strictly read-only.** Thumbnails, features, decisions
    and reports live outside the source folders; the cache refuses a location
    inside the source root.

## Stage A results (2026-12-04, feature version 6)

- 4,189 captures processed, 0 errors. 3,809 ok (90.9%), 380 low-confidence (9.1%), 0 failed.
- Speed: about 240 ms of compute per capture; a full rebuild takes 4 min 12 s with 4 workers. Unchanged captures are skipped on rerun.
- Detection threshold: background (25th percentile of the outer ring) + 3 to 12 levels. Dense film often reads only 4–7 against a surround of 0–2, so a higher step trimmed dark edges.
- Measured aspect of ok slides: 1.48 ± 0.03, so the expected range is 1.41–1.56.
- Low-confidence causes: unusual shape 277, slide reaches the frame edge 180 (concentrated in TBatch-7 to TBatch-10), weak boundary with a suspect shape 273, very low fill 3, slide fills the frame 2.
- Known limit: where the photograph itself is black at the film edge (silhouettes, night skies), that part reads the same as the surround and the rectangle comes out short; these are flagged as unusual shape.
- Outputs: `contact-sheets/slide-areas.html` plus `slide-areas-01..05.jpg` (140 representative captures), `slide-area-exceptions.csv` (all 380).

### Requirements for Phase 3 cropping (from the Stage A review, 2026-12-04)

- Captures whose slide reaches the frame edge (180 in feature version 6) stay
  identifiable for later quality review: some reflect scanner framing, not
  detection errors. The `touches_frame_json` column and the exceptions CSV keep them.
- Keep the detected rectangle as measured. The final JPEG uses a **padded**
  crop derived from it; where a boundary is dark or ambiguous, keep a little
  black border rather than risk cutting off photograph.
- No tight automatic crop for the 380 low-confidence captures; each stays
  available for individual review. Crop flags never cause a rejection.
- Stage A results and code are preserved in
  `<reports>/snapshots/stage-a-feature-v6/` (database copy, contact sheets,
  exceptions CSV, source archive) for comparison if the detector changes.

## Stage B: neighbor detection as built (2026-12-04)

The §2 plan assumed jam repeats are shifted copies that an aligned image
comparison would recognize. The data showed otherwise:

- At 256 px, two photographs of one scene taken seconds apart look as alike as
  two exposures of one slide (image correlation 0.9+, fine-detail correlation
  0.3–0.8). The three "known jam" pairs are such retakes.
- What only one physical slide shares is its **film**: grain, dust, hairs,
  scratches. That needs high resolution.

So each neighbor pair (next 4 captures, 16,746 pairs) goes through two steps:

1. **Aligned comparison at 256 px** (every pair, no hash prefilter): phase
   correlation for the shift over rotations of ±1.5°, plus the orientation the
   hashes suggest if a slide was put back turned. Gives `peak`, `ncc`, `detail`.
2. **Film check at 1024 px** for any pair passing a broad gate (peak ≥ 0.12 or
   correlation ≥ 0.6 or detail ≥ 0.1; 841 pairs). The slide is resampled from
   the original JPEG (read-only), the shift refined at full resolution, and the
   3×3 high-pass images correlated → `film`.

Classification (detector v3; suggestions only):

| Class | Rule | Meaning |
|---|---|---|
| `repeat` | film ≥ 0.5 | Same physical slide exposed again |
| `possible` | film 0.2–0.5, or alignment peak ≥ 0.7 with weaker film | Needs a human look (e.g. one capture out of focus loses its grain) |
| `similar` | otherwise, among checked pairs | Same scene, different photograph: context only, never a duplicate |
| not alike | failed the gate | — |

`pair_scores` keeps every detector version's rows; `calibration_labels` holds
user labels and documented known pairs, never written by detection.


### Stage B results (detector v3, 2026-12-04)

- 16,746 neighbor pairs in 10 minutes (about 36 ms per pair; the 841 film checks
  dominate, each decoding the original JPEG once).
- Suggested: 70 repeat pairs forming 14 groups (48 captures); 30 possible; 741
  similar (same scene, different photograph); 15,905 not alike.
- Repeats are concentrated in T005 (DSC03053–03119: 12 of the 14 groups,
  including one slide captured 14 times, DSC03072–03085), plus TBatch-2
  DSC04521–04525 and TBatch-6 DSC05705/05707.
- Every repeat has an alignment peak ≥ 0.80. Among the possibles, those with
  peak ≥ 0.73 all sit inside T005-style runs; the five with peak 0.35–0.61
  include all three pairs checked at 1:1 as different photographs. Labels
  should settle whether the peak can be used more directly.
- Labeled so far: 5 documented pairs (1 same slide, 4 different): no false
  positive, no miss. The calibration sheet (169 pairs) is for the user's labels.

### Stage B decision: neighbor duplicates mean scanner jams (2026-12-05)

Calibration (169 labels) found no false repeat. The pairs labeled "same" but
classed `similar` are bracketed exposures and burst shots: separate frames of
film that look like the same picture. No score separates them from look-alikes
the user called different, so this is a human judgment, not a detector job.

**Decision:** neighbor duplicate review covers **scanner jams only**: one
physical slide captured more than once. Look-alike photographs are not
duplicates; they are culled like any other capture. `similar` stays context only.

Jam review (`pnpm inventory jam-review`: the 14 unlabeled repeats and the 26
possibles labeled same before the question narrowed, each with 1:1 center crops
of both originals) settled the list: 38 same slide, 2 different
(DSC03095/96, DSC03208/09).

**Jam list:** 19 slides captured more than once, 62 captures, 43 extra copies
(`<reports>/jam-review/jam-groups.csv`). 15 are in T005 (DSC03053–03129, one
slide 14 times: DSC03072–03085); the others are TBatch-2 DSC04521–04525, T008
DSC03534/35, TBatch-6 DSC05705/07 and TBatch-10 DSC06630/32. One conflict to
settle in Stage D: DSC03095/96 is labeled different, but both are labeled same
as DSC03097–03099.

A jam group in Stage D is the connected set of pairs that are `repeat` or
`possible` and not labeled different. Labels remain calibration data; only the
decisions of §6 decide anything.

## Stage C: decisions as built (2026-12-05)

`src/decisions/decisions.ts` (migration 5), following §6 with these refinements:

- **Actions and events.** `decision_actions` holds one row per keystroke
  (`kind` do / undo / redo, `target_action_id`, label, session). Each
  `decision_events` row stores the state **before** and after one capture's
  change, so undo restores without replaying history. "Not the same slide"
  is logged the same way (`verdict_events`, current state in
  `relation_verdicts`), so undo covers it too.
- **Undo / redo stacks** are derived from the action log: a new action clears
  redo; a redo is itself undoable. Nothing is ever deleted from the log.
- **Integrity**, checked inside the transaction before commit (a failed action
  writes nothing):
  - Duplicate needs a keeper that is not itself, not Reject, and not a
    Duplicate (followed to its final keeper). A loop is refused.
  - When a keeper becomes Duplicate, its duplicates follow it to the new keeper.
  - A keeper with duplicates can't become Reject, Needs Review or Undecided
    without a choice: `{ moveTo }` (to another capture, or promote one of its
    duplicates, which becomes Keep) or `'needs-review'`.
  - `chooseKeeper` keeps one capture, marks the others Duplicate of it, records
    same-slide verdicts, all as one action. Choosing again swaps keepers.
  - `markNotSameSlide` records the verdict; if one of the two was Duplicate of
    the other, it goes back to Undecided.
  - Ids must be `cap_<uuid>` and exist; paths are refused.
- **Undecided** has no state row; export lists it explicitly.
- **Resume**: `review_sessions` keeps the last view, capture and filters;
  `resumePlace` returns the most recently active session.
- **Export**: `pnpm inventory decisions` writes `<reports>/decisions/decisions.csv`
  and `.json` (every capture with ARW/JPEG paths and hashes, decision,
  duplicate_of and its name, reason, note, last change) and an integrity check.
- Tests: 14 in `test/decisions.test.ts` (78 in the suite).
- Before migration 5 reached the real database, Stage B's state was saved in
  `<reports>/snapshots/stage-b-detector-v3/` (database copy, jam groups, jam
  review page).
- First export on the real collection: 4,189 captures, all undecided, integrity ok.

## Stage D: review server and Duplicates view as built (2026-12-05)

`pnpm inventory review` (`src/review/`) starts a server on `127.0.0.1:4510`
(`--port`), with the Duplicates view of the 19 jam groups.

- **Server** (`server.ts`, Node `http`, no framework): JSON API
  (`/api/state`, `/api/keeper`, `/api/decide`, `/api/separate`, `/api/undo`,
  `/api/redo`, `/api/place`) over the Stage C functions; images by capture id
  only. Refuses another Host header (DNS rebinding), a cross-origin POST, a
  non-JSON body and anything that is not a known `cap_<uuid>`. A keeper with
  duplicates answers 409 and the page asks before sending them to Needs Review.
- **Client** (`client/app.ts`, plain TypeScript bundled by esbuild when the
  server starts; `esbuild` added as a dev dependency).
- **Groups** (`groups.ts`): derived on every request as in the Stage B
  decision; "not the same slide" (N) takes the selected capture out of its group.
- **Images**: the 512 px crop shows at once; a deskewed review image near full
  resolution (long edge 3,600 px, same 3% inset) is made from the original
  JPEG on first request, read-only and hash-checked, two at a time, and kept in
  `<cache>/review/`.
- **Synchronized view**: zoom (wheel, + −, A actual pixels, F fit) and drag are
  shared by every panel, offset by the Stage B alignment so the same point of
  the slide lines up. Tab flickers every panel to the selected capture.
  R turns the display 180° (browser-only, not a decision).
- **Keys** as in §5, with: 1–4 keeper among the panels shown (groups over 4
  show a window that follows the selection, plus a strip of all members);
  Enter keeper = selected; { } next/previous unresolved group. After a keeper
  is chosen the view moves to the next unresolved group; undo returns to the
  group it changed.
- **Keeper suggestion** (★): whole slide in frame and slide area ok first, then
  sharpness, then clipping. Advisory.
- Tests: 11 in `test/review.test.ts` (89 in the suite), including a full
  review flow leaving the source tree byte-identical.
- Checked in Chrome on a copy of the real database: groups, keeper choice and
  auto-advance, undo, 4-up synchronized zoom, flicker, rotation, resume.

## Stage E: Grid and Loupe as built (2026-12-05)

Same server and page as Stage D; the views switch with **J** (Duplicates),
**G** (Grid) and **Space** (Loupe ↔ Grid).

- **Grid**: every capture in sequence order under batch headers, each header
  with that batch's progress (decided; keep / reject / duplicate / needs
  review). Virtualized: only rows near the screen exist. Tiles show the
  deskewed crop, a decision badge, **J** for jam-group members and ⚑ for flags;
  Reject and Duplicate tiles are dimmed. Arrows move by tile and by row.
- **Filters** (menus above the grid, plus **U** undecided only and **F** flagged
  only): decision, batch, flagged. The list is fixed when the filter changes, so
  a decided capture stays in place instead of jumping away.
- **Loupe**: one capture large, with the same zoom, pan, A and F as Duplicates;
  ← → through the current list; the full-resolution image of the next and
  previous captures loads ahead.
- **Decisions** apply to the selected capture and move to the next one:
  K, X, ? and 0; **⇧X** rejects with a reason (1–4: Faded/Damaged, Poor
  Photograph, Unwanted Subject, Other); **D** makes it a duplicate of its jam
  group's keeper, or opens a picker of the neighbors up to 4 either side that
  could be the kept copy (not rejected or duplicate); **[ ]** jump to the
  previous / next undecided capture.
- **Bulk keep** (⇧K, approved decision 6): every *undecided* capture in the
  selected capture's batch becomes Keep, after a confirmation, as one action
  (`/api/decide-many`; one Z undoes it). Decided captures are not touched.
  Bulk decisions are limited to Keep, Reject, Needs Review and Undecided.
- **Flags** (`src/review/captures.ts`, advisory only): slide area not ok, slide
  touches the frame, very soft (sharpness < 100: 6 captures), very low contrast
  (< 22: 5 captures). 388 captures are flagged in all.
- **Resume** keeps the view, the selected capture and the filters.
- Tests: 92 in the suite (capture list, bulk keep and its undo, flags).
- Checked in Chrome on a copy of the real database: grid and batch progress,
  filters, K / X / ⇧X reason / D picker, undo returning to the capture,
  Loupe, bulk keep of TBatch-1 (513 captures) and its undo.
- Seen while testing: some slides were scanned mirrored (text reads backwards,
  e.g. TBatch-1 DSC03539). That is Phase 3's horizontal mirroring (approved
  decision 8); Phase 2 only displays.

## Stage F: collection-wide search as built (2026-12-05)

`pnpm inventory rescans` (`src/duplicates/collection.ts`), results in the
`far_pairs` table (migration 6, `FAR_DETECTOR_VERSION` 1). Incremental: a pair
is recomputed only if either JPEG or the feature version changed (`--force`
recomputes everything; `--threshold` changes the hash cutoff).

1. **Hash screen.** Every pair at least 5 apart in sequence (closer pairs were
   Stage B's neighbors) is compared by perceptual hash, A as captured against B
   in all 8 orientations: ~8.7 million pairs in about a second. Pairs within
   18 bits (the farthest confirmed jam pair) are candidates.
2. **Verification**, the same as neighbors: aligned comparison at 256 px in the
   best orientation and any within 4 bits of it, then the film check at
   1024 px for pairs that pass the candidate gate. High-resolution images are
   read read-only from the originals (SHA checked) through a small LRU cache.
3. **Classes**: `rescan` (film ≥ 0.5: one physical slide scanned again),
   `possible` (film ≥ 0.2 or whole-picture peak ≥ 0.7: the same picture, but
   perhaps a duplicate slide, or film detail lost to focus), `similar`,
   `different`. A candidate whose film check fails to run is `possible`, never
   hidden.

**Rescan groups** (`loadRescanGroups` in `src/review/groups.ts`) are connected
components of rescan and possible pairs. Each capture counts as its keeper if it
is already a Duplicate, so a jam and its rescan meet at one keeper. A pair is
settled, and drops out, once both sides lead to the same keeper or it has a
not-same-slide or keep-both verdict; every group listed still needs a decision.
Jam groups and rescan groups are never merged.

**Review**: the Duplicates view has two lists, **J** jams and **E** rescans.
Rescans use the same keys as jams (1–4 or Enter choose the keeper, the others
become its duplicates; N not the same slide) plus **B keep both**: the same
picture, both kept (for example a duplicate slide worth keeping, or two scans
to compare later). B records pairwise `keep-both` verdicts as one undoable
action. Choosing a far capture as keeper moves the jammed copies of the other
to it.

**Accepting run suggestions in bulk** (⇧Enter in the Rescans list, or the
"accept N run suggestions" link): the suggested keeper is accepted, as one
action (one Z), in every rescan group that `runGroups` marks as part of a run
of slides scanned twice: a pair (not a larger group) whose two batches and
sequence offset are shared by at least 10 groups, that matches strongly
(film ≥ 0.5 or peak ≥ 0.7), and whose members are Keep or Undecided. The
server recomputes the list itself and refuses if the count differs from what
the screen showed. Eligible groups show a "run" marker.

### Stage F results (detector v1, 2026-12-05)

Run on 4,189 captures: 87,066 hash candidates, 2,998 film checks, 47 minutes.
Classes: 146 rescan, 175 possible, 2,677 similar, 84,068 different.
**260 rescan groups** (259 pairs, 1 triple), and almost all come from four
runs of slides scanned twice:

| Run | Offset | Groups (rescan / possible) |
|---|---|---|
| TBatch-7 DSC05957–06074 ↔ TBatch-8 | 120 | 101 (43 / 58), plus 3 at offsets 118 and 121 |
| TBatch-3 DSC05042–05140 ↔ TBatch-4 | 99 | 93 (51 / 42) |
| TBatch-7 DSC05858–05882 ↔ later in TBatch-7 | 50 | 24 (9 / 15) |
| TBatch-8 DSC06213–06237 ↔ later in TBatch-8 | 96 | 23 (9 / 15) |

The remaining 16 groups are scattered:

- T005 DSC03071 ↔ DSC03088 and DSC03073 (jam keeper) ↔ DSC03090: rescans.
- TBatch-1 DSC03971 ↔ TBatch-2 DSC04066: rescan.
- TBatch-1 ↔ TBatch-10 (DSC03760, 03762, 03786, 03826) and TBatch-4 ↔
  TBatch-10 (DSC05265, 05274, 05276): possibles, probably duplicate slides.
- Within T008, TBatch-2 and TBatch-10: 6 possibles with low film, likely
  similar photographs (bracketing or bursts) rather than the same slide.

Within the double-scanned runs, "possible" rather than "rescan" usually means
the two scans differ in focus or exposure enough that the film check is
borderline; they are the same image either way.

- Tests: 97 in the suite (hash screen, far classes, keeper representation,
  settled pairs, a far keeper absorbing jammed copies, run selection and
  bulk accept with its undo).
- On the real data (after the first 5 groups were decided by hand): 232 of
  255 groups qualify for bulk accept, leaving 23 to review one by one.
- Checked in the browser on a copy of the real database: the Rescans list,
  B and its undo, choosing a keeper.
- Database copies for testing and snapshots must be made with
  `sqlite3 inventory.sqlite "VACUUM INTO '<copy>'"`: the database is in WAL
  mode, so copying only the main file can miss recent writes.

## Stage G: final report and source verification as built (2026-12-05)

`pnpm inventory final-report` (`src/final/`). Writes `<reports>/final/`:
`phase2-report.html`, `phase2-summary.json`, `decisions-by-batch.csv`,
`kept-with-flags.csv`, and refreshes `decisions/decisions.csv` and `.json`.

**Source verification** (`verifySource`) is read-only: directory listings,
lstat and streaming SHA-256 reads; it writes nothing to the source tree or the
database. It checks that:

- every file the Phase 1 inventory recorded as present is still there, with the
  same size, modification time and SHA-256 (`--quick` skips the hashes, and a
  quick check never counts as ready);
- no file appeared that the inventory did not record;
- no folder changed after the last Phase 1 run (a folder's time changes when
  anything inside it is created, renamed or deleted);
- hidden macOS files (`._*`, `.DS_Store`, ignored by the inventory) are
  counted, and any changed after the last Phase 1 run are listed;
- each capture's features (and so every review decision) came from a JPEG
  whose hash still matches the inventory.

**The report** gives counts by decision overall and by batch; duplicates by
kind (jam group, neighbor marked by hand, rescan elsewhere); reject reasons;
same-image verdicts; advisory flags on kept captures (for Phase 3); and the
decision log (actions, undos, redos, sessions, integrity). "Ready for Phase
3" requires no undecided or needs-review captures, a consistent log and a full
re-hash with no problems.

- Tests: 100 in the suite (an untouched tree passes and is left byte-for-byte
  and time-for-time unchanged; changed content at the same size and time,
  missing, new and hidden files and changed folders are found; readiness and
  duplicate kinds).
