// SlideScan review screen: Duplicates (Stage D), Grid and Loupe (Stage E).
// Plain TypeScript, bundled by esbuild when the server starts.
import type { CaptureSummary } from '../captures.js';
import type { GroupMember, JamGroup } from '../groups.js';
import { describeOrientation, mirrorShown, turn, type Orientation } from '../../process/orientation.js';
import { initProcess, leaveProcess, loadProcess, processChanged, processHelp, processKey, processLoaded, renderProcess } from './process.js';

type ViewName = 'duplicates' | 'grid' | 'loupe' | 'orient' | 'process';
type DecisionFilter = 'all' | 'undecided' | 'keep' | 'reject' | 'duplicate' | 'needs-review';
interface Filters {
  decision: DecisionFilter;
  batch: string; // 'all' or a batch path
  flagged: boolean;
}

interface ServerState {
  sessionId: string;
  groups: JamGroup[];
  rescans: JamGroup[];
  /** Rescan groups in runs scanned twice, whose suggestions can be accepted together (⇧Enter). */
  runGroupIds?: string[];
  undo: { canUndo: boolean; canRedo: boolean };
  progress: { decided: number; total: number };
  resume?: { last_view: string | null; last_capture_id: string | null; filters: unknown } | null;
  changed?: string[];
  updates?: CaptureSummary[];
  kind?: string | null;
  settingsChanged?: string[];
}

interface CalibrationItem {
  captureId: string;
  batch: string;
  stem: string;
  orientation: Orientation | null;
  confirmed: boolean;
  unclear: boolean;
}

type Overlay =
  | { kind: 'reason'; captureId: string }
  | { kind: 'picker'; captureId: string; options: string[]; index: number }
  | null;

const REJECT_REASONS = ['Faded/Damaged', 'Poor Photograph', 'Unwanted Subject', 'Other'];
const DECISION_LABEL: Record<string, string> = { keep: 'Keep', reject: 'Reject', duplicate: 'Duplicate', 'needs-review': 'Needs review', undecided: 'Undecided' };
const DECISION_LETTER: Record<string, string> = { keep: 'K', reject: 'X', duplicate: 'D', 'needs-review': '?', undecided: '·' };
const TILE_W = 168;
const TILE_H = 150; // image 112 + caption
const HEADER_H = 34;
const GAP = 6;

const app = document.getElementById('app')!;

// ---- State ----

let currentView: ViewName = 'duplicates';
let groups: JamGroup[] = [];
let rescans: JamGroup[] = [];
let runGroupIds = new Set<string>();
/** Duplicates view lists jam groups (neighbors) or rescans (the same image far apart). Never merged. */
let dupMode: 'jam' | 'rescan' = 'jam';
const shownGroups = () => (dupMode === 'jam' ? groups : rescans);
let groupIndex = 0;
let selected = 0; // member index in the current jam group
let captures: CaptureSummary[] = [];
const byId = new Map<string, CaptureSummary>();
let filters: Filters = { decision: 'all', batch: 'all', flagged: false };
/** Ids shown in Grid and Loupe: recomputed when the filter changes, not after each decision, so the cursor doesn't jump. */
let list: string[] = [];
let cursor = 0;
let undoState = { canUndo: false, canRedo: false };
let progress = { decided: 0, total: 0 };
/** Shared zoom and pan, in slide coordinates (0–1). zoom 1 = whole slide fits. */
let zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
let flicker = false;
let showHelp = false;
let rotated = localStorage.getItem('slidescan-rotate-180') === '1';
let busy = false;
let message = '';
let overlay: Overlay = null;
const reviewLoaded = new Set<string>();
// Orientation calibration (Phase 3 Stage A): slides shown as scanned, never with the suggestion, so labels stay unbiased.
let calibration: CalibrationItem[] = [];
let calibIndex = 0;
/** Orientations being set, before Enter saves them: the current slide's, or every picked slide's. */
const drafts = new Map<string, Orientation>();
/** Slides picked with ⇧-click / ⌘-click: turns and Enter apply to all of them. */
const picked = new Set<string>();
/** Where a ⇧-click range starts. */
let pickAnchor = 0;

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const group = () => shownGroups()[groupIndex];
const current = () => (list[cursor] ? byId.get(list[cursor]!) : undefined);

async function api(pathname: string, body?: unknown): Promise<ServerState & { error?: string; dependents?: string[]; captures?: CaptureSummary[] }> {
  const res = await fetch(pathname, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (res.status === 409) return { ...data, error: data.error, dependents: data.dependents };
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

function setCaptures(all: CaptureSummary[]): void {
  captures = all;
  byId.clear();
  for (const c of all) byId.set(c.captureId, c);
}

function applyUpdates(updates: CaptureSummary[] | undefined): void {
  for (const u of updates ?? []) {
    const i = captures.findIndex((c) => c.captureId === u.captureId);
    if (i >= 0) captures[i] = u;
    byId.set(u.captureId, u);
  }
}

function matches(c: CaptureSummary): boolean {
  if (filters.decision !== 'all' && c.decision !== filters.decision) return false;
  if (filters.batch !== 'all' && c.batch !== filters.batch) return false;
  if (filters.flagged && !c.flags.length) return false;
  return true;
}

/** Recompute the list for the current filter, keeping the cursor on the same capture or the nearest one after it. */
function refilter(keep?: string): void {
  const anchor = byId.get(keep ?? list[cursor] ?? '');
  list = captures.filter(matches).map((c) => c.captureId);
  if (!anchor) {
    cursor = 0;
    return;
  }
  const exact = list.indexOf(anchor.captureId);
  if (exact >= 0) cursor = exact;
  else {
    const after = list.findIndex((id) => byId.get(id)!.sequence >= anchor.sequence);
    cursor = after >= 0 ? after : Math.max(0, list.length - 1);
  }
}

let placeTimer = 0;
function savePlace(): void {
  window.clearTimeout(placeTimer);
  placeTimer = window.setTimeout(() => {
    const captureId = currentView === 'duplicates' ? group()?.id : current()?.captureId;
    void api('/api/place', { view: currentView, captureId: captureId ?? null, filters }).catch(() => undefined);
  }, 400);
}

// ---- Shared pieces ----

function header(title: string): string {
  const tab = (name: ViewName, label: string, key: string) =>
    `<a href="#" class="tab ${currentView === name ? 'on' : ''}" data-view="${name}">${label} <span class="dim">${key}</span></a>`;
  return `<header>
    ${tab('duplicates', 'Duplicates', 'J')} ${tab('grid', 'Grid', 'G')} ${tab('loupe', 'Loupe', 'Space')} ${tab('orient', 'Orient', 'O')} ${tab('process', 'Process', 'P')}
    · ${title}
    · decided ${progress.decided}/${progress.total}
    · <span class="${undoState.canUndo ? '' : 'dim'}">Z undo</span> <span class="${undoState.canRedo ? '' : 'dim'}">⇧Z redo</span>
    · <a href="#" id="help-link">H keys</a>
    ${rotated ? '<span class="flag rot">shown turned 180°</span>' : ''}
    ${flicker && currentView === 'duplicates' ? '<span class="flag">FLICKER: every panel shows the selected capture</span>' : ''}
    ${busy ? '<span class="dim">saving…</span>' : ''}
    ${message ? `<span class="message">${escapeHtml(message)}</span>` : ''}
  </header>`;
}

function helpText(): string {
  if (!showHelp) return '';
  if (currentView === 'process') return processHelp();
  if (currentView === 'orient') {
    return `<div class="help"><b>Turn the selected slide until it is upright</b>: R 90° clockwise · ⇧R 90° counterclockwise · 2 180° · M mirror (only if text or a known scene reads backwards) · 1 back to as scanned<br>
      <b>Several at once</b>: ⇧-click a range, ⌘-click to add or remove one; turns and Enter then apply to every picked slide (one undo)<br>
      Turns are saved when you move on (click, arrows, another view), even without Enter · <b>Esc</b> discards unsaved turns<br>
      <b>Save</b>: Enter upright as shown (then the next unlabeled slide) · ? can't tell · 0 clear the label · <b>Move</b>: arrows · [ ] previous / next unlabeled<br>
      <b>Views</b>: J jam groups · G grid · O orient · <b>Undo</b>: Z, redo ⇧Z · H hide keys</div>`;
  }
  const common = `<b>Views</b>: J jam groups · E rescans · G grid · O orient · Space loupe ↔ grid · R turn 180° (display only) · <b>Undo</b>: Z, redo ⇧Z · H hide keys`;
  if (currentView === 'duplicates') {
    return `<div class="help"><b>Choose</b>: 1–4 keeper among the panels shown (the rest become its duplicates) · Enter: selected is the keeper ·
      K keep · X reject · D duplicate of the keeper (★) · ? needs review · 0 undecided · N: selected is <i>not the same slide</i> as the rest
      ${dupMode === 'rescan' ? '· <b>B</b>: same image, <i>keep both</i> · <b>⇧Enter</b>: accept the suggested keeper in every group marked “run”' : ''}<br>
      <b>Move</b>: ← → capture · [ ] group · { } unresolved group · <b>Look</b>: Tab flicker · + − zoom (or wheel) · drag to pan · A actual pixels · F fit<br>${common}</div>`;
  }
  return `<div class="help"><b>Decide</b> (then moves on): K keep · X reject · ⇧X reject with a reason · D duplicate (of its jam group's keeper, or pick a neighbor) ·
    ? needs review · 0 undecided · ⇧K keep every undecided capture in this batch · ⇧Delete reject every undecided capture in this batch<br>
    <b>Move</b>: arrows · [ ] previous / next undecided · Home / End · <b>Filter</b>: U undecided only · F flagged only (grid) · use the menus above the grid<br>
    ${currentView === 'loupe' ? '<b>Look</b>: + − zoom (or wheel) · drag to pan · A actual pixels · F fit<br>' : ''}${common}</div>`;
}

function render(): void {
  app.classList.toggle('rotated', rotated && currentView !== 'orient' && currentView !== 'process');
  if (currentView === 'process') renderProcess(app);
  else if (currentView === 'duplicates') renderDuplicates();
  else if (currentView === 'orient') renderOrient();
  else if (currentView === 'grid') renderGrid();
  else renderLoupe();
  renderOverlay();
  document.getElementById('help-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    showHelp = !showHelp;
    render();
  });
  document.querySelectorAll<HTMLElement>('.tab').forEach((t) =>
    t.addEventListener('click', (e) => {
      e.preventDefault();
      switchView(t.dataset.view as ViewName);
    })
  );
}

function switchView(name: ViewName): void {
  if (name === currentView) return;
  if (currentView === 'process') leaveProcess();
  if (name === 'process' && !processLoaded()) {
    currentView = 'process';
    message = '';
    render();
    void loadProcess()
      .then(() => render())
      .catch((error: unknown) => {
        message = error instanceof Error ? error.message : String(error);
        render();
      });
    savePlace();
    return;
  }
  if (currentView === 'orient') {
    clearPicked();
    resetDraft(); // turns made here are saved, not lost
  }
  if (name === 'loupe' && !list.length) refilter();
  if (name === 'orient' && !calibration.length) {
    void loadCalibration().then(() => {
      calibIndex = Math.max(0, calibration.findIndex((c) => !c.confirmed));
      pickAnchor = calibIndex;
      resetDraft();
      currentView = 'orient';
      message = calibration.length ? '' : 'No calibration sample yet: run process-suggest first.';
      render();
    });
    return;
  }
  if (name === 'orient') resetDraft();
  currentView = name;
  zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
  flicker = false;
  message = '';
  render();
  savePlace();
}

// ---- Zoomable viewports (Duplicates and Loupe) ----

interface ViewportInfo {
  slideWidth: number | null;
  slideHeight: number | null;
  align?: GroupMember['align'];
}

function viewportInfo(id: string): ViewportInfo | undefined {
  if (currentView === 'duplicates') return group()?.members.find((m) => m.captureId === id);
  return byId.get(id);
}

function viewportHtml(id: string, slot = 0): string {
  return `<div class="viewport" data-member="${id}" data-slot="${slot}">
    <img draggable="false" data-id="${id}" src="/image/${reviewLoaded.has(id) ? 'review' : 'crop'}/${id}"></div>`;
}

/** Place each image so the same point of the slide sits at the same spot in every viewport. */
function layout(): void {
  document.querySelectorAll<HTMLElement>('.viewport').forEach((vp) => {
    const img = vp.querySelector('img')!;
    const m = viewportInfo(vp.dataset.member!);
    if (!m) return;
    const w = vp.clientWidth;
    const h = vp.clientHeight;
    const aspect = m.slideWidth && m.slideHeight ? m.slideWidth / m.slideHeight : img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1.5;
    const fitW = Math.min(w, h * aspect);
    const dispW = fitW * zoomView.zoom;
    const dispH = dispW / aspect;
    const align = m.align ?? { orientation: 'r0', dx: 0, dy: 0, via: 0 };
    const offset = align.orientation === 'r0';
    // A(u) ≈ M(u − d): the point at (cx, cy) on the first capture is at (cx − dx, cy − dy) on this one.
    const mu = zoomView.cx - (offset ? align.dx : 0);
    const mv = zoomView.cy - (offset ? align.dy : 0);
    img.style.width = `${dispW}px`;
    img.style.height = `${dispH}px`;
    img.style.left = `${w / 2 - mu * dispW}px`;
    img.style.top = `${h / 2 - mv * dispH}px`;
    img.style.transform = offset ? '' : orientationCss(align.orientation);
  });
}

function orientationCss(o: string): string {
  const turn = Number(o.slice(1)) || 0;
  return `${o.startsWith('m') ? 'scaleX(-1) ' : ''}rotate(${turn}deg)`;
}

function loadReviewImages(ids: string[]): void {
  for (const id of ids) {
    if (reviewLoaded.has(id)) continue;
    const probe = new Image();
    probe.onload = () => {
      reviewLoaded.add(id);
      document.querySelectorAll<HTMLImageElement>(`.viewport img[data-id="${id}"]`).forEach((img) => (img.src = probe.src));
    };
    probe.src = `/image/review/${id}`;
  }
}

function bindViewports(): void {
  document.querySelectorAll<HTMLElement>('.viewport').forEach((vp) => {
    vp.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        zoomAt(vp, e.clientX, e.clientY, e.deltaY < 0 ? 1.25 : 1 / 1.25);
      },
      { passive: false }
    );
    vp.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const img = vp.querySelector('img')!;
      let last = { x: e.clientX, y: e.clientY };
      const move = (ev: MouseEvent) => {
        const sign = rotated ? -1 : 1;
        zoomView.cx -= (sign * (ev.clientX - last.x)) / (img.clientWidth || 1);
        zoomView.cy -= (sign * (ev.clientY - last.y)) / (img.clientHeight || 1);
        last = { x: ev.clientX, y: ev.clientY };
        layout();
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  });
}

function zoomAt(vp: HTMLElement, clientX: number, clientY: number, factor: number): void {
  const img = vp.querySelector('img')!;
  const rect = vp.getBoundingClientRect();
  const sign = rotated ? -1 : 1;
  // Keep the point under the cursor in place.
  const px = (sign * (clientX - rect.left - rect.width / 2)) / (img.clientWidth || 1);
  const py = (sign * (clientY - rect.top - rect.height / 2)) / (img.clientHeight || 1);
  const zoom = Math.max(1, Math.min(40, zoomView.zoom * factor));
  const k = zoomView.zoom / zoom;
  zoomView = zoom === 1 ? { zoom: 1, cx: 0.5, cy: 0.5 } : { zoom, cx: zoomView.cx + px * (1 - k), cy: zoomView.cy + py * (1 - k) };
  layout();
}

function zoomCenter(factor: number): void {
  const vp = document.querySelector<HTMLElement>('.panel.selected .viewport') ?? document.querySelector<HTMLElement>('.viewport');
  if (!vp) return;
  const rect = vp.getBoundingClientRect();
  zoomAt(vp, rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

/** Width of the full-resolution review image, from the slide size (as the server makes it). */
function reviewWidth(m: ViewportInfo): number | null {
  if (!m.slideWidth || !m.slideHeight) return null;
  const w = m.slideWidth * (1 - 2 * 0.03);
  const h = m.slideHeight * (1 - 2 * 0.03);
  return w * Math.min(1, 3600 / Math.max(w, h));
}

function actualPixels(): void {
  const img = document.querySelector<HTMLImageElement>('.panel.selected .viewport img') ?? document.querySelector<HTMLImageElement>('.viewport img');
  const m = img ? viewportInfo(img.dataset.id!) : undefined;
  const width = m ? reviewWidth(m) : null;
  if (!img || !width || !img.clientWidth) return;
  zoomView.zoom = Math.max(1, Math.min(40, zoomView.zoom * (width / (window.devicePixelRatio || 1) / img.clientWidth)));
  layout();
}

// ---- Duplicates view ----

function visibleMembers(g: JamGroup): Array<{ member: GroupMember; index: number }> {
  const all = g.members.map((member, index) => ({ member, index }));
  if (all.length <= 4) return all;
  const start = Math.max(0, Math.min(all.length - 4, selected - 1));
  return all.slice(start, start + 4);
}

function nameOf(id: string | null): string {
  if (!id) return '';
  return byId.get(id)?.stem ?? group()?.members.find((m) => m.captureId === id)?.stem ?? id.slice(0, 12);
}

function keeperOf(g: JamGroup): string {
  return g.members.find((m) => m.decision === 'keep')?.captureId ?? g.suggestedKeeper;
}

function filmVs(g: JamGroup, a: string, b: string): string {
  const p = g.pairs.find((x) => (x.a === a && x.b === b) || (x.a === b && x.b === a));
  if (!p) return '';
  const parts = [`${p.class}${p.film === null ? '' : ` film ${p.film.toFixed(2)}`}`];
  if (p.label === 'different' || p.verdict === 'not-same-slide') parts.push('marked different');
  return parts.join(', ');
}

function renderDuplicates(): void {
  const g = group();
  const list = shownGroups();
  const resolved = list.filter((x) => x.resolved).length;
  const modeSwitch = `<span class="modes"><a href="#" class="mode ${dupMode === 'jam' ? 'on' : ''}" data-mode="jam">Jams (${groups.length})</a>
    <a href="#" class="mode ${dupMode === 'rescan' ? 'on' : ''}" data-mode="rescan">Rescans (${rescans.length}) <span class="dim">E</span></a></span>`;
  const head = header(
    `${modeSwitch} · ${
      dupMode === 'jam'
        ? `jam group ${list.length ? groupIndex + 1 : 0} of ${list.length} · resolved ${resolved}/${list.length}`
        : `rescan group ${list.length ? groupIndex + 1 : 0} of ${list.length} still to decide${
            g && runGroupIds.has(g.id) ? ' · <span class="run" title="part of a run of slides scanned twice">run</span>' : ''
          }${runGroupIds.size ? ` · <a href="#" class="accept-runs">accept ${runGroupIds.size} run suggestions</a> <span class="dim">⇧Enter</span>` : ''}`
    }`
  );
  if (!g) {
    app.innerHTML = `${head}${helpText()}<main class="empty">${dupMode === 'jam' ? 'No jam groups.' : 'No rescans left to decide.'}</main>`;
    bindModes();
    return;
  }
  selected = Math.max(0, Math.min(g.members.length - 1, selected));
  const keeper = keeperOf(g);
  const panels = visibleMembers(g)
    .map(({ member: m, index }, slot) => {
      const shown = flicker ? g.members[selected]! : m;
      const flags = [m.areaStatus && m.areaStatus !== 'ok' ? `slide area ${m.areaStatus}` : '', m.touchesFrame.length ? `touches ${m.touchesFrame.join('/')}` : '']
        .filter(Boolean)
        .join(', ');
      const first = g.members[0]!;
      const vs = index === 0 ? 'first in group (reference for alignment)' : `vs ${first.stem}: ${filmVs(g, first.captureId, m.captureId) || 'not compared directly (more than 4 apart)'}`;
      return `<div class="panel ${index === selected ? 'selected' : ''}" data-index="${index}">
        ${viewportHtml(shown.captureId, slot)}
        <div class="caption">
          <span class="key">${slot + 1}</span> <b>${escapeHtml(m.stem)}</b> <span class="dim">${escapeHtml(m.batch)}</span>
          ${m.captureId === g.suggestedKeeper ? '<span class="star" title="suggested keeper">★ suggested</span>' : ''}
          <span class="badge ${m.decision}">${DECISION_LABEL[m.decision]}${m.decision === 'duplicate' ? ` of ${escapeHtml(nameOf(m.duplicateOf))}` : ''}</span>
          <div class="dim">${escapeHtml(g.suggestionReasons[m.captureId] ?? '')}${flags ? ` · <span class="warn">${escapeHtml(flags)}</span>` : ''}</div>
          <div class="dim">${escapeHtml(vs)}${m.meanLuma !== null ? ` · brightness ${Math.round(m.meanLuma)}` : ''}</div>
        </div>
      </div>`;
    })
    .join('');
  const strip = g.members
    .map(
      (m, i) => `<div class="thumb ${i === selected ? 'selected' : ''}" data-index="${i}" title="${escapeHtml(m.stem)}">
        <img src="/image/crop/${m.captureId}" loading="lazy"><span class="badge ${m.decision}">${DECISION_LETTER[m.decision]}</span>
        ${m.captureId === keeper ? '<span class="star">★</span>' : ''}</div>`
    )
    .join('');
  app.innerHTML = `${head}${helpText()}
    <div class="title">Group ${groupIndex + 1}: ${escapeHtml(g.members[0]!.batch)} ${escapeHtml(g.members[0]!.stem)}–${escapeHtml(g.members.at(-1)!.stem)}
      (${g.members.length} captures)${g.resolved ? ' <span class="badge keep">resolved</span>' : ''}</div>
    <main class="panels n${Math.min(4, g.members.length)}">${panels}</main>
    <footer class="strip">${strip}</footer>`;
  document.querySelectorAll<HTMLElement>('.panel').forEach((panel) =>
    panel.addEventListener('mousedown', () => {
      selected = Number(panel.dataset.index);
      document.querySelectorAll<HTMLElement>('.panel').forEach((p) => p.classList.toggle('selected', Number(p.dataset.index) === selected));
      document.querySelectorAll<HTMLElement>('.thumb').forEach((t) => t.classList.toggle('selected', Number(t.dataset.index) === selected));
    })
  );
  document.querySelectorAll<HTMLElement>('.thumb').forEach((thumb) =>
    thumb.addEventListener('click', () => {
      selected = Number(thumb.dataset.index);
      render();
    })
  );
  bindViewports();
  layout();
  bindModes();
  loadReviewImages([...g.members, ...(list[groupIndex + 1]?.members ?? [])].map((m) => m.captureId));
}

function bindModes(): void {
  document.querySelector<HTMLElement>('.accept-runs')?.addEventListener('click', (e) => {
    e.preventDefault();
    acceptRuns();
  });
  document.querySelectorAll<HTMLElement>('.mode').forEach((m) =>
    m.addEventListener('click', (e) => {
      e.preventDefault();
      setDupMode(m.dataset.mode as 'jam' | 'rescan');
    })
  );
}

function setDupMode(mode: 'jam' | 'rescan'): void {
  if (currentView !== 'duplicates') currentView = 'duplicates';
  dupMode = mode;
  groupIndex = 0;
  if (mode === 'jam') groupIndex = Math.max(0, groups.findIndex((g) => !g.resolved));
  goToGroup(groupIndex);
}

function goToGroup(index: number): void {
  const groups = shownGroups();
  if (!groups.length) {
    groupIndex = 0;
    render();
    return;
  }
  groupIndex = (index + groups.length) % groups.length;
  selected = 0;
  flicker = false;
  zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
  message = '';
  render();
  savePlace();
}

function nextUnresolved(step: 1 | -1): number | null {
  const groups = shownGroups();
  for (let k = 1; k <= groups.length; k++) {
    const i = (((groupIndex + step * k) % groups.length) + groups.length) % groups.length;
    if (!groups[i]!.resolved) return i;
  }
  return null;
}

// ---- Grid view (virtualized) ----

interface Row {
  top: number;
  height: number;
  kind: 'header' | 'tiles';
  batch: string;
  start: number; // index into list (tiles)
  count: number;
}

let rows: Row[] = [];
let columns = 1;
let gridScroller: HTMLElement | null = null;
let gridInner: HTMLElement | null = null;
let gridFrame = 0;

function batchSummary(batch: string): string {
  const all = captures.filter((c) => c.batch === batch);
  const n = (d: string) => all.filter((c) => c.decision === d).length;
  const decided = all.length - n('undecided');
  return `${all.length} captures · decided ${decided} (keep ${n('keep')} · reject ${n('reject')} · duplicate ${n('duplicate')} · needs review ${n('needs-review')})`;
}

function buildRows(width: number): void {
  columns = Math.max(1, Math.floor((width - GAP) / (TILE_W + GAP)));
  rows = [];
  let top = 0;
  let i = 0;
  while (i < list.length) {
    const batch = byId.get(list[i]!)!.batch;
    rows.push({ top, height: HEADER_H, kind: 'header', batch, start: i, count: 0 });
    top += HEADER_H;
    let end = i;
    while (end < list.length && byId.get(list[end]!)!.batch === batch) end++;
    for (let s = i; s < end; s += columns) {
      rows.push({ top, height: TILE_H + GAP, kind: 'tiles', batch, start: s, count: Math.min(columns, end - s) });
      top += TILE_H + GAP;
    }
    i = end;
  }
  if (gridInner) gridInner.style.height = `${top + 40}px`;
}

function tileHtml(index: number): string {
  const c = byId.get(list[index]!)!;
  const title = [`${c.batch}/${c.stem}`, DECISION_LABEL[c.decision], c.reason ?? '', ...c.flags].filter(Boolean).join(' · ');
  return `<div class="tile ${index === cursor ? 'selected' : ''} d-${c.decision}" data-index="${index}" title="${escapeHtml(title)}">
    <div class="tile-img"><img src="/image/crop/${c.captureId}" loading="lazy" draggable="false"></div>
    <div class="tile-cap"><span class="badge ${c.decision}">${DECISION_LETTER[c.decision]}</span> ${escapeHtml(c.stem)}
      ${c.jamGroup ? '<span class="jam" title="in a jam group">J</span>' : ''}${c.flags.length ? '<span class="warn" title="flagged">⚑</span>' : ''}</div>
  </div>`;
}

function drawGridRows(): void {
  if (!gridScroller || !gridInner) return;
  const top = gridScroller.scrollTop - 300;
  const bottom = gridScroller.scrollTop + gridScroller.clientHeight + 300;
  const html: string[] = [];
  for (const row of rows) {
    if (row.top + row.height < top || row.top > bottom) continue;
    if (row.kind === 'header') {
      html.push(`<div class="grid-row batch-head" style="top:${row.top}px"><b>${escapeHtml(row.batch)}</b> <span class="dim">${escapeHtml(batchSummary(row.batch))}</span></div>`);
    } else {
      const tiles: string[] = [];
      for (let k = 0; k < row.count; k++) tiles.push(tileHtml(row.start + k));
      html.push(`<div class="grid-row tiles" style="top:${row.top}px">${tiles.join('')}</div>`);
    }
  }
  gridInner.innerHTML = html.join('');
}

function filterBar(): string {
  const batches = [...new Set(captures.map((c) => c.batch))];
  const option = (value: string, label: string, selectedValue: string) => `<option value="${escapeHtml(value)}" ${value === selectedValue ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  return `<div class="filters">
    Show <select id="f-decision">${(['all', 'undecided', 'keep', 'reject', 'duplicate', 'needs-review'] as DecisionFilter[])
      .map((d) => option(d, d === 'all' ? 'every decision' : DECISION_LABEL[d]!, filters.decision))
      .join('')}</select>
    in <select id="f-batch">${option('all', 'every batch', filters.batch)}${batches.map((b) => option(b, b, filters.batch)).join('')}</select>
    <label><input type="checkbox" id="f-flagged" ${filters.flagged ? 'checked' : ''}> flagged only</label>
    <span class="dim">· ${list.length} shown${list.length ? ` · ${cursor + 1} selected` : ''}</span>
  </div>`;
}

function setFilters(next: Partial<Filters>): void {
  filters = { ...filters, ...next };
  refilter();
  zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
  render();
  savePlace();
}

function renderGrid(): void {
  const c = current();
  const previousScroll = gridScroller?.isConnected ? gridScroller.scrollTop : null;
  app.innerHTML = `${header(`grid · ${c ? `${escapeHtml(c.batch)}/${escapeHtml(c.stem)}` : 'nothing selected'}`)}${helpText()}${filterBar()}
    <main id="grid"><div id="grid-inner"></div></main>`;
  gridScroller = document.getElementById('grid');
  gridInner = document.getElementById('grid-inner');
  buildRows(gridScroller!.clientWidth);
  if (previousScroll !== null) gridScroller!.scrollTop = previousScroll;
  scrollCursorIntoView();
  drawGridRows();
  gridScroller!.addEventListener('scroll', () => {
    cancelAnimationFrame(gridFrame);
    gridFrame = requestAnimationFrame(drawGridRows);
  });
  gridInner!.addEventListener('click', (e) => {
    const tile = (e.target as HTMLElement).closest<HTMLElement>('.tile');
    if (!tile) return;
    moveCursor(Number(tile.dataset.index));
  });
  gridInner!.addEventListener('dblclick', (e) => {
    const tile = (e.target as HTMLElement).closest<HTMLElement>('.tile');
    if (tile) {
      cursor = Number(tile.dataset.index);
      switchView('loupe');
    }
  });
  // Filters re-render the page, so the keys go back to the grid after a choice.
  (document.getElementById('f-decision') as HTMLSelectElement).addEventListener('change', (e) => setFilters({ decision: (e.target as HTMLSelectElement).value as DecisionFilter }));
  (document.getElementById('f-batch') as HTMLSelectElement).addEventListener('change', (e) => setFilters({ batch: (e.target as HTMLSelectElement).value }));
  (document.getElementById('f-flagged') as HTMLInputElement).addEventListener('change', (e) => setFilters({ flagged: (e.target as HTMLInputElement).checked }));
}

function rowOf(index: number): number {
  return rows.findIndex((r) => r.kind === 'tiles' && index >= r.start && index < r.start + r.count);
}

function scrollCursorIntoView(): void {
  if (!gridScroller) return;
  const r = rows[rowOf(cursor)];
  if (!r) return;
  const view = gridScroller;
  if (r.top < view.scrollTop + HEADER_H) view.scrollTop = Math.max(0, r.top - HEADER_H - 4);
  else if (r.top + r.height > view.scrollTop + view.clientHeight) view.scrollTop = r.top + r.height - view.clientHeight + 4;
}

function moveCursor(index: number): void {
  if (!list.length) return;
  cursor = Math.max(0, Math.min(list.length - 1, index));
  message = '';
  if (currentView === 'grid') {
    scrollCursorIntoView();
    drawGridRows();
    const c = current();
    const head = document.querySelector('header');
    if (head && c) {
      // Refresh the header and filter count without rebuilding the grid.
      const fresh = document.createElement('div');
      fresh.innerHTML = header(`grid · ${escapeHtml(c.batch)}/${escapeHtml(c.stem)}`);
      head.replaceWith(fresh.firstElementChild!);
      document.querySelectorAll<HTMLElement>('.tab').forEach((t) =>
        t.addEventListener('click', (e) => {
          e.preventDefault();
          switchView(t.dataset.view as ViewName);
        })
      );
      const count = document.querySelector('.filters .dim');
      if (count) count.textContent = `· ${list.length} shown · ${cursor + 1} selected`;
    }
  } else {
    render();
  }
  savePlace();
}

function moveVertical(step: 1 | -1): void {
  const r = rowOf(cursor);
  if (r < 0) return;
  const column = cursor - rows[r]!.start;
  for (let k = r + step; k >= 0 && k < rows.length; k += step) {
    const row = rows[k]!;
    if (row.kind !== 'tiles') continue;
    moveCursor(row.start + Math.min(column, row.count - 1));
    return;
  }
}

function nextUndecided(step: 1 | -1): void {
  for (let i = cursor + step; i >= 0 && i < list.length; i += step) {
    if (byId.get(list[i]!)!.decision === 'undecided') return moveCursor(i);
  }
  message = step > 0 ? 'No undecided capture after this one in the list.' : 'No undecided capture before this one in the list.';
  render();
}

// ---- Loupe view ----

function renderLoupe(): void {
  const c = current();
  const head = header(`loupe · ${list.length ? `${cursor + 1} of ${list.length}` : 'empty'}${filters.decision !== 'all' || filters.batch !== 'all' || filters.flagged ? ' (filtered)' : ''}`);
  if (!c) {
    app.innerHTML = `${head}${helpText()}<main class="empty">Nothing matches the filter.</main>`;
    return;
  }
  const dup = c.decision === 'duplicate' ? ` of ${escapeHtml(nameOf(c.duplicateOf))}` : '';
  app.innerHTML = `${head}${helpText()}
    <main class="loupe">${viewportHtml(c.captureId)}</main>
    <div class="caption loupe-cap">
      <b>${escapeHtml(c.stem)}</b> <span class="dim">${escapeHtml(c.batch)}</span>
      <span class="badge ${c.decision}">${DECISION_LABEL[c.decision]}${dup}${c.reason ? ` · ${escapeHtml(c.reason)}` : ''}</span>
      ${c.jamGroup ? '<span class="jam">in a jam group</span>' : ''}
      ${c.flags.length ? `<span class="warn">⚑ ${escapeHtml(c.flags.join(', '))}</span>` : ''}
      <span class="dim">${c.sharpness !== null ? `sharpness ${Math.round(c.sharpness)}` : ''}${c.meanLuma !== null ? ` · brightness ${Math.round(c.meanLuma)}` : ''}</span>
    </div>`;
  bindViewports();
  layout();
  const ahead = [list[cursor], list[cursor + 1], list[cursor - 1]].filter((x): x is string => Boolean(x));
  loadReviewImages(ahead);
}

// ---- Overlays: reject reason, duplicate picker ----

function renderOverlay(): void {
  document.getElementById('overlay')?.remove();
  if (!overlay) return;
  const box = document.createElement('div');
  box.id = 'overlay';
  if (overlay.kind === 'reason') {
    const c = byId.get(overlay.captureId)!;
    box.innerHTML = `<div class="dialog"><b>Reject ${escapeHtml(c.stem)}: reason?</b>
      ${REJECT_REASONS.map((r, i) => `<div><span class="key">${i + 1}</span> ${escapeHtml(r)}</div>`).join('')}
      <div class="dim">Enter: no reason · Esc: cancel</div></div>`;
  } else {
    const c = byId.get(overlay.captureId)!;
    const o = overlay;
    box.innerHTML = `<div class="dialog wide"><b>${escapeHtml(c.stem)} is a duplicate of…</b> <span class="dim">← → choose · Enter confirm · Esc cancel</span>
      <div class="picker">${o.options
        .map((id, i) => {
          const n = byId.get(id)!;
          return `<div class="tile ${i === o.index ? 'selected' : ''}" data-pick="${i}">
            <div class="tile-img"><img src="/image/crop/${id}" draggable="false"></div>
            <div class="tile-cap"><span class="badge ${n.decision}">${DECISION_LETTER[n.decision]}</span> ${escapeHtml(n.stem)}</div></div>`;
        })
        .join('')}</div></div>`;
  }
  document.body.appendChild(box);
  box.querySelectorAll<HTMLElement>('[data-pick]').forEach((el) =>
    el.addEventListener('click', () => {
      if (overlay?.kind === 'picker') {
        overlay.index = Number(el.dataset.pick);
        confirmPicker();
      }
    })
  );
}

function confirmPicker(): void {
  if (overlay?.kind !== 'picker') return;
  const target = overlay.options[overlay.index];
  const id = overlay.captureId;
  overlay = null;
  renderOverlay();
  if (target) void act('/api/decide', { captureId: id, decision: 'duplicate', duplicateOf: target }, { advance: true });
}

/** Neighbors that could be the kept copy: up to 4 either side in sequence, not rejected or duplicate. */
function neighborOptions(c: CaptureSummary): string[] {
  const i = captures.findIndex((x) => x.captureId === c.captureId);
  const near = [...captures.slice(Math.max(0, i - 4), i), ...captures.slice(i + 1, i + 5)];
  return near.filter((x) => x.decision !== 'reject' && x.decision !== 'duplicate').map((x) => x.captureId);
}

// ---- Orient (calibration) ----

async function loadCalibration(): Promise<void> {
  const res = await fetch('/api/orientation-calibration');
  const data = (await res.json()) as { items?: CalibrationItem[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  calibration = data.items ?? [];
  calibIndex = Math.min(calibIndex, Math.max(0, calibration.length - 1));
}

const calibItem = () => calibration[calibIndex];
const orientedUrl = (id: string, o: Orientation, size: number) => `/image/oriented/${encodeURIComponent(id)}?o=${o}&s=${size}`;
const savedOrientation = (c: CalibrationItem): Orientation => (c.confirmed && c.orientation ? c.orientation : 1);
const shownOrientation = (c: CalibrationItem): Orientation => drafts.get(c.captureId) ?? savedOrientation(c);

/** The slides an action applies to: every picked slide, or else the current one. */
function targets(): CalibrationItem[] {
  if (picked.size) return calibration.filter((c) => picked.has(c.captureId));
  const c = calibItem();
  return c ? [c] : [];
}

/**
 * After moving on: turns made on slides that are no longer picked are saved, never dropped
 * (as one action, so one Z undoes them). Esc is the way to discard turns.
 */
function resetDraft(): void {
  const changes = [...drafts]
    .filter(([id]) => !picked.has(id))
    .map(([id, o]) => ({ item: calibration.find((c) => c.captureId === id), o }))
    .filter((x): x is { item: CalibrationItem; o: Orientation } => Boolean(x.item))
    .filter(({ item, o }) => !(item.confirmed && !item.unclear && item.orientation === o));
  for (const [id] of [...drafts]) if (!picked.has(id)) drafts.delete(id);
  if (!changes.length) return;
  void (async () => {
    while (busy) await new Promise((r) => setTimeout(r, 50));
    const label = changes.length === 1 ? 'Orientation calibration' : `Orientation calibration (${changes.length} slides)`;
    await act('/api/settings', {
      changes: changes.map(({ item, o }) => ({ captureId: item.captureId, patch: { orientation: o, orientationConfirmed: true, orientationUnclear: false } })),
      label
    });
    if (message) {
      // The save failed: put the turns back so nothing is lost.
      for (const { item, o } of changes) if (!drafts.has(item.captureId)) drafts.set(item.captureId, o);
      render();
    }
  })();
}

/** End the selection; its turns are saved by the resetDraft() that follows. */
function clearPicked(): void {
  picked.clear();
}

/** Esc: forget the selection and every unsaved turn. */
function discardPending(): void {
  picked.clear();
  drafts.clear();
}

function labelText(c: CalibrationItem): string {
  if (c.unclear) return "can't tell";
  if (c.confirmed && c.orientation) return describeOrientation(c.orientation);
  return 'unlabeled';
}

function renderOrient(): void {
  const done = calibration.filter((c) => c.confirmed).length;
  const unclear = calibration.filter((c) => c.unclear).length;
  const c = calibItem();
  const tiles = calibration
    .map((x, i) => {
      const pending = drafts.has(x.captureId) && drafts.get(x.captureId) !== savedOrientation(x);
      const cls = [i === calibIndex ? 'selected' : '', picked.has(x.captureId) ? 'picked' : '', x.unclear ? 'unclear' : x.confirmed ? 'labeled' : '', pending ? 'pending' : '']
        .filter(Boolean)
        .join(' ');
      return `<div class="otile ${cls}" data-i="${i}" title="${escapeHtml(`${x.batch}/${x.stem} — ${labelText(x)}`)}">
        <img loading="lazy" src="${orientedUrl(x.captureId, shownOrientation(x), 160)}"><span>${x.unclear ? '?' : x.confirmed ? '✓' : ''}</span></div>`;
    })
    .join('');
  const shown = c ? shownOrientation(c) : 1;
  const changed = c && (!c.confirmed || c.unclear || savedOrientation(c) !== shown);
  const pick = picked.size
    ? `<span class="picked-count">${picked.size} picked: turns and Enter apply to all of them · Esc discards unsaved turns</span>`
    : '<span class="dim">⇧-click a range or ⌘-click slides to turn several at once</span>';
  app.innerHTML = `${header(`Orientation calibration · ${done}/${calibration.length} labeled${unclear ? ` (${unclear} can't tell)` : ''}`)}${helpText()}
    <main class="orient">
      <section class="ostage">${
        c
          ? `<div class="obig"><img src="${orientedUrl(c.captureId, shown, 1000)}"></div>
             <div class="loupe-cap"><b>${escapeHtml(c.batch)}/${escapeHtml(c.stem)}</b>
               <span>shown: <b>${describeOrientation(shown)}</b>${changed ? ' <span class="warn">(not saved: Enter)</span>' : ''}</span>
               <span class="dim">saved: ${labelText(c)}</span> <span class="dim">${calibIndex + 1} of ${calibration.length}</span><br>${pick}</div>`
          : '<div class="dim" style="padding:40px">No calibration sample.</div>'
      }</section>
      <section class="ogrid" id="ogrid">${tiles}</section>
    </main>`;
  document.querySelectorAll<HTMLElement>('.otile').forEach((t) =>
    t.addEventListener('click', (e) => {
      const i = Number(t.dataset.i);
      const id = calibration[i]!.captureId;
      if (e.shiftKey) {
        if (!picked.size && calibItem()) picked.add(calibItem()!.captureId);
        const [lo, hi] = [Math.min(pickAnchor, i), Math.max(pickAnchor, i)];
        for (let k = lo; k <= hi; k++) picked.add(calibration[k]!.captureId);
      } else if (e.metaKey || e.ctrlKey) {
        if (!picked.size && calibItem() && calibIndex !== i) picked.add(calibItem()!.captureId);
        if (picked.has(id)) {
          picked.delete(id);
          drafts.delete(id);
        } else picked.add(id);
        pickAnchor = i;
      } else {
        clearPicked();
        pickAnchor = i;
      }
      calibIndex = i;
      resetDraft();
      render();
    })
  );
  document.querySelector('.otile.selected')?.scrollIntoView({ block: 'nearest' });
}

function nextUnlabeled(direction: 1 | -1, from = calibIndex): number | null {
  for (let step = 1; step <= calibration.length; step++) {
    const i = (from + direction * step + calibration.length) % calibration.length;
    if (!calibration[i]!.confirmed) return i;
  }
  return null;
}

/** Save a label for every target slide as one action (one undo), then go to the next unlabeled slide. */
async function saveLabels(patchFor: (c: CalibrationItem) => Record<string, unknown>, advance: boolean): Promise<void> {
  const list = targets();
  if (!list.length) return;
  const last = Math.max(...list.map((c) => calibration.indexOf(c)));
  const label = list.length === 1 ? 'Orientation calibration' : `Orientation calibration (${list.length} slides)`;
  await act('/api/settings', { changes: list.map((c) => ({ captureId: c.captureId, patch: patchFor(c) })), label });
  if (message) return; // the save failed: keep the selection and the unsaved turns
  for (const c of list) drafts.delete(c.captureId);
  clearPicked();
  if (advance) {
    const next = nextUnlabeled(1, last);
    if (next !== null) calibIndex = next;
    else message = 'Every calibration slide is labeled.';
  }
  pickAnchor = calibIndex;
  render();
}

function orientKey(key: string): boolean {
  const n = calibration.length;
  const turnAll = (f: (o: Orientation) => Orientation) => {
    for (const c of targets()) drafts.set(c.captureId, f(shownOrientation(c)));
  };
  switch (key) {
    case 'r':
      turnAll((o) => turn(o, 90));
      break;
    case 'R':
      turnAll((o) => turn(o, -90));
      break;
    case '2':
      turnAll((o) => turn(o, 180));
      break;
    case 'm':
    case 'M':
      turnAll(mirrorShown);
      break;
    case '1':
      turnAll(() => 1);
      break;
    case 'Enter':
      void saveLabels((c) => ({ orientation: shownOrientation(c), orientationConfirmed: true, orientationUnclear: false }), true);
      return true;
    case '?':
      void saveLabels(() => ({ orientation: null, orientationConfirmed: true, orientationUnclear: true }), true);
      return true;
    case '0':
      void saveLabels(() => ({ orientation: null, orientationConfirmed: false, orientationUnclear: false }), false);
      return true;
    case 'Escape':
      discardPending();
      break;
    case 'ArrowRight':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'ArrowUp': {
      if (!n) return true;
      const cols = Math.max(1, Math.floor((document.getElementById('ogrid')?.clientWidth ?? 600) / 104));
      const delta = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : key === 'ArrowDown' ? cols : -cols;
      calibIndex = Math.min(n - 1, Math.max(0, calibIndex + delta));
      if (!picked.size) pickAnchor = calibIndex;
      resetDraft();
      break;
    }
    case '[':
    case ']': {
      const next = nextUnlabeled(key === ']' ? 1 : -1);
      if (next !== null) calibIndex = next;
      if (!picked.size) pickAnchor = calibIndex;
      resetDraft();
      break;
    }
    case 'k': case 'K': case 'x': case 'X': case 'd': case 'D': case 'e': case 'E': case ' ': case '+': case '=': case '-': case '_': case 'a': case 'A':
      return true; // decisions, rescans and zoom don't apply here
    default:
      return false;
  }
  render();
  return true;
}

// ---- Actions ----

function applyState(state: ServerState, focus?: string[]): void {
  const previous = group();
  const anchor = previous?.members[selected]?.captureId;
  const anchors = [...(focus ?? []), anchor, previous?.id].filter((x): x is string => Boolean(x));
  groups = state.groups;
  rescans = state.rescans ?? [];
  runGroupIds = new Set(state.runGroupIds ?? []);
  undoState = state.undo;
  progress = state.progress;
  applyUpdates(state.updates);
  const shown = shownGroups();
  const found = anchors.map((id) => shown.findIndex((g) => g.members.some((m) => m.captureId === id))).find((i) => i >= 0);
  if (found !== undefined) {
    groupIndex = found;
    const g = shown[found]!;
    const memberIndex = g.members.findIndex((m) => anchors.includes(m.captureId));
    if (focus?.length || previous?.id !== g.id) selected = Math.max(0, memberIndex);
  } else {
    groupIndex = Math.min(groupIndex, Math.max(0, shown.length - 1));
  }
}

async function act(pathname: string, body: unknown, options: { advance?: boolean; focusChanged?: boolean } = {}): Promise<void> {
  if (busy) return;
  busy = true;
  message = '';
  render();
  try {
    let reply = await api(pathname, body);
    if (reply.error && reply.dependents) {
      const names = reply.dependents.map((id) => nameOf(id)).join(', ');
      if (!window.confirm(`This capture is the keeper for ${names}.\n\nOK: those go to Needs Review.\nCancel: change nothing.`)) {
        busy = false;
        message = 'Nothing changed.';
        render();
        return;
      }
      reply = await api(pathname, { ...(body as object), dependents: 'needs-review' });
    }
    const wasGroup = groupIndex;
    if (reply.settingsChanged?.length && calibration.length) {
      const focusId = currentView === 'orient' && options.focusChanged ? reply.settingsChanged[0] : undefined;
      await loadCalibration();
      if (focusId) calibIndex = Math.max(0, calibration.findIndex((c) => c.captureId === focusId));
    }
    if (reply.settingsChanged?.length) await processChanged(reply.settingsChanged, Boolean(options.focusChanged) && currentView === 'process');
    applyState(reply, options.focusChanged && currentView === 'duplicates' ? reply.changed : undefined);
    const note = (reply as { message?: unknown }).message;
    if (typeof note === 'string') message = note;
    if (pathname === '/api/undo' || pathname === '/api/redo') message = reply.kind ? `${reply.kind === 'undo' ? 'Undone' : 'Redone'}.` : `Nothing to ${pathname.slice(5)}.`;
    busy = false;
    if (currentView === 'orient' || currentView === 'process') {
      render();
      return;
    }
    if (currentView === 'duplicates') {
      if (options.advance && group()?.resolved) {
        const next = nextUnresolved(1);
        if (next !== null && next !== groupIndex) return goToGroup(next);
        if (next === null && dupMode === 'jam') message = 'All jam groups are resolved.';
      }
      if (wasGroup !== groupIndex) zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
      render();
      return;
    }
    // Grid and Loupe: after undo/redo, go to what changed; after a decision, move on.
    if (options.focusChanged && reply.changed?.length) {
      const i = list.findIndex((id) => reply.changed!.includes(id));
      if (i >= 0) cursor = i;
    } else if (options.advance && cursor < list.length - 1) {
      cursor++;
    }
    render();
    savePlace();
  } catch (error) {
    busy = false;
    message = error instanceof Error ? error.message : String(error);
    render();
  }
}

/** The capture a decision applies to: the selected panel (Duplicates) or the cursor (Grid, Loupe). */
function target(): CaptureSummary | GroupMember | undefined {
  return currentView === 'duplicates' ? group()?.members[selected] : current();
}

function decide(decision: string): void {
  const t = target();
  if (!t) return;
  if (decision === 'duplicate') {
    const jamGroup = currentView === 'duplicates' ? group() : groups.find((g) => g.id === (t as CaptureSummary).jamGroup);
    if (jamGroup) {
      const keeper = keeperOf(jamGroup);
      if (keeper === t.captureId) {
        message = `${t.stem} is its jam group's keeper (★); choose another capture.`;
        render();
        return;
      }
      void act('/api/decide', { captureId: t.captureId, decision, duplicateOf: keeper }, { advance: true });
      return;
    }
    const options = neighborOptions(t as CaptureSummary);
    if (!options.length) {
      message = 'No neighbor that could be the kept copy.';
      render();
      return;
    }
    overlay = { kind: 'picker', captureId: t.captureId, options, index: 0 };
    renderOverlay();
    return;
  }
  void act('/api/decide', { captureId: t.captureId, decision }, { advance: decision !== 'undecided' });
}

function bulkDecideBatch(decision: 'keep' | 'reject'): void {
  const c = current();
  if (!c) return;
  const ids = captures.filter((x) => x.batch === c.batch && x.decision === 'undecided').map((x) => x.captureId);
  if (!ids.length) {
    message = `Nothing undecided in ${c.batch}.`;
    render();
    return;
  }
  const verb = decision === 'keep' ? 'Keep' : 'Reject';
  if (!window.confirm(`${verb} all ${ids.length} undecided captures in ${c.batch}?\n\nCaptures already decided are not changed. One Z undoes it.`)) return;
  void act('/api/decide-many', { captureIds: ids, decision, label: `${verb.toLowerCase()} every undecided capture in ${c.batch}` });
}

/** Accept the suggested keeper in every rescan group that is part of a run scanned twice: one action, one Z. */
function acceptRuns(): void {
  const n = runGroupIds.size;
  if (!n) {
    message = 'No run groups left to accept.';
    render();
    return;
  }
  if (
    !window.confirm(
      `Accept the suggested keeper (★) in ${n} rescan groups from runs of slides scanned twice?\n\n` +
        `In each, the other capture becomes a Duplicate of the keeper. Groups outside runs, larger groups, weaker matches ` +
        `and anything Rejected or Needs Review are left for you. One Z undoes it.`
    )
  )
    return;
  void act('/api/accept-runs', { expected: n });
}

// ---- Keys ----

function overlayKey(e: KeyboardEvent): void {
  e.preventDefault();
  if (e.key === 'Escape') {
    overlay = null;
    renderOverlay();
    return;
  }
  if (overlay?.kind === 'reason') {
    const id = overlay.captureId;
    const n = Number(e.key);
    if (n >= 1 && n <= REJECT_REASONS.length) {
      overlay = null;
      renderOverlay();
      void act('/api/decide', { captureId: id, decision: 'reject', reason: REJECT_REASONS[n - 1] }, { advance: true });
    } else if (e.key === 'Enter') {
      overlay = null;
      renderOverlay();
      void act('/api/decide', { captureId: id, decision: 'reject' }, { advance: true });
    }
    return;
  }
  if (overlay?.kind === 'picker') {
    if (e.key === 'ArrowRight') overlay.index = Math.min(overlay.options.length - 1, overlay.index + 1);
    else if (e.key === 'ArrowLeft') overlay.index = Math.max(0, overlay.index - 1);
    else if (e.key === 'Enter') return confirmPicker();
    renderOverlay();
  }
}

function duplicatesKey(key: string): boolean {
  const g = group();
  if (!g) return false;
  switch (key) {
    case 'ArrowRight':
      selected = Math.min(g.members.length - 1, selected + 1);
      render();
      return true;
    case 'ArrowLeft':
      selected = Math.max(0, selected - 1);
      render();
      return true;
    case ']':
    case 'ArrowDown':
      goToGroup(groupIndex + 1);
      return true;
    case '[':
    case 'ArrowUp':
      goToGroup(groupIndex - 1);
      return true;
    case '}':
    case '{': {
      const i = nextUnresolved(key === '}' ? 1 : -1);
      if (i === null) {
        message = dupMode === 'jam' ? 'All jam groups are resolved.' : 'No rescans left to decide.';
        render();
      } else goToGroup(i);
      return true;
    }
    case '1':
    case '2':
    case '3':
    case '4': {
      const slot = visibleMembers(g)[Number(key) - 1];
      if (slot) void act('/api/keeper', { members: g.members.map((x) => x.captureId), keeperId: slot.member.captureId }, { advance: true });
      return true;
    }
    case 'ShiftEnter':
      if (dupMode !== 'rescan') return false;
      acceptRuns();
      return true;
    case 'Enter':
      void act('/api/keeper', { members: g.members.map((x) => x.captureId), keeperId: g.members[selected]!.captureId }, { advance: true });
      return true;
    case 'n':
    case 'N': {
      const m = g.members[selected]!;
      if (window.confirm(`${m.stem} is not the same slide as the other ${g.members.length - 1} capture(s) in this group?`)) {
        void act('/api/separate', { captureId: m.captureId, others: g.members.filter((x) => x !== m).map((x) => x.captureId) });
      }
      return true;
    }
    case 'b':
    case 'B':
      if (dupMode === 'rescan') {
        void act('/api/keep-both', { members: g.members.map((x) => x.captureId) });
        return true;
      }
      return false;
    case 'Tab':
      flicker = !flicker;
      render();
      return true;
    case 'f':
    case 'F':
      zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
      layout();
      return true;
  }
  return false;
}

function listKey(key: string): boolean {
  switch (key) {
    case 'ArrowRight':
      moveCursor(cursor + 1);
      return true;
    case 'ArrowLeft':
      moveCursor(cursor - 1);
      return true;
    case 'ArrowDown':
      if (currentView === 'grid') moveVertical(1);
      else moveCursor(cursor + 1);
      return true;
    case 'ArrowUp':
      if (currentView === 'grid') moveVertical(-1);
      else moveCursor(cursor - 1);
      return true;
    case 'Home':
      moveCursor(0);
      return true;
    case 'End':
      moveCursor(list.length - 1);
      return true;
    case ']':
      nextUndecided(1);
      return true;
    case '[':
      nextUndecided(-1);
      return true;
    case ' ':
      switchView(currentView === 'grid' ? 'loupe' : 'grid');
      return true;
    case 'X': {
      const c = current();
      if (c) {
        overlay = { kind: 'reason', captureId: c.captureId };
        renderOverlay();
      }
      return true;
    }
    case 'x':
      decide('reject');
      return true;
    case 'K':
      bulkDecideBatch('keep');
      return true;
    case 'ShiftBackspace':
      bulkDecideBatch('reject');
      return true;
    case 'u':
    case 'U':
      setFilters({ decision: filters.decision === 'undecided' ? 'all' : 'undecided' });
      return true;
    case 'f':
    case 'F':
      if (currentView === 'grid') setFilters({ flagged: !filters.flagged });
      else {
        zoomView = { zoom: 1, cx: 0.5, cy: 0.5 };
        layout();
      }
      return true;
  }
  return false;
}

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target instanceof HTMLElement ? e.target : null;
  if (el?.closest('select, input')) {
    if (e.key === 'Escape') el.blur();
    return;
  }
  if (overlay) return overlayKey(e);
  if (currentView === 'process' && processKey(e)) {
    e.preventDefault();
    return;
  }
  const key = e.key === 'Enter' && e.shiftKey ? 'ShiftEnter' : e.key === 'Backspace' && e.shiftKey ? 'ShiftBackspace' : e.key;
  let handled = currentView === 'process' ? false : currentView === 'orient' ? orientKey(key) : currentView === 'duplicates' ? duplicatesKey(key) : listKey(key);
  if (!handled) {
    handled = true;
    switch (key) {
      case 'k':
      case 'K':
        decide('keep');
        break;
      case 'x':
      case 'X':
        decide('reject');
        break;
      case 'd':
      case 'D':
        decide('duplicate');
        break;
      case '?':
        decide('needs-review');
        break;
      case '0':
        decide('undecided');
        break;
      case 'z':
        void act('/api/undo', {}, { focusChanged: true });
        break;
      case 'Z':
        void act('/api/redo', {}, { focusChanged: true });
        break;
      case 'j':
      case 'J':
        if (currentView === 'duplicates' && dupMode === 'jam') break;
        setDupMode('jam');
        break;
      case 'e':
      case 'E':
        setDupMode('rescan');
        break;
      case 'g':
      case 'G':
        switchView('grid');
        break;
      case 'o':
      case 'O':
        switchView('orient');
        break;
      case 'p':
      case 'P':
        switchView('process');
        break;
      case ' ':
        if (currentView === 'duplicates') {
          const m = group()?.members[selected];
          if (m) {
            if (!list.includes(m.captureId)) {
              filters = { decision: 'all', batch: 'all', flagged: false };
              refilter(m.captureId);
            } else cursor = list.indexOf(m.captureId);
          }
          switchView('loupe');
        }
        break;
      case '+':
      case '=':
        zoomCenter(1.5);
        break;
      case '-':
      case '_':
        zoomCenter(1 / 1.5);
        break;
      case 'a':
      case 'A':
        actualPixels();
        break;
      case 'r':
      case 'R':
        rotated = !rotated;
        localStorage.setItem('slidescan-rotate-180', rotated ? '1' : '0');
        render();
        break;
      case 'h':
      case 'H':
        showHelp = !showHelp;
        render();
        break;
      default:
        handled = false;
    }
  }
  if (handled) e.preventDefault();
});

window.addEventListener('resize', () => {
  if (currentView === 'grid' && gridScroller) {
    buildRows(gridScroller.clientWidth);
    drawGridRows();
  } else if (currentView !== 'orient') layout();
});

async function start(): Promise<void> {
  try {
    const [state, all] = await Promise.all([api('/api/state'), api('/api/captures')]);
    setCaptures(all.captures ?? []);
    applyState(state);
    const resume = state.resume;
    const saved = resume?.filters as Partial<Filters> | null | undefined;
    if (saved && typeof saved === 'object') filters = { ...filters, ...saved };
    refilter(resume?.last_capture_id ?? undefined);
    const view = resume?.last_view;
    if (view === 'grid' || view === 'loupe') currentView = view;
    else if (view === 'process') {
      currentView = 'duplicates';
      showHelp = true;
      switchView('process');
      return;
    }
    else {
      const resumeId = resume?.last_capture_id;
      const resumeIndex = resumeId ? groups.findIndex((g) => g.members.some((m) => m.captureId === resumeId)) : -1;
      groupIndex = resumeIndex >= 0 ? resumeIndex : Math.max(0, groups.findIndex((g) => !g.resolved));
    }
    showHelp = true;
    render();
  } catch (error) {
    app.textContent = `Could not load: ${error instanceof Error ? error.message : String(error)}`;
  }
}

initProcess({
  act: (pathname, body) => act(pathname, body),
  render: () => render(),
  header: (title) => header(title),
  help: () => helpText(),
  setMessage: (text) => {
    message = text;
  },
  isBusy: () => busy
});

void start();
