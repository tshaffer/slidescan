// SlideScan Phase 3, stage C: the Process view. Grid of rendered previews with badges and
// filters, group approval, Loupe compare, orientation / correction keys and a crop editor.
// Every change goes through the server's decision log, so Z / ⇧Z undo works as elsewhere.
import { describeOrientation, mirrorShown, orientationOps, turn, type Orientation } from '../../process/orientation.js';
import type { ProcessItem, Rect } from '../processView.js';

export interface ProcessHost {
  /** Run an undoable action; resolves when the screen has been updated. */
  act: (pathname: string, body: unknown) => Promise<void>;
  render: () => void;
  header: (title: string) => string;
  help: () => string;
  setMessage: (text: string) => void;
  isBusy: () => boolean;
}

type Mode = 'grid' | 'loupe' | 'crop';
type StatusFilter = 'all' | 'needs-review' | 'auto' | 'approved' | 'exception';
type BadgeFilter = 'any' | 'orient' | 'crop' | 'weak' | 'cut-off' | 'restoration';

let host: ProcessHost;
let items: ProcessItem[] = [];
const byId = new Map<string, ProcessItem>();
let loaded = false;
let mode: Mode = 'grid';
let filters: { batch: string; status: StatusFilter; badge: BadgeFilter } = { batch: '', status: 'all', badge: 'any' };
let list: string[] = [];
let cursor = 0;
const picked = new Set<string>();
/** Slides kept in the list after a change until you move off them. */
const sticky = new Set<string>();
let pickAnchor = 0;
let single = false; // Loupe: processed panel alone
let showOff = false; // Loupe: corrections off, display only
let fullSize = false; // Loupe: 1:1
// Crop editor: rectangle in shares of the shown (oriented) image, and the selected edge.
let crop: { rect: Rect; edge: number; dirty: boolean } | null = null;
const EDGES = ['top', 'right', 'bottom', 'left'] as const;

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const current = () => byId.get(list[cursor] ?? '');
// v=2: earlier servers could cache an image under the wrong hash; the new URL leaves those behind.
const imageUrl = (it: ProcessItem, kind: string) => `/image/processed/${encodeURIComponent(it.captureId)}/${kind}?h=${it.hash}&v=2`;

export function initProcess(h: ProcessHost): void {
  host = h;
}

export function processLoaded(): boolean {
  return loaded;
}

async function fetchItems(ids?: string[]): Promise<ProcessItem[]> {
  const res = await fetch(ids ? `/api/process?ids=${ids.map(encodeURIComponent).join(',')}` : '/api/process');
  const data = (await res.json()) as { items?: ProcessItem[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data.items ?? [];
}

export async function loadProcess(): Promise<void> {
  items = await fetchItems();
  byId.clear();
  for (const it of items) byId.set(it.captureId, it);
  loaded = true;
  if (!filters.batch || !batches().includes(filters.batch)) {
    filters.batch = batches().find((b) => items.some((it) => it.batch === b && it.status === 'unreviewed')) ?? batches()[0] ?? '';
  }
  refilter();
  const firstOpen = list.findIndex((id) => byId.get(id)?.status === 'unreviewed');
  cursor = Math.max(0, firstOpen);
  pickAnchor = cursor;
}

/** After an undoable action: refresh what changed, and on undo/redo go to it. */
export async function processChanged(ids: string[], focus: boolean): Promise<void> {
  if (!loaded || !ids.length) return;
  // Batch defaults can move with confirmed labels: refresh the whole batch of each change.
  const fresh = await fetchItems(ids);
  for (const it of fresh) {
    const i = items.findIndex((x) => x.captureId === it.captureId);
    if (i >= 0) items[i] = it;
    byId.set(it.captureId, it);
  }
  const keep = list[cursor];
  // A slide you just changed stays in view (even if it no longer matches the filter)
  // until you move off it, so you can see the result.
  for (const id of ids) if (list.includes(id)) sticky.add(id);
  refilter(keep);
  if (focus) {
    const i = list.indexOf(ids[0]!);
    if (i >= 0) cursor = i;
  }
}

export function leaveProcess(): void {
  crop = null;
  sticky.clear();
  picked.clear();
  fullSize = false;
}

function batches(): string[] {
  return [...new Set(items.map((it) => it.batch))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function matches(it: ProcessItem): boolean {
  if (filters.batch !== 'all' && it.batch !== filters.batch) return false;
  switch (filters.status) {
    case 'needs-review':
      if (!it.needsReview) return false;
      break;
    case 'auto':
      if (it.status !== 'unreviewed' || it.needsReview) return false;
      break;
    case 'approved':
    case 'exception':
      if (it.status !== filters.status) return false;
  }
  switch (filters.badge) {
    case 'orient':
      return it.badges.orient;
    case 'crop':
      return it.badges.crop;
    case 'weak':
      return it.suggestedCropClass === 'uncertain';
    case 'cut-off':
      // Every slide that may be cut off, including ones you have already cropped or approved.
      return it.cutOff !== null;
    case 'restoration':
      return it.badges.restoration;
  }
  return true;
}

function refilter(keep?: string): void {
  list = items.filter((it) => sticky.has(it.captureId) || matches(it)).map((it) => it.captureId);
  const i = keep ? list.indexOf(keep) : -1;
  if (i >= 0) cursor = i;
  else if (keep) {
    const k = byId.get(keep);
    const after = k ? list.findIndex((id) => (byId.get(id)?.sequence ?? 0) >= k.sequence && byId.get(id)?.batch === k.batch) : -1;
    cursor = after >= 0 ? after : Math.min(cursor, Math.max(0, list.length - 1));
  } else cursor = Math.min(cursor, Math.max(0, list.length - 1));
  for (const id of [...picked]) if (!list.includes(id)) picked.delete(id);
}

function counts(batch: string) {
  const inBatch = items.filter((it) => batch === 'all' || it.batch === batch);
  return {
    total: inBatch.length,
    needs: inBatch.filter((it) => it.needsReview).length,
    auto: inBatch.filter((it) => it.status === 'unreviewed' && !it.needsReview).length,
    approved: inBatch.filter((it) => it.status === 'approved').length,
    exception: inBatch.filter((it) => it.status === 'exception').length
  };
}

// ---- Rendering ----

function badgesHtml(it: ProcessItem): string {
  const b: string[] = [];
  if (it.badges.orient) b.push('<span class="pb orient" title="orientation not confident">⟳</span>');
  if (it.badges.cutOff) b.push('<span class="pb cut" title="may be cut off during scanning">⚠</span>');
  else if (it.badges.crop) b.push('<span class="pb crop" title="crop needs review">✂</span>');
  if (it.badges.restoration) b.push(`<span class="pb resto" title="${escapeHtml(it.restoration ? 'flagged for restoration' : it.restorationHints.join('; '))}">⚑</span>`);
  if (it.mirrorEvidence) b.push('<span class="pb mirror" title="text reads mirrored">M</span>');
  return b.join('');
}

function statusClass(it: ProcessItem): string {
  return it.status === 'approved' ? 's-approved' : it.status === 'exception' ? 's-exception' : it.needsReview ? 's-needs' : 's-auto';
}

function filterBar(): string {
  const opt = (value: string, label: string, chosen: string) => `<option value="${escapeHtml(value)}" ${value === chosen ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  const c = counts(filters.batch);
  return `<div class="filters">
    Batch <select id="p-batch">${opt('all', 'All batches', filters.batch)}${batches().map((b) => opt(b, `${b} (${counts(b).needs} to review)`, filters.batch)).join('')}</select>
    <label>Show <select id="p-status">${[
      ['all', 'everything'],
      ['needs-review', 'needs review'],
      ['auto', 'confident, not yet approved'],
      ['approved', 'approved'],
      ['exception', 'exceptions']
    ]
      .map(([v, l]) => opt(v!, l!, filters.status))
      .join('')}</select></label>
    <label>Badge <select id="p-badge">${[
      ['any', 'any'],
      ['orient', '⟳ orientation unsure'],
      ['crop', '✂ crop to review'],
      ['weak', 'weak edge queue (widened crops)'],
      ['cut-off', '⚠ may be cut off queue (rescan candidates)'],
      ['restoration', '⚑ restoration']
    ]
      .map(([v, l]) => opt(v!, l!, filters.badge))
      .join('')}</select></label>
    <span class="pcounts">${c.total} slides · <b class="c-needs">${c.needs} need review</b> · ${c.auto} confident · <span class="c-approved">${c.approved} approved</span>${c.exception ? ` · <span class="c-exception">${c.exception} exceptions</span>` : ''}</span>
    ${picked.size ? `<span class="picked-count">${picked.size} picked</span>` : ''}
  </div>`;
}

function bindFilters(): void {
  const on = (id: string, f: (v: string) => void) =>
    document.getElementById(id)?.addEventListener('change', (e) => {
      f((e.target as HTMLSelectElement).value);
      (e.target as HTMLSelectElement).blur();
      const keep = list[cursor];
      sticky.clear();
      refilter(keep);
      host.render();
    });
  on('p-batch', (v) => (filters.batch = v));
  on('p-status', (v) => (filters.status = v as StatusFilter));
  on('p-badge', (v) => (filters.badge = v as BadgeFilter));
}

export function renderProcess(app: HTMLElement): void {
  if (!loaded) {
    app.innerHTML = `${host.header('Process')}<main class="empty">Loading…</main>`;
    return;
  }
  if (mode === 'crop' && crop) return renderCrop(app);
  if (mode === 'loupe') return renderLoupe(app);
  renderGrid(app);
}

function caption(it: ProcessItem): string {
  const o = `${describeOrientation(it.orientation)} (${escapeHtml(it.orientationBasis)}${it.orientationSource === 'suggestion' ? (it.orientationConfident ? ', confident' : ', unsure') : ''})`;
  const corr =
    it.corrections === 'off'
      ? 'corrections off'
      : it.correctionReasons.length
        ? escapeHtml(it.correctionReasons.join('; '))
        : 'no corrections needed';
  const ov = it.overrides ? Object.entries(it.overrides).filter(([, v]) => v).map(([k, v]) => `${k === 'exposureEv' ? 'exposure' : k} ${v > 0 ? '+' : ''}${v}`).join(', ') : '';
  return `<div class="pcap">
    <b>${escapeHtml(it.batch)} / ${escapeHtml(it.stem)}</b> <span class="pstatus ${statusClass(it)}">${it.status === 'unreviewed' ? (it.needsReview ? 'needs review' : 'confident') : it.status}</span> ${badgesHtml(it)}<br>
    <span class="dim">Orientation</span> ${o} · <span class="dim">Crop</span> ${escapeHtml(it.cropClass)}${it.cropSource === 'person' ? ' (yours)' : ''}${it.cropReasons.length ? ` — ${escapeHtml(it.cropReasons.join('; '))}` : ''}<br>
    <span class="dim">Corrections</span> ${corr}${ov ? ` · <span class="dim">yours</span> ${escapeHtml(ov)}` : ''}${it.restorationHints.length ? ` · <span class="warn">${escapeHtml(it.restorationHints.join('; '))}</span>` : ''}${it.restoration ? ' · <span class="warn">⚑ flagged for restoration</span>' : ''}${it.cutOff ? `<br><span class="warn">⚠ May be cut off during scanning${it.cutOff.missing === null ? '' : ` (about ${(it.cutOff.missing * 100).toFixed(1)}% of the slide)`}</span> — ${escapeHtml(it.cutOff.text)}. <span class="dim">Enter keeps what was captured · T trims to the captured picture · X marks it for rescan · C crops by hand</span>` : ''}
  </div>`;
}

function renderGrid(app: HTMLElement): void {
  const tiles = list
    .map((id, i) => {
      const it = byId.get(id)!;
      return `<div class="ptile ${statusClass(it)} ${i === cursor ? 'selected' : ''} ${picked.has(id) ? 'picked' : ''}" data-i="${i}">
        <div class="ptile-img"><img loading="lazy" src="${imageUrl(it, 'tile')}" alt=""></div>
        <div class="ptile-cap">${escapeHtml(it.stem)} ${badgesHtml(it)}</div></div>`;
    })
    .join('');
  const it = current();
  app.innerHTML = `${host.header(`Process · ${list.length ? `${cursor + 1}/${list.length}` : 'nothing to show'}`)}${host.help()}${filterBar()}
    <main id="pgrid">${tiles || '<div class="empty">Nothing matches these filters.</div>'}</main>
    ${it ? `<footer class="pfoot">${caption(it)}</footer>` : ''}`;
  bindFilters();
  document.querySelectorAll<HTMLElement>('.ptile').forEach((t) =>
    t.addEventListener('click', (e) => {
      const i = Number(t.dataset.i);
      clickTile(i, e);
    })
  );
  document.querySelectorAll<HTMLElement>('.ptile').forEach((t) =>
    t.addEventListener('dblclick', () => {
      cursor = Number(t.dataset.i);
      mode = 'loupe';
      host.render();
    })
  );
  document.querySelector('.ptile.selected')?.scrollIntoView({ block: 'nearest' });
}

function clickTile(i: number, e: MouseEvent): void {
  const id = list[i];
  if (!id) return;
  if (e.shiftKey) {
    const [a, b] = [Math.min(pickAnchor, i), Math.max(pickAnchor, i)];
    for (let k = a; k <= b; k++) picked.add(list[k]!);
  } else if (e.metaKey || e.ctrlKey) {
    if (picked.has(id)) picked.delete(id);
    else picked.add(id);
    pickAnchor = i;
  } else {
    picked.clear();
    pickAnchor = i;
  }
  cursor = i;
  host.render();
}

function renderLoupe(app: HTMLElement): void {
  const it = current();
  if (!it) {
    mode = 'grid';
    return renderGrid(app);
  }
  const processed = fullSize ? imageUrl(it, 'full') : imageUrl(it, showOff ? 'off' : 'loupe');
  const right = `<div class="ppanel ${fullSize ? 'full' : ''}" id="p-proc"><img src="${processed}" alt=""><div class="plabel">${fullSize ? 'Processed, full size (1:1)' : showOff ? 'Processed, <b>corrections off</b> (display only)' : 'Processed'}</div></div>`;
  const left = single ? '' : `<div class="ppanel"><img src="${imageUrl(it, 'original')}" alt=""><div class="plabel">Original, straightened · dashed: detected window · green: crop</div></div>`;
  app.innerHTML = `${host.header(`Process · Loupe · ${cursor + 1}/${list.length}`)}${host.help()}${filterBar()}
    <main class="ploupe ${single ? 'single' : ''}">${left}${right}</main>
    <footer class="pfoot">${caption(it)}</footer>`;
  bindFilters();
  if (fullSize) {
    const panel = document.getElementById('p-proc')!;
    const img = panel.querySelector('img')!;
    const center = () => {
      img.style.width = `${img.naturalWidth / window.devicePixelRatio}px`;
      panel.scrollLeft = (panel.scrollWidth - panel.clientWidth) / 2;
      panel.scrollTop = (panel.scrollHeight - panel.clientHeight) / 2;
    };
    if (img.complete) center();
    else img.addEventListener('load', center, { once: true });
    let drag: { x: number; y: number; l: number; t: number } | null = null;
    panel.addEventListener('mousedown', (e) => {
      drag = { x: e.clientX, y: e.clientY, l: panel.scrollLeft, t: panel.scrollTop };
      e.preventDefault();
    });
    window.addEventListener('mouseup', () => (drag = null), { once: true });
    panel.addEventListener('mousemove', (e) => {
      if (!drag) return;
      panel.scrollLeft = drag.l - (e.clientX - drag.x);
      panel.scrollTop = drag.t - (e.clientY - drag.y);
    });
  }
  // Warm the next slides' previews.
  for (const id of list.slice(cursor + 1, cursor + 3)) {
    const next = byId.get(id);
    if (next) new Image().src = imageUrl(next, 'loupe');
  }
}

// ---- Crop editor ----

/** Analysis-image shares → shown (oriented) shares, and back. */
function toShown(o: Orientation, p: { x: number; y: number }): { x: number; y: number } {
  const { rotate, mirror } = orientationOps(o);
  let u = mirror ? 1 - p.x : p.x;
  let v = p.y;
  for (let r = 0; r < rotate; r += 90) [u, v] = [1 - v, u];
  return { x: u, y: v };
}
function fromShown(o: Orientation, p: { x: number; y: number }): { x: number; y: number } {
  const { rotate, mirror } = orientationOps(o);
  let u = p.x;
  let v = p.y;
  for (let r = 0; r < rotate; r += 90) [u, v] = [v, 1 - u];
  return { x: mirror ? 1 - u : u, y: v };
}
function mapRect(r: Rect, f: (p: { x: number; y: number }) => { x: number; y: number }): Rect {
  const a = f({ x: r.x0, y: r.y0 });
  const b = f({ x: r.x1, y: r.y1 });
  return { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
}

function openCrop(): void {
  const it = current();
  if (!it) return;
  const start = it.cropRect ?? it.suggestedRect;
  if (!start) {
    host.setMessage('The crop is still being measured: open this slide in the Loupe first, then press C.');
    host.render();
    return;
  }
  crop = { rect: mapRect(start, (p) => toShown(it.orientation, p)), edge: 0, dirty: false };
  mode = 'crop';
  host.render();
}

function renderCrop(app: HTMLElement): void {
  const it = current();
  if (!it || !crop) {
    mode = 'loupe';
    return renderLoupe(app);
  }
  app.innerHTML = `${host.header(`Process · Crop · ${escapeHtml(it.batch)} / ${escapeHtml(it.stem)}`)}
    <div class="help"><b>Crop</b>: drag an edge or corner (or inside, to move) · Tab next edge · arrows move the <b>${EDGES[crop.edge]}</b> edge (⇧ faster) ·
      <b>Enter</b> save · <b>0</b> back to the suggested crop · <b>Esc</b> cancel. A crop you set is used exactly: no automatic trim.</div>
    <main class="pcrop"><div id="pc-stage"><img id="pc-img" src="/image/oriented/${encodeURIComponent(it.captureId)}?o=${it.orientation}&s=1600" alt="">
      <div id="pc-rect"></div></div></main>
    <footer class="pfoot">${caption(it)}</footer>`;
  const img = document.getElementById('pc-img') as HTMLImageElement;
  const place = () => drawRect();
  if (img.complete) place();
  else img.addEventListener('load', place, { once: true });
  bindCropMouse(img);
}

function drawRect(): void {
  const img = document.getElementById('pc-img') as HTMLImageElement | null;
  const el = document.getElementById('pc-rect');
  if (!img || !el || !crop) return;
  const w = img.clientWidth, h = img.clientHeight;
  const r = crop.rect;
  Object.assign(el.style, { left: `${img.offsetLeft + r.x0 * w}px`, top: `${img.offsetTop + r.y0 * h}px`, width: `${(r.x1 - r.x0) * w}px`, height: `${(r.y1 - r.y0) * h}px` });
  el.className = `edge-${EDGES[crop.edge]}${crop.dirty ? ' dirty' : ''}`;
}

function bindCropMouse(img: HTMLImageElement): void {
  const stage = document.getElementById('pc-stage')!;
  let drag: { edges: Set<string>; start: { x: number; y: number }; rect: Rect } | null = null;
  const share = (e: MouseEvent) => {
    const b = img.getBoundingClientRect();
    return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
  };
  stage.addEventListener('mousedown', (e) => {
    if (!crop) return;
    const p = share(e);
    const b = img.getBoundingClientRect();
    const tolX = 10 / b.width, tolY = 10 / b.height;
    const r = crop.rect;
    const edges = new Set<string>();
    const inY = p.y > r.y0 - tolY && p.y < r.y1 + tolY;
    const inX = p.x > r.x0 - tolX && p.x < r.x1 + tolX;
    if (inY && Math.abs(p.x - r.x0) < tolX) edges.add('left');
    if (inY && Math.abs(p.x - r.x1) < tolX) edges.add('right');
    if (inX && Math.abs(p.y - r.y0) < tolY) edges.add('top');
    if (inX && Math.abs(p.y - r.y1) < tolY) edges.add('bottom');
    if (!edges.size && p.x > r.x0 && p.x < r.x1 && p.y > r.y0 && p.y < r.y1) edges.add('move');
    if (!edges.size) return;
    const first = [...edges].find((x) => x !== 'move');
    if (first) crop.edge = EDGES.indexOf(first as (typeof EDGES)[number]);
    drag = { edges, start: p, rect: { ...r } };
    e.preventDefault();
  });
  const move = (e: MouseEvent) => {
    if (!drag || !crop) return;
    const p = share(e);
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    const r = { ...drag.rect };
    if (drag.edges.has('move')) {
      r.x0 += dx; r.x1 += dx; r.y0 += dy; r.y1 += dy;
    } else {
      if (drag.edges.has('left')) r.x0 = Math.min(r.x1 - 0.05, r.x0 + dx);
      if (drag.edges.has('right')) r.x1 = Math.max(r.x0 + 0.05, r.x1 + dx);
      if (drag.edges.has('top')) r.y0 = Math.min(r.y1 - 0.05, r.y0 + dy);
      if (drag.edges.has('bottom')) r.y1 = Math.max(r.y0 + 0.05, r.y1 + dy);
    }
    crop.rect = clampRect(r);
    crop.dirty = true;
    drawRect();
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', () => (drag = null));
  window.addEventListener('resize', drawRect);
}

function clampRect(r: Rect): Rect {
  const c = (v: number) => Math.max(0, Math.min(1, v));
  return { x0: c(r.x0), y0: c(r.y0), x1: c(r.x1), y1: c(r.y1) };
}

function cropKey(key: string): boolean {
  if (!crop) return false;
  const it = current();
  switch (key) {
    case 'Tab':
      crop.edge = (crop.edge + 1) % 4;
      drawRect();
      host.render();
      return true;
    case 'Enter':
      if (it) {
        const rect = mapRect(crop.rect, (p) => fromShown(it.orientation, p));
        crop = null;
        mode = 'loupe';
        void host.act('/api/process/crop', { captureId: it.captureId, rect });
      }
      return true;
    case '0':
      if (it) {
        crop = null;
        mode = 'loupe';
        void host.act('/api/process/crop', { captureId: it.captureId, rect: null });
      }
      return true;
    case 'Escape':
      crop = null;
      mode = 'loupe';
      host.render();
      return true;
    default:
      return true; // nothing else acts while cropping
  }
}

function cropArrow(key: string, shift: boolean): void {
  if (!crop) return;
  const d = shift ? 0.01 : 0.002;
  const edge = EDGES[crop.edge];
  const vertical = edge === 'top' || edge === 'bottom';
  const dx = !vertical ? (key === 'ArrowLeft' ? -d : key === 'ArrowRight' ? d : 0) : 0;
  const dy = vertical ? (key === 'ArrowUp' ? -d : key === 'ArrowDown' ? d : 0) : 0;
  if (!dx && !dy) return;
  const r = { ...crop.rect };
  if (edge === 'left') r.x0 = Math.min(r.x1 - 0.05, r.x0 + dx);
  if (edge === 'right') r.x1 = Math.max(r.x0 + 0.05, r.x1 + dx);
  if (edge === 'top') r.y0 = Math.min(r.y1 - 0.05, r.y0 + dy);
  if (edge === 'bottom') r.y1 = Math.max(r.y0 + 0.05, r.y1 + dy);
  crop.rect = clampRect(r);
  crop.dirty = true;
  drawRect();
}

// ---- Keys and actions ----

function targets(): ProcessItem[] {
  const ids = picked.size ? list.filter((id) => picked.has(id)) : list[cursor] ? [list[cursor]!] : [];
  return ids.map((id) => byId.get(id)!).filter(Boolean);
}

function settings(changes: Array<{ captureId: string; patch: Record<string, unknown> }>, label: string): void {
  if (!changes.length) return;
  void host.act('/api/settings', { changes, label: changes.length > 1 ? `${label} (${changes.length} slides)` : label });
}

function orient(f: (o: Orientation) => Orientation, label: string): void {
  settings(
    targets().map((it) => ({ captureId: it.captureId, patch: { orientation: f(it.orientation), orientationConfirmed: true, orientationUnclear: false } })),
    label
  );
}

function override(key: 'exposureEv' | 'warmth', delta: number): void {
  settings(
    targets().map((it) => {
      const next = { ...(it.overrides ?? {}) };
      const v = Math.round(((next[key] ?? 0) + delta) * 100) / 100;
      if (v) next[key] = v;
      else delete next[key];
      return { captureId: it.captureId, patch: { overrides: Object.keys(next).length ? next : null } };
    }),
    key === 'exposureEv' ? `exposure ${delta > 0 ? '+' : ''}${delta}` : `warmth ${delta > 0 ? '+' : ''}${delta}`
  );
}

/** Leave the slides kept in view after a change; the list then follows the filter again. */
function releaseSticky(target: string | undefined): void {
  if (!sticky.size) return;
  sticky.clear();
  refilter(target);
}

function move(to: number): void {
  if (!list.length) return;
  cursor = Math.max(0, Math.min(list.length - 1, to));
  releaseSticky(list[cursor]);
  pickAnchor = cursor;
  fullSize = false;
  host.render();
}

function columns(): number {
  const grid = document.getElementById('pgrid');
  const tile = grid?.querySelector<HTMLElement>('.ptile');
  if (!grid || !tile) return 1;
  return Math.max(1, Math.floor((grid.clientWidth - 8) / (tile.offsetWidth + 6)));
}

function nextNeeding(step: 1 | -1): void {
  for (let i = cursor + step; i >= 0 && i < list.length; i += step) {
    if (byId.get(list[i]!)?.needsReview) return move(i);
  }
  host.setMessage(step > 0 ? 'No more slides needing review after this one.' : 'None before this one.');
  host.render();
}

function approveSelected(): void {
  const ts = targets();
  if (!ts.length) return;
  const ids = ts.map((t) => t.captureId);
  picked.clear();
  void host.act('/api/process/approve', { captureIds: ids }).then(() => {
    // Move on to the next slide that isn't approved yet.
    const last = list.indexOf(ids[ids.length - 1]!);
    let next: string | undefined;
    for (let i = last + 1; i < list.length; i++) {
      if (byId.get(list[i]!)?.status === 'unreviewed') {
        next = list[i];
        break;
      }
    }
    releaseSticky(next ?? list[cursor]);
    if (next) cursor = Math.max(0, list.indexOf(next));
    pickAnchor = cursor;
    host.render();
  });
}

function approveConfident(): void {
  const batch = filters.batch;
  const eligible = items.filter((it) => (batch === 'all' || it.batch === batch) && it.status === 'unreviewed' && !it.needsReview);
  if (!eligible.length) {
    host.setMessage('No confident slides waiting in this batch.');
    host.render();
    return;
  }
  const where = batch === 'all' ? 'all batches' : batch;
  if (!window.confirm(`Approve ${eligible.length} confident slides in ${where}?\n\nSlides that need review are not touched. One Z undoes this.`)) return;
  void host.act('/api/process/approve', { captureIds: eligible.map((it) => it.captureId), onlyConfident: true });
}

/** Keys for the Process view. Returns true when handled (decision keys are swallowed here). */
export function processKey(e: KeyboardEvent): boolean {
  const key = e.key === 'Enter' && e.shiftKey ? 'ShiftEnter' : e.key;
  // A held key repeats; only moving around may repeat. A repeated 2 or M would undo itself,
  // and a repeated Enter would approve slide after slide.
  if (e.repeat && !key.startsWith('Arrow') && key !== '[' && key !== ']') return true;
  if (mode === 'crop') {
    if (key.startsWith('Arrow')) {
      cropArrow(key, e.shiftKey);
      return true;
    }
    if (key === 'z' || key === 'Z') return false;
    return cropKey(key);
  }
  if (host.isBusy() && key !== 'z' && key !== 'Z') return true;
  const cols = mode === 'grid' ? columns() : 1;
  switch (key) {
    case 'ArrowRight':
      move(cursor + 1);
      return true;
    case 'ArrowLeft':
      move(cursor - 1);
      return true;
    case 'ArrowDown':
      move(cursor + cols);
      return true;
    case 'ArrowUp':
      move(cursor - cols);
      return true;
    case 'Home':
      move(0);
      return true;
    case 'End':
      move(list.length - 1);
      return true;
    case ']':
      nextNeeding(1);
      return true;
    case '[':
      nextNeeding(-1);
      return true;
    case ' ':
      mode = mode === 'grid' ? 'loupe' : 'grid';
      fullSize = false;
      showOff = false;
      host.render();
      return true;
    case 'Escape':
      if (fullSize) fullSize = false;
      else if (picked.size) picked.clear();
      else if (mode === 'loupe') mode = 'grid';
      host.render();
      return true;
    case 'Tab':
      if (mode === 'loupe') {
        single = !single;
        host.render();
      }
      return true;
    case 'v':
    case 'V':
      if (mode === 'loupe') {
        showOff = !showOff;
        fullSize = false;
        host.render();
      }
      return true;
    case 'a':
    case 'A':
      if (mode === 'grid') mode = 'loupe';
      fullSize = !fullSize;
      showOff = false;
      host.render();
      return true;
    case 'Enter':
      approveSelected();
      return true;
    case 'ShiftEnter':
      approveConfident();
      return true;
    case 'u':
    case 'U':
      settings(targets().map((it) => ({ captureId: it.captureId, patch: { status: 'unreviewed' } })), 'back to unreviewed');
      return true;
    case 'x':
    case 'X':
      settings(targets().map((it) => ({ captureId: it.captureId, patch: { status: it.status === 'exception' ? 'unreviewed' : 'exception' } })), 'exception');
      return true;
    case 'r':
      orient((o) => turn(o, 90), 'turn 90° clockwise');
      return true;
    case 'R':
      orient((o) => turn(o, -90), 'turn 90° counterclockwise');
      return true;
    case '2':
      orient((o) => turn(o, 180), 'turn 180°');
      return true;
    case 'm':
    case 'M':
      orient(mirrorShown, 'mirror');
      return true;
    case 'c':
    case 'C':
      if (picked.size > 1) {
        host.setMessage('Crop one slide at a time.');
        host.render();
      } else openCrop();
      return true;
    case 'o':
    case 'O':
      settings(targets().map((it) => ({ captureId: it.captureId, patch: { corrections: it.corrections === 'off' ? 'auto' : 'off' } })), 'corrections on/off');
      return true;
    case 'e':
      override('exposureEv', 0.25);
      return true;
    case 'E':
      override('exposureEv', -0.25);
      return true;
    case 'w':
      override('warmth', 1);
      return true;
    case 'W':
      override('warmth', -1);
      return true;
    case 't':
    case 'T': {
      const ids = targets().map((it) => it.captureId);
      if (ids.length) void host.act('/api/process/trim', { captureIds: ids });
      return true;
    }
    case 'f':
    case 'F':
      settings(targets().map((it) => ({ captureId: it.captureId, patch: { restoration: !it.restoration } })), 'restoration flag');
      return true;
    // Decision keys from the culling views do nothing here.
    case 'k':
    case 'K':
    case 'd':
    case 'D':
    case '?':
    case '0':
      return true;
  }
  return false;
}

export function processHelp(): string {
  if (mode === 'crop') return '';
  return `<div class="help"><b>Approve</b>: Enter selected (then the next one) · <b>⇧Enter every confident slide in this batch</b> (never ones that need review) · U back to unreviewed · X exception<br>
    <b>Orientation</b>: R 90° clockwise · ⇧R counterclockwise · 2 180° · M mirror · <b>Crop</b>: C edit · T trim to the captured picture (drops black where a slide ran past the camera frame) · <b>Corrections</b>: O on/off · E / ⇧E exposure ± · W / ⇧W warmth ± · F flag for restoration<br>
    <b>Several at once</b>: ⇧-click a range, ⌘-click one; keys then apply to all picked (one undo) · <b>Move</b>: arrows · [ ] previous / next needing review · Space grid ↔ loupe · double-click opens<br>
    <b>Loupe</b>: Tab side by side ↔ processed alone · V corrections off (look only) · A full size 1:1 (drag to pan) · Esc back · <b>Badges</b>: ⟳ orientation unsure · ✂ crop to review · ⚠ may be cut off · ⚑ restoration · M mirrored text<br>
    <b>Undo</b>: Z, redo ⇧Z · H hide keys · <b>Views</b>: J duplicates · G grid · O is corrections here (click the Orient tab instead)</div>`;
}
