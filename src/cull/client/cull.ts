// SlideScan culling screen: Grid, Loupe and Full screen over the processed slides.

import { mirrorShown, orientationOps, relativeOrientation, turn, type Orientation } from '../../process/orientation.js';

type Status = 'unreviewed' | 'keep' | 'discard' | 'pending';
type Op = 'keep' | 'discard' | 'unreviewed' | 'tone' | 'cleanup';
type View = 'grid' | 'loupe';
type Show = 'all' | 'notDiscarded' | 'unreviewed' | 'keep' | 'discard' | 'pending' | 'tone' | 'cleanup' | 'reoriented' | 'staged' | 'unstaged';
type StagedState = 'staged' | 'gone';
type ImportGroup = 'keep' | 'tone' | 'restoration' | 'both';
const GROUPS: ImportGroup[] = ['keep', 'tone', 'restoration', 'both'];
interface StagePreview {
  rootId: string;
  rootPath: string;
  total: number;
  groups: Record<ImportGroup, number>;
  alreadyStaged: number;
  gone: Array<{ captureId: string; name: string }>;
  skipped: Array<{ captureId: string; name: string; reason: string }>;
}
interface StageJob {
  running: boolean;
  group: ImportGroup | null;
  done: number;
  total: number;
  runs: Array<{ group: ImportGroup; slides: number; counts: Record<string, number>; manifest: string | null; report: string; problems: Array<{ name: string; action: string; detail: string | null }> }>;
  skipped: StagePreview['skipped'];
  error: string | null;
}
type OrientOp = 'cw' | 'ccw' | 'half' | 'mirror';

interface Item {
  captureId: string;
  status: Status;
  tone: boolean;
  cleanup: boolean;
  batch: string;
  stem: string;
  sequence: number | null;
  outputSha: string;
  width: number;
  height: number;
  /** What it will be rendered in, and what its processed JPEG was rendered in. */
  orientation: Orientation;
  renderedOrientation: Orientation;
}
interface StateChange {
  captureId: string;
  status: Status;
  tone: boolean;
  cleanup: boolean;
}
interface Reply {
  changed: StateChange[];
  oriented: Array<{ captureId: string; orientation: Orientation }>;
  kind: 'do' | 'undo' | 'redo' | null;
  undo: { canUndo: boolean; canRedo: boolean };
}

const SHOW_LABEL: Record<Show, string> = {
  all: 'All',
  notDiscarded: 'Not discarded',
  unreviewed: 'Not reviewed',
  keep: 'Keep',
  discard: 'Discard',
  pending: 'Pending (any)',
  tone: 'Pending: tone',
  cleanup: 'Pending: cleanup',
  reoriented: 'Orientation changed',
  staged: 'Staged for import',
  unstaged: 'Not staged (keep or pending)'
};
const SIZES = [140, 190, 250, 330, 440];
const ZOOMS = [0.125, 0.25, 0.5, 1, 2];

// ---- State ----
let items: Item[] = [];
const byId = new Map<string, Item>();
let list: string[] = [];
let cursor = 0;
let anchor = 0;
let selected = new Set<string>();
let view: View = 'grid';
let show: Show = 'all';
let batch = 'all';
let sizeIndex = 2;
let helpOpen = true;
let undoState = { canUndo: false, canRedo: false };
let message = '';
let showOriginal = false;
/** Full screen: the browser's own when it allows it; otherwise the window, without header and footer. */
let immersive = false;
/** Loupe zoom: null = fit; otherwise scale of the full-size image. Pan offset in screen pixels. */
let zoom: number | null = null;
let pan = { x: 0, y: 0 };
/** Staging: null when this screen can't stage. Which slides' ARWs are in the import root. */
let staging: { rootId: string; rootPath: string } | null = null;
let stageStates: Record<string, StagedState> = {};
/** The Stage dialog, while it's open. */
let dialog: { kind: 'preview'; ids: string[]; preview: StagePreview } | { kind: 'job'; job: StageJob } | { kind: 'manifests'; dir: string; manifests: ManifestFile[] } | null = null;
interface ManifestFile {
  path: string;
  name: string;
  group: ImportGroup;
  writtenAt: string;
  slides: number | null;
  batches: string[];
}

const app = document.getElementById('app')!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fmt = (n: number) => n.toLocaleString('en-US');

async function api<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** The turn from the processed JPEG to the orientation now chosen (1: none). */
const delta = (it: Item): Orientation => relativeOrientation(it.renderedOrientation, it.orientation);
const reoriented = (it: Item) => it.orientation !== it.renderedOrientation;
const img = (it: Item, kind: 'tile' | 'screen' | 'full' | 'original') => {
  const d = kind === 'original' ? 1 : delta(it);
  return `/cull/img/${encodeURIComponent(it.captureId)}/${kind}?v=${it.outputSha}${d === 1 ? '' : `&d=${d}`}`;
};
/** Size as shown: a quarter turn swaps width and height. */
const shownSize = (it: Item) => (orientationOps(delta(it)).rotate % 180 ? { w: it.height, h: it.width } : { w: it.width, h: it.height });
const current = (): Item | undefined => (list.length ? byId.get(list[cursor]!) : undefined);

function matches(it: Item): boolean {
  if (batch !== 'all' && it.batch !== batch) return false;
  switch (show) {
    case 'all':
      return true;
    case 'tone':
      return it.status === 'pending' && it.tone;
    case 'cleanup':
      return it.status === 'pending' && it.cleanup;
    case 'reoriented':
      return reoriented(it);
    case 'notDiscarded':
      return it.status !== 'discard';
    case 'staged':
      return stageStates[it.captureId] === 'staged';
    case 'unstaged':
      return inGroup(it) && stageStates[it.captureId] !== 'staged';
    default:
      return it.status === show;
  }
}

/** Recompute the list: only when a filter changes, so marking a slide never moves the cursor. */
function refilter(keep?: string): void {
  const prev = keep ?? list[cursor];
  list = items.filter(matches).map((x) => x.captureId);
  const at = prev ? list.indexOf(prev) : -1;
  if (at >= 0) cursor = at;
  else {
    // Nearest slide in scan order to where we were.
    const seq = prev ? items.findIndex((x) => x.captureId === prev) : 0;
    const next = items.findIndex((x, i) => i >= seq && matches(x));
    cursor = next >= 0 ? list.indexOf(items[next]!.captureId) : Math.max(0, list.length - 1);
  }
  anchor = cursor;
  selected = new Set(list.length ? [list[cursor]!] : []);
}

function counts() {
  const c = { total: items.length, reviewed: 0, unreviewed: 0, keep: 0, discard: 0, pending: 0, tone: 0, cleanup: 0, reoriented: 0 };
  for (const it of items) {
    if (reoriented(it)) c.reoriented++;
    c[it.status]++;
    if (it.status !== 'unreviewed') c.reviewed++;
    if (it.status === 'pending') {
      if (it.tone) c.tone++;
      if (it.cleanup) c.cleanup++;
    }
  }
  return c;
}

/** In an import group: keep, or pending with tone or cleanup. */
const inGroup = (it: Item) => it.status === 'keep' || (it.status === 'pending' && (it.tone || it.cleanup));

function stagedBadge(it: Item): string {
  const st = stageStates[it.captureId];
  if (st === 'staged') return '<span class="badge staged" title="Staged: its ARW is in the import root">S</span>';
  if (st === 'gone') return '<span class="badge staged gone" title="Staged before, but its ARW is gone from the import root (trashed in Tedography?)">S?</span>';
  return '';
}

function badge(it: Item): string {
  const turned = (reoriented(it) ? '<span class="badge orient" title="Orientation changed: render again (process-render)">⟳</span>' : '') + stagedBadge(it);
  if (it.status === 'keep') return `<span class="badge keep">K</span>${turned}`;
  if (it.status === 'discard') return `<span class="badge discard">X</span>${turned}`;
  if (it.status === 'pending') return `<span class="badge pending">${it.tone ? 'T' : ''}${it.cleanup ? 'C' : ''}</span>${turned}`;
  return turned;
}

function stateText(it: Item): string {
  if (it.status === 'keep') return 'Keep for import';
  if (it.status === 'discard') return 'Discard';
  if (it.status === 'pending') return `Pending: ${[it.tone ? 'tone' : '', it.cleanup ? 'cleanup' : ''].filter(Boolean).join(' + ')}`;
  return 'Not reviewed';
}

const orientText = (it: Item) =>
  (reoriented(it) ? ' · orientation changed (not yet rendered)' : '') +
  (stageStates[it.captureId] === 'staged' ? ' · staged for import' : stageStates[it.captureId] === 'gone' ? ' · staged before, now gone from the import root' : '');

/** What the Stage button would stage: the selection in the grid, the slide shown in the loupe. */
const stageTargets = (): string[] => (view === 'grid' && selected.size ? list.filter((id) => selected.has(id)) : list.length ? [list[cursor]!] : []);

// ---- Rendering ----

function header(): string {
  const c = counts();
  const batches = [...new Set(items.map((x) => x.batch))];
  const pct = c.total ? Math.round((c.reviewed / c.total) * 100) : 0;
  return `<header>
    <b>Cull</b>
    <span class="progress"><span class="bar" style="width:${pct}%"></span></span>
    <span>${fmt(c.reviewed)} of ${fmt(c.total)} reviewed</span>
    <span class="chips">
      <span class="chip keep">Keep ${fmt(c.keep)}</span>
      <span class="chip discard">Discard ${fmt(c.discard)}</span>
      <span class="chip pending">Pending ${fmt(c.pending)} <small>(tone ${fmt(c.tone)} · cleanup ${fmt(c.cleanup)})</small></span>
      <span class="chip">Not reviewed ${fmt(c.unreviewed)}</span>
      ${c.reoriented ? `<span class="chip orient" title="Orientation changed; process-render makes their JPEGs again">⟳ To render ${fmt(c.reoriented)}</span>` : ''}
    </span>
    <span class="spacer"></span>
    <label>Show <select id="f-show">${(Object.keys(SHOW_LABEL) as Show[]).map((s) => `<option value="${s}" ${s === show ? 'selected' : ''}>${SHOW_LABEL[s]}</option>`).join('')}</select></label>
    <label>Batch <select id="f-batch"><option value="all">All batches</option>${batches.map((b) => `<option ${b === batch ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></label>
    ${staging ? `<button id="stage" title="Copy the ARWs of the ${view === 'grid' ? 'selected slides' : 'slide shown'} into ${esc(staging.rootPath)} and write import manifests">Stage ${fmt(stageTargets().length)} for import…</button><button id="manifests" title="The import manifests staging has written, newest first">Manifests</button>` : ''}
    <span class="tabs"><a href="#" data-view="grid" class="${view === 'grid' ? 'on' : ''}">Grid <i>G</i></a><a href="#" data-view="loupe" class="${view === 'loupe' ? 'on' : ''}">Loupe <i>Space</i></a><a href="#" data-full="1">Full screen <i>F</i></a></span>
  </header>`;
}

function footer(): string {
  const n = selected.size;
  const it = current();
  const where = list.length ? `${fmt(cursor + 1)} of ${fmt(list.length)}${show !== 'all' || batch !== 'all' ? ' shown' : ''}` : 'nothing to show';
  const sel = n > 1 ? ` · <b>${fmt(n)} selected</b>` : '';
  const keys = helpOpen
    ? `<div class="keys"><b>Mark</b>: K or 1 keep · X or 2 discard · T or 3 pending: tone · C or 4 pending: cleanup · 0 or 5 not reviewed · hold ⇧ to mark without moving on ·
       <b>Undo</b> Z · redo ⇧Z<br><b>Orientation</b>: R turn clockwise · ⇧R counterclockwise · U turn 180° · M mirror (left-right) ·
       <b>Move</b>: arrows · Home / End · Page Up / Down · <b>Select</b>: ⇧ arrows or ⇧ click (range) · ⌘ click (add/remove) · ⌘A all shown · Esc one ·
       <b>View</b>: G grid · Space loupe ↔ grid · F full screen · hold \\ camera original · ${view === 'grid' ? '− = thumbnail size' : '+ − zoom (or wheel) · A actual pixels ↔ fit · drag to pan'} · H hide keys</div>`
    : '<div class="keys">H show keys</div>';
  return `<footer><div class="status">${where}${sel}${it ? ` · <b>${esc(it.batch)} / ${esc(it.stem)}</b> · ${esc(stateText(it))}${esc(orientText(it))}` : ''}${message ? ` · <span class="msg">${esc(message)}</span>` : ''}${
    undoState.canUndo ? '' : ''
  }</div>${keys}</footer>`;
}

function render(): void {
  const fs = immersive;
  document.body.classList.toggle('fullscreen', fs);
  app.innerHTML = `${fs ? '' : header()}<main id="main" class="${view}"></main>${fs ? '' : footer()}`;
  wireHeader();
  if (view === 'grid') renderGrid();
  else renderLoupe();
}

function updateFooter(): void {
  const f = app.querySelector('footer');
  if (f) f.outerHTML = footer();
  const h = app.querySelector('header');
  if (h) {
    h.outerHTML = header();
    wireHeader();
  }
}

function wireHeader(): void {
  const s = document.getElementById('f-show') as HTMLSelectElement | null;
  const b = document.getElementById('f-batch') as HTMLSelectElement | null;
  s?.addEventListener('change', () => {
    show = s.value as Show;
    s.blur();
    refilter();
    render();
    savePlace();
  });
  b?.addEventListener('change', () => {
    batch = b.value;
    b.blur();
    refilter();
    render();
    savePlace();
  });
  for (const a of app.querySelectorAll<HTMLAnchorElement>('header [data-view]'))
    a.addEventListener('click', (e) => {
      e.preventDefault();
      setView(a.dataset.view as View);
    });
  app.querySelector('header [data-full]')?.addEventListener('click', (e) => {
    e.preventDefault();
    toggleFullscreen();
  });
  document.getElementById('stage')?.addEventListener('click', (e) => {
    (e.currentTarget as HTMLElement).blur();
    void openStage();
  });
  document.getElementById('manifests')?.addEventListener('click', (e) => {
    (e.currentTarget as HTMLElement).blur();
    void openManifests();
  });
}

// ---- Staging ----

async function openStage(): Promise<void> {
  const ids = stageTargets();
  if (!ids.length) return;
  try {
    dialog = { kind: 'preview', ids, preview: await api<StagePreview>('/api/stage/preview', { captureIds: ids }) };
  } catch (e) {
    message = (e as Error).message;
    updateFooter();
    return;
  }
  drawDialog();
}

async function openManifests(): Promise<void> {
  try {
    const r = await api<{ dir: string; manifests: ManifestFile[] }>('/api/stage/manifests');
    dialog = { kind: 'manifests', dir: r.dir, manifests: r.manifests };
  } catch (e) {
    message = (e as Error).message;
    updateFooter();
    return;
  }
  drawDialog();
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

const batchList = (b: string[]) => (b.length > 4 ? `${b.slice(0, 3).join(', ')} and ${b.length - 3} more` : b.join(', '));

function closeDialog(): void {
  if (dialog?.kind === 'job' && dialog.job.running) return;
  dialog = null;
  drawDialog();
}

function drawDialog(): void {
  document.getElementById('dialog')?.remove();
  if (!dialog) return;
  const box = document.createElement('div');
  box.id = 'dialog';
  let html = '';
  if (dialog.kind === 'manifests') {
    const m = dialog.manifests;
    html = `<h2>Import manifests</h2>
      <p class="dim">The newest 50, from <code>${esc(dialog.dir)}</code>. Paste a path into Tedography: Import → Import from SlideScan Manifest…. Importing one twice is harmless: slides already imported show as AlreadyImported.</p>
      ${
        m.length
          ? `<table class="manifests"><tr><th>Written</th><th>Group</th><th>Slides</th><th>Batches</th><th></th></tr>${m
              .map(
                (x, i) => `<tr${i === 0 ? ' class="newest"' : ''}><td>${esc(when(x.writtenAt))}</td><td>${esc(x.group)}</td><td>${x.slides === null ? '?' : fmt(x.slides)}</td><td>${esc(batchList(x.batches))}</td>
                  <td><button class="copy" data-path="${esc(x.path)}" title="${esc(x.path)}">Copy path</button></td></tr>`
              )
              .join('')}</table>`
          : '<p>No manifests yet: stage some slides first.</p>'
      }
      <div class="buttons"><button id="d-cancel" class="primary">Close</button></div>`;
  } else if (dialog.kind === 'preview') {
    const p = dialog.preview;
    const parts = GROUPS.filter((g) => p.groups[g]).map((g) => `${g} ${fmt(p.groups[g])}`);
    html = `<h2>Stage for import</h2>
      <p>Copy the ARWs of <b>${fmt(p.total)}</b> slide${p.total === 1 ? '' : 's'} into <code>${esc(p.rootPath)}</code> (Tedography root <code>${esc(p.rootId)}</code>), and write one import manifest per group.</p>
      ${p.total ? `<p>By group: ${parts.join(' · ')}.</p>` : ''}
      ${p.alreadyStaged ? `<p>${fmt(p.alreadyStaged)} already staged: reused, not copied again, and included in the manifests.</p>` : ''}
      ${p.gone.length ? `<p class="warn">${fmt(p.gone.length)} were staged before but are gone from the root now (trashed in Tedography?): ${p.gone.slice(0, 8).map((g) => esc(g.name)).join(', ')}${p.gone.length > 8 ? ', …' : ''}.</p>
        <label><input type="checkbox" id="restore"> Copy them again (restore). Otherwise they're left out.</label>` : ''}
      ${p.skipped.length ? `<p class="warn">${fmt(p.skipped.length)} skipped, not in an import group: ${p.skipped.slice(0, 8).map((x) => `${esc(x.name)} (${esc(x.reason)})`).join(', ')}${p.skipped.length > 8 ? ', …' : ''}.</p>` : ''}
      <p class="dim">Slides not approved in Phase 3, or with an out-of-date render, are reported as errors and left out. Nothing in Slides/Scans is changed; nothing in the root is overwritten.</p>
      <div class="buttons"><button id="d-cancel">Cancel</button>${p.total ? `<button id="d-go" class="primary">Stage ${fmt(p.total)}</button>` : ''}</div>`;
  } else {
    const j = dialog.job;
    const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
    html = `<h2>${j.running ? 'Staging…' : j.error ? 'Staging stopped' : 'Staged'}</h2>
      <p><span class="progress wide"><span class="bar" style="width:${pct}%"></span></span> ${fmt(j.done)} of ${fmt(j.total)}${j.group ? ` · ${j.group}` : ''}</p>
      ${j.error ? `<p class="warn">${esc(j.error)}</p>` : ''}
      ${j.runs
        .map((r) => {
          const c = r.counts;
          const made = [`copied ${c.copied ?? 0}`, `reused ${c.reused ?? 0}`, c.adopted ? `adopted ${c.adopted}` : '', c.restored ? `restored ${c.restored}` : '', c.missing ? `missing ${c.missing}` : '', c.error ? `errors ${c.error}` : '']
            .filter(Boolean)
            .join(', ');
          return `<div class="run"><b>${r.group}</b>: ${fmt(r.slides)} slide${r.slides === 1 ? '' : 's'} — ${made}
            ${r.manifest ? `<div>Manifest: <code class="path">${esc(r.manifest)}</code> <button class="copy" data-path="${esc(r.manifest)}">Copy path</button></div>` : '<div class="warn">No manifest: nothing to import.</div>'}
            ${r.problems.length ? `<ul>${r.problems.slice(0, 20).map((x) => `<li>${esc(x.action)} ${esc(x.name)}: ${esc(x.detail ?? '')}</li>`).join('')}${r.problems.length > 20 ? `<li>… ${r.problems.length - 20} more in the report</li>` : ''}</ul>` : ''}
            <div class="dim">Report: <code>${esc(r.report)}</code></div></div>`;
        })
        .join('')}
      ${!j.running && j.runs.some((r) => r.manifest) ? '<p>Next, in Tedography: Import → Import from SlideScan Manifest…, paste a manifest path, choose its album, Check, then Import.</p>' : ''}
      <div class="buttons">${j.running ? '<span class="dim">You can keep culling; this window closes when staging is done.</span>' : '<button id="d-cancel" class="primary">Close</button>'}</div>`;
  }
  box.innerHTML = `<div class="dialog-box">${html}</div>`;
  document.body.appendChild(box);
  document.getElementById('d-cancel')?.addEventListener('click', closeDialog);
  document.getElementById('d-go')?.addEventListener('click', () => void startStage());
  for (const b of box.querySelectorAll<HTMLButtonElement>('button.copy'))
    b.addEventListener('click', () => {
      const text = b.dataset.path ?? '';
      navigator.clipboard.writeText(text).then(
        () => {
          b.textContent = 'Copied';
        },
        // Clipboard refused: show the path, selected, ready for ⌘C.
        () => {
          const input = document.createElement('input');
          input.className = 'path-select';
          input.readOnly = true;
          input.value = text;
          b.replaceWith(input);
          input.focus();
          input.select();
        }
      );
    });
}

async function startStage(): Promise<void> {
  if (dialog?.kind !== 'preview') return;
  const restore = (document.getElementById('restore') as HTMLInputElement | null)?.checked === true;
  try {
    const r = await api<{ job: StageJob }>('/api/stage/start', { captureIds: dialog.ids, restore });
    dialog = { kind: 'job', job: r.job };
  } catch (e) {
    dialog = null;
    message = (e as Error).message;
    updateFooter();
  }
  drawDialog();
  void pollStage();
}

async function pollStage(): Promise<void> {
  while (dialog?.kind === 'job' && dialog.job.running) {
    await new Promise((r) => setTimeout(r, 800));
    try {
      const r = await api<{ job: StageJob | null; states: Record<string, StagedState> | null }>('/api/stage/job');
      if (!r.job || dialog?.kind !== 'job') return;
      dialog.job = r.job;
      if (r.states) {
        stageStates = r.states;
        if (show === 'staged' || show === 'unstaged') refilter();
        if (view === 'grid') drawGrid();
        updateFooter();
      }
      drawDialog();
    } catch {
      // Keep asking; the server may be busy copying.
    }
  }
}

// ---- Grid (virtualized) ----

const cell = () => ({ w: SIZES[sizeIndex]! + 14, h: SIZES[sizeIndex]! + 30 });
let gridCols = 1;

function renderGrid(): void {
  const main = document.getElementById('main')!;
  main.innerHTML = list.length ? '<div id="grid-inner"></div>' : `<p class="empty">No slides match “${esc(SHOW_LABEL[show])}”${batch !== 'all' ? ` in ${esc(batch)}` : ''}.</p>`;
  if (!list.length) return;
  main.onscroll = () => drawGrid();
  main.onclick = (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.tile');
    if (!t) return;
    const i = Number(t.dataset.i);
    if (e.shiftKey) {
      cursor = i;
      selectRange();
    } else if (e.metaKey || e.ctrlKey) {
      const id = list[i]!;
      if (selected.has(id) && selected.size > 1) selected.delete(id);
      else selected.add(id);
      cursor = i;
      anchor = i;
    } else {
      cursor = i;
      anchor = i;
      selected = new Set([list[i]!]);
    }
    drawGrid();
    updateFooter();
    savePlace();
  };
  main.ondblclick = (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.tile');
    if (!t) return;
    cursor = Number(t.dataset.i);
    setView('loupe');
  };
  layoutGrid();
  scrollToCursor();
  drawGrid();
}

function layoutGrid(): void {
  const main = document.getElementById('main')!;
  const inner = document.getElementById('grid-inner');
  if (!inner) return;
  const { w, h } = cell();
  gridCols = Math.max(1, Math.floor((main.clientWidth - 16) / w));
  inner.style.height = `${Math.ceil(list.length / gridCols) * h + 16}px`;
}

function drawGrid(): void {
  const main = document.getElementById('main');
  const inner = document.getElementById('grid-inner');
  if (!main || !inner) return;
  const { w, h } = cell();
  const size = SIZES[sizeIndex]!;
  const first = Math.max(0, Math.floor(main.scrollTop / h) - 2);
  const last = Math.min(Math.ceil(list.length / gridCols), Math.ceil((main.scrollTop + main.clientHeight) / h) + 2);
  let html = '';
  for (let row = first; row < last; row++) {
    for (let col = 0; col < gridCols; col++) {
      const i = row * gridCols + col;
      if (i >= list.length) break;
      const it = byId.get(list[i]!)!;
      const cls = ['tile', it.status, selected.has(it.captureId) ? 'sel' : '', i === cursor ? 'cur' : ''].join(' ');
      html += `<div class="${cls}" data-i="${i}" style="left:${8 + col * w}px;top:${8 + row * h}px;width:${w - 8}px;height:${h - 8}px">
        <div class="pic" style="height:${size}px"><img loading="lazy" draggable="false" src="${img(it, 'tile')}" style="max-width:${size}px;max-height:${size}px"></div>
        ${badge(it)}<div class="cap">${esc(it.stem)} <span class="dim">${esc(it.batch)}</span></div></div>`;
    }
  }
  inner.innerHTML = html;
}

function scrollToCursor(): void {
  const main = document.getElementById('main');
  if (!main || view !== 'grid') return;
  const { h } = cell();
  const top = Math.floor(cursor / gridCols) * h + 8;
  if (top < main.scrollTop) main.scrollTop = top - 8;
  else if (top + h > main.scrollTop + main.clientHeight) main.scrollTop = top + h - main.clientHeight + 8;
}

// ---- Loupe / full screen ----

function fitScale(it: Item, box: DOMRect): number {
  const { w, h } = shownSize(it);
  return Math.min(box.width / w, box.height / h, 1);
}

function renderLoupe(): void {
  const main = document.getElementById('main')!;
  const it = current();
  if (!it) {
    main.innerHTML = `<p class="empty">No slides match “${esc(SHOW_LABEL[show])}”.</p>`;
    return;
  }
  const fs = immersive;
  main.innerHTML = `<div class="stage" id="stage"><img id="photo" draggable="false"></div>
    <div class="info ${fs ? 'corner' : ''}">${badge(it) || '<span class="badge none">·</span>'} <b>${esc(it.batch)} / ${esc(it.stem)}</b> · ${esc(stateText(it))}${esc(orientText(it))} · ${fmt(cursor + 1)} of ${fmt(list.length)}${showOriginal ? ' · <b>camera original</b>' : ''}</div>`;
  placePhoto();
  wireStage();
  // Load the next few ahead of time.
  for (const d of [1, 2, -1]) {
    const id = list[cursor + d];
    if (id) new Image().src = img(byId.get(id)!, 'screen');
  }
}

function placePhoto(): void {
  const it = current();
  const stage = document.getElementById('stage');
  const photo = document.getElementById('photo') as HTMLImageElement | null;
  if (!it || !stage || !photo) return;
  const box = stage.getBoundingClientRect();
  if (showOriginal) {
    photo.style.cssText = 'max-width:100%;max-height:100%;position:static;margin:auto';
    photo.src = img(it, 'original');
    return;
  }
  const fit = fitScale(it, box);
  const scale = zoom === null ? fit : Math.max(fit, zoom);
  const size = shownSize(it);
  const w = size.w * scale;
  const h = size.h * scale;
  // Keep the picture on screen while panning.
  const maxX = Math.max(0, (w - box.width) / 2);
  const maxY = Math.max(0, (h - box.height) / 2);
  pan.x = Math.max(-maxX, Math.min(maxX, pan.x));
  pan.y = Math.max(-maxY, Math.min(maxY, pan.y));
  photo.style.cssText = `position:absolute;width:${w}px;height:${h}px;left:${(box.width - w) / 2 + pan.x}px;top:${(box.height - h) / 2 + pan.y}px`;
  // Screen-size copy until the picture is shown larger than it holds; then full size.
  const needFull = w * devicePixelRatio > 2560 * 1.05 && Math.max(it.width, it.height) > 2560;
  const src = img(it, needFull ? 'full' : 'screen');
  if (photo.getAttribute('src') !== src) {
    if (needFull && photo.getAttribute('src')) {
      // Swap only once the full image has loaded, so the screen copy stays meanwhile.
      const probe = new Image();
      probe.onload = () => {
        if (current() === it) photo.src = src;
      };
      probe.src = src;
    } else photo.src = src;
  }
}

function wireStage(): void {
  const stage = document.getElementById('stage');
  if (!stage) return;
  stage.onwheel = (e) => {
    e.preventDefault();
    const it = current();
    if (!it || showOriginal) return;
    const box = stage.getBoundingClientRect();
    const fit = fitScale(it, box);
    const before = zoom ?? fit;
    const after = Math.max(fit, Math.min(4, before * Math.exp(-e.deltaY * 0.002)));
    // Zoom about the pointer.
    const px = e.clientX - box.left - box.width / 2 - pan.x;
    const py = e.clientY - box.top - box.height / 2 - pan.y;
    pan.x -= px * (after / before - 1);
    pan.y -= py * (after / before - 1);
    zoom = after <= fit * 1.001 ? null : after;
    placePhoto();
  };
  stage.onmousedown = (e) => {
    if (zoom === null) return;
    e.preventDefault();
    const start = { x: e.clientX - pan.x, y: e.clientY - pan.y };
    const move = (m: MouseEvent) => {
      pan = { x: m.clientX - start.x, y: m.clientY - start.y };
      placePhoto();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  stage.ondblclick = () => setView('grid');
}

function stepZoom(dir: 1 | -1): void {
  const it = current();
  const stage = document.getElementById('stage');
  if (!it || !stage) return;
  const fit = fitScale(it, stage.getBoundingClientRect());
  const now = zoom ?? fit;
  const next = dir > 0 ? ZOOMS.find((z) => z > now * 1.01) : [...ZOOMS].reverse().find((z) => z < now * 0.99);
  zoom = next === undefined ? (dir > 0 ? now : null) : next <= fit ? null : next;
  if (zoom === null) pan = { x: 0, y: 0 };
  placePhoto();
}

// ---- Actions ----

function setView(v: View): void {
  if (v === 'loupe') {
    selected = new Set(list.length ? [list[cursor]!] : []);
    anchor = cursor;
  }
  view = v;
  zoom = null;
  pan = { x: 0, y: 0 };
  render();
  savePlace();
}

function toggleFullscreen(): void {
  if (immersive) {
    immersive = false;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    render();
    return;
  }
  if (view === 'grid') {
    view = 'loupe';
    selected = new Set(list.length ? [list[cursor]!] : []);
    anchor = cursor;
  }
  immersive = true;
  zoom = null;
  pan = { x: 0, y: 0 };
  render();
  void document.documentElement.requestFullscreen?.().catch(() => undefined);
}

function moveTo(i: number, extend: boolean): void {
  if (!list.length) return;
  cursor = Math.max(0, Math.min(list.length - 1, i));
  if (extend && view === 'grid') selectRange();
  else {
    anchor = cursor;
    selected = new Set([list[cursor]!]);
  }
  zoom = null;
  pan = { x: 0, y: 0 };
  if (view === 'grid') {
    scrollToCursor();
    drawGrid();
    updateFooter();
  } else render();
  savePlace();
}

function selectRange(): void {
  const [a, b] = anchor <= cursor ? [anchor, cursor] : [cursor, anchor];
  selected = new Set(list.slice(a, b + 1));
}

function applyChanges(changed: StateChange[], oriented: Reply['oriented'] = []): void {
  for (const c of changed) {
    const it = byId.get(c.captureId);
    if (it) Object.assign(it, { status: c.status, tone: c.tone, cleanup: c.cleanup });
  }
  for (const o of oriented) {
    const it = byId.get(o.captureId);
    if (it) it.orientation = o.orientation;
  }
}

/** The same rule as the server (cull.ts planCull), so the screen can update at once. */
function plan(states: Item[], op: Op): StateChange[] {
  if (op === 'keep' || op === 'discard' || op === 'unreviewed') return states.map((s) => ({ captureId: s.captureId, status: op, tone: false, cleanup: false }));
  const has = (s: Item) => s.status === 'pending' && s[op];
  const turnOn = !states.every(has);
  return states.map((s) => {
    const other = op === 'tone' ? 'cleanup' : 'tone';
    const next = { tone: false, cleanup: false };
    next[op] = turnOn;
    next[other] = s.status === 'pending' && s[other];
    return { captureId: s.captureId, status: next.tone || next.cleanup ? 'pending' : 'unreviewed', ...next };
  });
}

// Saves go to the server one at a time, in order; the screen doesn't wait for them.
let saving: Promise<void> = Promise.resolve();
let queued = 0;
function enqueue(fn: () => Promise<void>): Promise<void> {
  queued++;
  saving = saving.then(fn).finally(() => queued--);
  return saving;
}

async function resync(error: Error): Promise<void> {
  message = `Not saved: ${error.message}. Reloaded the saved states.`;
  const s = await api<{ items: Item[]; undo: Reply['undo'] }>('/api/cull/state').catch(() => null);
  if (s) {
    for (const it of s.items) {
      const mine = byId.get(it.captureId);
      if (mine) Object.assign(mine, { status: it.status, tone: it.tone, cleanup: it.cleanup, orientation: it.orientation, renderedOrientation: it.renderedOrientation });
    }
    undoState = s.undo;
  }
  redraw();
}

function redraw(): void {
  if (view === 'grid') {
    drawGrid();
    updateFooter();
  } else render();
}

function mark(op: Op, advance: boolean): void {
  if (!list.length) return;
  const targets = view === 'grid' && selected.size ? [...selected] : [list[cursor]!];
  applyChanges(plan(targets.map((id) => byId.get(id)!), op));
  message = targets.length > 1 ? `${fmt(targets.length)} slides marked` : '';
  if (advance && targets.length === 1 && cursor < list.length - 1) moveTo(cursor + 1, false);
  else redraw();
  void enqueue(async () => {
    try {
      const r = await api<Reply>('/api/cull/set', { captureIds: targets, op });
      undoState = r.undo;
      // The server's answer is the truth; apply it unless later marks are still on their way.
      if (queued <= 1) {
        applyChanges(r.changed);
        updateFooter();
      }
    } catch (e) {
      await resync(e as Error);
    }
  });
}

const ORIENT: Record<OrientOp, (o: Orientation) => Orientation> = {
  cw: (o) => turn(o, 90),
  ccw: (o) => turn(o, -90),
  half: (o) => turn(o, 180),
  mirror: mirrorShown
};

/** Turn or mirror what is shown (every selected slide in the grid). Doesn't move on. */
function orient(op: OrientOp): void {
  if (!list.length) return;
  const targets = view === 'grid' && selected.size ? [...selected] : [list[cursor]!];
  for (const id of targets) {
    const it = byId.get(id)!;
    it.orientation = ORIENT[op](it.orientation);
  }
  message = targets.length > 1 ? `${fmt(targets.length)} slides turned` : '';
  zoom = null;
  pan = { x: 0, y: 0 };
  redraw();
  void enqueue(async () => {
    try {
      const r = await api<Reply>('/api/cull/orient', { captureIds: targets, op });
      undoState = r.undo;
      if (queued <= 1) {
        applyChanges(r.changed, r.oriented);
        redraw();
      }
    } catch (e) {
      await resync(e as Error);
    }
  });
}

function undoRedo(which: 'undo' | 'redo'): void {
  void enqueue(async () => {
    try {
      const r = await api<Reply>(`/api/cull/${which}`, {});
      applyChanges(r.changed, r.oriented);
      undoState = r.undo;
      if (!r.kind) message = which === 'undo' ? 'Nothing to undo' : 'Nothing to redo';
      const touched = [...new Set([...r.changed.map((c) => c.captureId), ...r.oriented.map((o) => o.captureId)])];
      if (r.kind) message = `${which === 'undo' ? 'Undone' : 'Redone'}: ${touched.length} slide${touched.length === 1 ? '' : 's'}`;
      // Go to what changed, if it is shown.
      const ids = touched.filter((id) => list.includes(id));
      if (ids.length) {
        cursor = Math.min(...ids.map((id) => list.indexOf(id)));
        anchor = cursor;
        selected = new Set(ids);
        if (view === 'grid') scrollToCursor();
      }
      redraw();
      savePlace();
    } catch (e) {
      await resync(e as Error);
    }
  });
}

let placeTimer: number | undefined;
function savePlace(): void {
  window.clearTimeout(placeTimer);
  placeTimer = window.setTimeout(() => {
    void api('/api/cull/place', { view, captureId: list[cursor] ?? null, filters: { show, batch, sizeIndex, helpOpen } }).catch(() => undefined);
  }, 400);
}

// ---- Keyboard ----

const OP_KEYS: Record<string, Op> = {
  KeyK: 'keep', Digit1: 'keep', Numpad1: 'keep',
  KeyX: 'discard', Digit2: 'discard', Numpad2: 'discard',
  KeyT: 'tone', Digit3: 'tone', Numpad3: 'tone',
  KeyC: 'cleanup', Digit4: 'cleanup', Numpad4: 'cleanup',
  Digit0: 'unreviewed', Numpad0: 'unreviewed', Digit5: 'unreviewed', Numpad5: 'unreviewed'
};

document.addEventListener('keydown', (e) => {
  if (dialog) {
    if (e.code === 'Escape') closeDialog();
    return;
  }
  const target = e.target as HTMLElement;
  if (target.tagName === 'SELECT' || target.tagName === 'INPUT') return;
  const cmd = e.metaKey || e.ctrlKey;
  if (cmd && e.code === 'KeyA') {
    e.preventDefault();
    if (view === 'grid' && list.length) {
      selected = new Set(list);
      drawGrid();
      updateFooter();
    }
    return;
  }
  if (cmd && e.code === 'KeyZ') {
    e.preventDefault();
    undoRedo(e.shiftKey ? 'redo' : 'undo');
    return;
  }
  if (cmd || e.altKey) return;
  const op = OP_KEYS[e.code];
  if (op) {
    e.preventDefault();
    if (!e.repeat) mark(op, !e.shiftKey);
    return;
  }
  const rowStep = view === 'grid' ? gridCols : 1;
  const page = view === 'grid' ? Math.max(1, Math.floor((document.getElementById('main')?.clientHeight ?? 600) / cell().h)) * gridCols : 10;
  switch (e.code) {
    case 'ArrowRight':
      e.preventDefault();
      moveTo(cursor + 1, e.shiftKey);
      return;
    case 'ArrowLeft':
      e.preventDefault();
      moveTo(cursor - 1, e.shiftKey);
      return;
    case 'ArrowDown':
      e.preventDefault();
      moveTo(cursor + rowStep, e.shiftKey);
      return;
    case 'ArrowUp':
      e.preventDefault();
      moveTo(cursor - rowStep, e.shiftKey);
      return;
    case 'PageDown':
      e.preventDefault();
      moveTo(cursor + page, e.shiftKey);
      return;
    case 'PageUp':
      e.preventDefault();
      moveTo(cursor - page, e.shiftKey);
      return;
    case 'Home':
      e.preventDefault();
      moveTo(0, e.shiftKey);
      return;
    case 'End':
      e.preventDefault();
      moveTo(list.length - 1, e.shiftKey);
      return;
    case 'KeyZ':
      e.preventDefault();
      undoRedo(e.shiftKey ? 'redo' : 'undo');
      return;
    case 'KeyR':
      e.preventDefault();
      if (!e.repeat) orient(e.shiftKey ? 'ccw' : 'cw');
      return;
    case 'KeyU':
      e.preventDefault();
      if (!e.repeat) orient('half');
      return;
    case 'KeyM':
      e.preventDefault();
      if (!e.repeat) orient('mirror');
      return;
    case 'KeyG':
      setView('grid');
      return;
    case 'Space':
      e.preventDefault();
      setView(view === 'grid' ? 'loupe' : 'grid');
      return;
    case 'Enter':
      if (view === 'grid') setView('loupe');
      return;
    case 'KeyF':
      toggleFullscreen();
      return;
    case 'KeyH':
      helpOpen = !helpOpen;
      updateFooter();
      savePlace();
      return;
    case 'Escape':
      if (immersive) {
        toggleFullscreen();
        return;
      }
      if (selected.size > 1) {
        selected = new Set([list[cursor]!]);
        anchor = cursor;
        if (view === 'grid') drawGrid();
        updateFooter();
      }
      return;
    case 'Backslash':
      if (view === 'loupe' && !showOriginal) {
        showOriginal = true;
        render();
      }
      return;
    case 'Minus':
    case 'NumpadSubtract':
      if (view === 'grid') {
        sizeIndex = Math.max(0, sizeIndex - 1);
        render();
        savePlace();
      } else stepZoom(-1);
      return;
    case 'Equal':
    case 'NumpadAdd':
      if (view === 'grid') {
        sizeIndex = Math.min(SIZES.length - 1, sizeIndex + 1);
        render();
        savePlace();
      } else stepZoom(1);
      return;
    case 'KeyA':
      if (view === 'loupe') {
        const it = current();
        zoom = zoom === null && it ? 1 : null;
        pan = { x: 0, y: 0 };
        placePhoto();
      }
      return;
  }
});

document.addEventListener('keyup', (e) => {
  if (e.code === 'Backslash' && showOriginal) {
    showOriginal = false;
    render();
  }
});

document.addEventListener('fullscreenchange', () => {
  // Leaving the browser's full screen (its own Esc) leaves ours too.
  if (!document.fullscreenElement && immersive) immersive = false;
  render();
});
window.addEventListener('resize', () => {
  if (view === 'grid') {
    layoutGrid();
    drawGrid();
  } else placePhoto();
});

// ---- Start ----

async function start(): Promise<void> {
  const s = await api<{
    items: Item[];
    place: { view: string | null; captureId: string | null; filters: { show?: Show; batch?: string; sizeIndex?: number; helpOpen?: boolean } | null } | null;
    undo: { canUndo: boolean; canRedo: boolean };
    staging: { rootId: string; rootPath: string; states: Record<string, StagedState> } | null;
  }>('/api/cull/state');
  items = s.items;
  staging = s.staging ? { rootId: s.staging.rootId, rootPath: s.staging.rootPath } : null;
  stageStates = s.staging?.states ?? {};
  for (const it of items) byId.set(it.captureId, it);
  undoState = s.undo;
  const f = s.place?.filters ?? {};
  if (f.show && f.show in SHOW_LABEL) show = f.show;
  if (f.batch && items.some((x) => x.batch === f.batch)) batch = f.batch;
  if (typeof f.sizeIndex === 'number' && f.sizeIndex >= 0 && f.sizeIndex < SIZES.length) sizeIndex = f.sizeIndex;
  if (typeof f.helpOpen === 'boolean') helpOpen = f.helpOpen;
  view = s.place?.view === 'loupe' ? 'loupe' : 'grid';
  refilter(s.place?.captureId ?? undefined);
  render();
}

start().catch((e: unknown) => {
  app.textContent = `Could not load: ${(e as Error).message}`;
});
