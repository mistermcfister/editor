import {
  srcToLocal, uid, clamp, ASPECTS, PROPS, PROP_INFO, cuts, newProject, newClip, newText, clone, tfAt, setProp, hasKfAt,
  toggleKf, addAllKf, clearKf, anyKf, speedAtU, clipDur, localToSrc, speedAt, isConstSpeed, layout, findAt,
  splitClip, fmtTime, defaultFilter,
} from './model.js';
import { Renderer, composeFrame, FILTERS, FONTS, layerGeom } from './gl.js';
import { sources, addSource, makeThumbs, persistSource, restoreSource, forgetSources } from './media.js';
import { buildCutout } from './cutout.js';
import { exportVideo, renderAudio, encodeWav, encodeM4a, outputSize } from './exporter.js';

const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(kid));
  return e;
};

// ---------------------------------------------------------------- state
let P = newProject();
let sel = null;            // {type:'clip'|'text', id}
let t = 0;                 // playhead (seconds)
let pps = 80;              // timeline pixels per second
let playing = false;
let panel = null;          // current sheet name
let panelRefresh = null;
const hist = { undo: [], redo: [], key: '', at: 0 };
const rep = (k, v) => (k[0] === '_' ? undefined : v);
const snap = () => JSON.stringify(P, rep);

function checkpoint(key = '') {
  const now = performance.now();
  if (key && key === hist.key && now - hist.at < 900) { hist.at = now; return; }
  hist.key = key; hist.at = now;
  hist.undo.push(snap()); if (hist.undo.length > 100) hist.undo.shift();
  hist.redo = [];
}
function undo() { if (!hist.undo.length) return; hist.redo.push(snap()); P = JSON.parse(hist.undo.pop()); hist.key = ''; changed(true); }
function redo() { if (!hist.redo.length) return; hist.undo.push(snap()); P = JSON.parse(hist.redo.pop()); hist.key = ''; changed(true); }

function toast(msg, ms = 2800) {
  const e = $('#toast'); e.textContent = msg; e.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { e.hidden = true; }, ms);
}
const total = () => layout(P).total;
const selClip = () => (sel && sel.type === 'clip' ? P.clips.find(c => c.id === sel.id) : null);
const selText = () => (sel && sel.type === 'text' ? P.texts.find(c => c.id === sel.id) : null);

// ---------------------------------------------------------------- renderer + preview
let R = null;
try { R = new Renderer($('#preview'), { preserve: location.search.includes('preserve') }); } catch (e) { document.body.prepend(el('p', { style: 'padding:20px' }, 'Your browser could not start WebGL2: ' + e.message)); }

function fitPreview() {
  const stage = $('#stage'), box = $('#previewBox');
  const [aw, ah] = ASPECTS[P.aspect];
  const maxW = stage.clientWidth - 24, maxH = stage.clientHeight - 8;
  let w = maxW, h = w * ah / aw;
  if (h > maxH) { h = maxH; w = h * aw / ah; }
  w = Math.max(40, Math.floor(w)); h = Math.max(40, Math.floor(h));
  box.style.width = w + 'px'; box.style.height = h + 'px';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let cw = Math.round(w * dpr), ch = Math.round(h * dpr);
  const k = Math.min(1, 1000 / Math.max(cw, ch)); cw = Math.round(cw * k); ch = Math.round(ch * k);
  if (R && (R.W !== cw || R.H !== ch)) { R.resize(cw, ch); }
  $('#btnAspect').textContent = P.aspect;
  requestRender();
}
window.addEventListener('resize', () => { fitPreview(); positionTimeline(); setScroll(); });

const prov = (clip) => {
  const s = sources.get(clip.srcId);
  if (!s || s.video.readyState < 2) return null;
  provHit = true;
  return { img: s.video, w: s.w, h: s.h, reuse: reuseTex };
};
let provHit = false, reuseTex = false;   // true = same video frame as last time, skip the costly upload
function seekTo(v, ts) {
  ts = clamp(ts, 0, Math.max(0, v.duration - 0.001));
  return new Promise(res => {
    if (Math.abs(v.currentTime - ts) < 0.003 && v.readyState >= 2) return res();
    let done = false;
    const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); res(); };
    v.addEventListener('seeked', fin); setTimeout(fin, 700);
    v.currentTime = ts;
  });
}
let rendering = false, pending = false;
async function renderNow() {
  if (!R) return;
  if (rendering) { pending = true; return; }
  rendering = true;
  try {
    do {
      pending = false;
      const f = findAt(P, t);
      if (f) { const s = sources.get(f.clip.srcId); if (s) await seekTo(s.video, localToSrc(f.clip, f.local)); }
      composeFrame(R, P, t, prov);
    } while (pending);
  } catch (e) { console.error(e); }
  rendering = false;
}
const requestRender = () => { if (!playing) renderNow(); };

// ---------------------------------------------------------------- playback
// The <video> element is the master clock while playing, so picture and sound never fight each other.
let activeClip = null, activeVid = null, newFrame = true, playT0 = 0, lastUi = 0;
const unlocked = new Set();
function syncVideo(f) {
  const s = sources.get(f.clip.srcId); if (!s) return;
  const v = s.video, ts = localToSrc(f.clip, f.local), rate = clamp(speedAt(f.clip, f.local), 0.1, 8);
  if (activeVid !== v) {
    if (activeVid) activeVid.pause();
    activeVid = v; v.currentTime = ts; newFrame = true;
    if (v.requestVideoFrameCallback && !v._rvfc) { v._rvfc = true; const cb = () => { newFrame = true; v.requestVideoFrameCallback(cb); }; v.requestVideoFrameCallback(cb); }
  } else if (activeClip !== f.clip.id && Math.abs(v.currentTime - ts) > 0.25) v.currentTime = ts;
  if (activeClip !== f.clip.id) { activeClip = f.clip.id; v.volume = clamp(f.clip.vol, 0, 1); v.muted = f.clip.vol <= 0; }
  if (Math.abs(v.playbackRate - rate) > 0.02) v.playbackRate = rate;
  if (v.paused) { const p = v.play(); if (p) p.catch(() => {}); }
}
function play() {
  if (!P.clips.length) return;
  if (t >= total() - 0.05) t = 0;
  playing = true; playT0 = t; activeClip = null; activeVid = null; newFrame = true;
  const f = findAt(P, t);
  if (f) { syncVideo(f); unlocked.add(f.clip.srcId); }
  for (const s of sources.values()) if (!unlocked.has(s.id)) { unlocked.add(s.id); const v = s.video; if (v !== activeVid) { v.muted = true; const p = v.play(); if (p) p.then(() => { v.pause(); }).catch(() => {}); } }
  $('#btnPlay').textContent = 'Pause';
  requestAnimationFrame(tick);
}
function stop() {
  playing = false; $('#btnPlay').textContent = 'Play';
  for (const s of sources.values()) s.video.pause();
  activeVid = null; activeClip = null;
  inner.style.transform = '';
  progX = t * pps; tlEl.scrollLeft = progX;
  updateTime(); renderNow();
}
function tick() {
  if (!playing) return;
  const now = performance.now();
  let f = findAt(P, t);
  const v = activeVid;
  if (f && v) {
    const c = f.clip, dur = clipDur(c);
    if (v.ended || (!v.seeking && v.currentTime >= c.out - 0.005)) {
      t = f.start + dur + 0.001;                       // clip finished: move on
      if (t >= total() - 0.002) { t = total(); stop(); return; }
      f = findAt(P, t);
    } else if (!v.paused && !v.seeking && v.readyState >= 3) t = f.start + clamp(srcToLocal(c, v.currentTime), 0, dur);
  }
  if (f) {
    syncVideo(f);
    reuseTex = !newFrame && !!activeVid && !!activeVid.requestVideoFrameCallback;
    newFrame = false; provHit = false;
    composeFrame(R, P, t, prov);
    if (!provHit) newFrame = true;      // video not ready yet: upload as soon as it is
    reuseTex = false;
  }
  inner.style.transform = `translate3d(${-(t - playT0) * pps}px,0,0)`;   // compositor-only, no layout
  if (now - lastUi > 100) { lastUi = now; updateTime(); if (panelRefresh) panelRefresh(); }
  requestAnimationFrame(tick);
}
$('#btnPlay').onclick = () => (playing ? stop() : play());

// ---------------------------------------------------------------- timeline
const tlEl = $('#tl'), inner = $('#tlInner'), trackMain = $('#trackMain'), trackText = $('#trackText'), ruler = $('#ruler');
const clipEls = new Map(), textEls = new Map();
const padL = () => tlEl.clientWidth / 2;
function updateTime() { $('#timeLbl').textContent = fmtTime(t) + ' / ' + fmtTime(total()); }
let progX = -1;
function setScroll() { const x = t * pps; if (Math.abs(tlEl.scrollLeft - x) > 0.5) { progX = x; tlEl.scrollLeft = x; } }
tlEl.addEventListener('pointerdown', () => { progX = -1; if (playing) stop(); });
tlEl.addEventListener('scroll', () => {
  if (playing || Math.abs(tlEl.scrollLeft - progX) < 2) return;
  const nt = clamp(tlEl.scrollLeft / pps, 0, total());
  if (Math.abs(nt - t) < 0.4 / pps) return;
  if (playing) stop();
  t = nt; updateTime(); requestRender(); if (panelRefresh) panelRefresh(); clearTapsIfMoved();
});

function positionTimeline() {
  const { starts, total: tot } = layout(P), pl = padL();
  inner.style.width = (pl * 2 + tot * pps) + 'px';
  P.clips.forEach((c, i) => {
    const e = clipEls.get(c.id); if (!e) return;
    e.style.left = (pl + starts[i] * pps) + 'px'; e.style.width = Math.max(10, clipDur(c) * pps) + 'px';
    const lb = e.querySelector('.lbl'); if (lb) lb.textContent = clipDur(c).toFixed(1) + 's';
  });
  P.texts.forEach(x => {
    const e = textEls.get(x.id); if (!e) return;
    e.style.left = (pl + x.start * pps) + 'px'; e.style.width = Math.max(14, x.dur * pps) + 'px';
  });
  ruler.innerHTML = '';
  const steps = [0.5, 1, 2, 5, 10, 30, 60, 120], step = steps.find(s => s * pps >= 70) || 300;
  for (let s = 0; s <= tot + step; s += step) ruler.append(el('i', { style: `left:${pl + s * pps}px` }, fmtTime(s).replace('.0', '')));
}
function drawThumbs(cv, c) {
  const s = sources.get(c.srcId); if (!s) return;
  const w = Math.min(1600, Math.max(20, Math.round(clipDur(c) * pps))), h = 64;
  cv.width = w; cv.height = h;
  const x = cv.getContext('2d');
  if (!s.thumbs.length) return;
  const th = s.thumbs, tw = th[0].width * h / th[0].height;
  for (let px = 0; px < w; px += tw) {
    const u = (px + tw / 2) / w, src = c.in + u * (c.out - c.in);
    const i = clamp(Math.floor(src / s.dur * th.length), 0, th.length - 1);
    x.drawImage(th[i], px, 0, tw, h);
  }
}
let suppressClick = false;
function renderTimeline() {
  trackMain.innerHTML = ''; trackText.innerHTML = ''; clipEls.clear(); textEls.clear();
  P.clips.forEach((c, i) => {
    const s = sources.get(c.srcId);
    const e = el('div', { class: 'clip' + (sel && sel.id === c.id ? ' sel' : '') },
      el('canvas'), el('span', { class: 'lbl' }),
      !isConstSpeed(c) ? el('span', { class: 'badge' }, 'curve') : (Math.abs(c.speed.pts[0].v - 1) > 0.01 ? el('span', { class: 'badge' }, +c.speed.pts[0].v.toFixed(2) + 'x') : null));
    e.dataset.id = c.id;
    clipEls.set(c.id, e); trackMain.append(e);
    drawThumbs(e.querySelector('canvas'), c);
    e.addEventListener('click', () => { if (suppressClick) return; select({ type: 'clip', id: c.id }); });
    e.addEventListener('pointerdown', ev => clipPointerDown(ev, c, e));
    if (sel && sel.id === c.id) {
      e.append(handle('l', c), handle('r', c));
    }
  });
  P.texts.forEach(x => {
    const e = el('div', { class: 'txt' + (sel && sel.id === x.id ? ' sel' : '') }, el('span', { class: 'lbl' }, x.text.split('\n')[0]));
    textEls.set(x.id, e); trackText.append(e);
    e.addEventListener('pointerdown', ev => textPointerDown(ev, x, e));
  });
  positionTimeline(); updateTime();
  $('#empty').style.display = P.clips.length ? 'none' : 'flex';
}
function select(s) {
  sel = s; renderTimeline();
  if (panel === 'text' && !selText()) closePanel();
  if (panel) openPanel(panel);
  syncOverlay();
}

// drag helpers -----------------------------------------------------------
function handle(side, c) {
  const h = el('div', { class: 'handle ' + side });
  h.addEventListener('pointerdown', ev => {
    ev.stopPropagation(); ev.preventDefault(); h.setPointerCapture(ev.pointerId);
    const x0 = ev.clientX, in0 = c.in, out0 = c.out, s = sources.get(c.srcId);
    const v0 = side === 'l' ? c.speed.pts[0].v : c.speed.pts[c.speed.pts.length - 1].v;
    checkpoint();
    const move = e => {
      const dt = (e.clientX - x0) / pps;
      if (side === 'l') c.in = clamp(in0 + dt * v0, 0, c.out - 0.1);
      else c.out = clamp(out0 + dt * v0, c.in + 0.1, s.dur);
      positionTimeline();
    };
    const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); changed(); };
    h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
  });
  return h;
}
function clipPointerDown(ev, c, e) {
  if (ev.target.classList.contains('handle')) return;
  const x0 = ev.clientX; let dragging = false, dx = 0;
  const timer = setTimeout(() => { dragging = true; e.classList.add('drag'); if (navigator.vibrate) navigator.vibrate(10); }, 380);
  const tm = ev2 => { if (dragging) ev2.preventDefault(); };
  const move = m => {
    if (!dragging) { if (Math.abs(m.clientX - x0) > 8) clearTimeout(timer); return; }
    dx = m.clientX - x0; e.style.transform = `translateX(${dx}px)`;
  };
  const end = () => {
    clearTimeout(timer);
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
    window.removeEventListener('touchmove', tm);
    if (dragging) {
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 250);
      const centre = parseFloat(e.style.left) + parseFloat(e.style.width) / 2 + dx;
      const { starts } = layout(P), pl = padL();
      let idx = 0;
      P.clips.forEach((o, i) => { if (o !== c && pl + (starts[i] + clipDur(o) / 2) * pps < centre) idx++; });
      const from = P.clips.indexOf(c);
      if (idx !== from) { checkpoint(); P.clips.splice(from, 1); P.clips.splice(idx, 0, c); }
      changed(true);
    }
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
  window.addEventListener('touchmove', tm, { passive: false });
}
function textPointerDown(ev, x, e) {
  ev.preventDefault();
  const rect = e.getBoundingClientRect(), x0 = ev.clientX, st0 = x.start, d0 = x.dur;
  const zone = ev.clientX - rect.left < 18 ? 'l' : rect.right - ev.clientX < 18 ? 'r' : 'm';
  let moved = false;
  e.setPointerCapture(ev.pointerId);
  const move = m => {
    const dt = (m.clientX - x0) / pps;
    if (Math.abs(m.clientX - x0) > 4 && !moved) { moved = true; checkpoint(); }
    if (!moved) return;
    if (zone === 'm') x.start = Math.max(0, st0 + dt);
    else if (zone === 'r') x.dur = Math.max(0.3, d0 + dt);
    else { const ns = clamp(st0 + dt, 0, st0 + d0 - 0.3); x.dur = d0 - (ns - st0); x.start = ns; }
    positionTimeline(); requestRender();
  };
  const up = () => {
    e.removeEventListener('pointermove', move); e.removeEventListener('pointerup', up); e.removeEventListener('pointercancel', up);
    if (!moved) select({ type: 'text', id: x.id }); else changed();
  };
  e.addEventListener('pointermove', move); e.addEventListener('pointerup', up); e.addEventListener('pointercancel', up);
}

$('#btnZoomIn').onclick = () => zoom(1.5);
$('#btnZoomOut').onclick = () => zoom(1 / 1.5);
function zoom(f) { pps = clamp(pps * f, 8, 600); renderTimeline(); setScroll(); }

// ---------------------------------------------------------------- change plumbing
let saveTimer = null;
function changed(structural = false) {
  if (sel && !(selClip() || selText())) sel = null;
  const tot = total(); if (t > tot) t = tot;
  renderTimeline(); setScroll(); fitPreview();
  if (panel) { if (panel === 'text' && !selText()) panel = null; if (panel) openPanel(panel); else closePanel(); }
  syncOverlay(); requestRender(); saveSoon();
}
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem('clipwright-project', JSON.stringify({ P, srcs: [...sources.values()].map(s => ({ id: s.id, name: s.name, type: s.type })) }, rep));
    } catch (e) { /* storage may be full or blocked */ }
  }, 500);
}

// ---------------------------------------------------------------- import
$('#btnImport').onclick = () => $('#file').click();
$('#file').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  for (const f of files) {
    busy('Importing', f.name);
    try {
      const s = await addSource(f);
      if (!P.clips.length) { P.aspect = s.h > s.w ? '9:16' : '16:9'; }
      checkpoint(); P.clips.push(newClip(s));
      persistSource(s);
      makeThumbs(s).then(() => renderTimeline());
    } catch (err) { toast(err.message, 5000); }
  }
  unbusy(); changed(true);
};

// ---------------------------------------------------------------- modal helpers
function modal(...kids) { const c = $('#modalCard'); c.innerHTML = ''; c.append(...kids.flat().filter(Boolean)); $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; }
function busy(title, sub = '') { modal(el('h2', {}, title + '…'), el('p', { class: 'dim' }, sub)); }
const unbusy = closeModal;

// ---------------------------------------------------------------- tools strip
const TOOLS = [
  ['Split', doSplit], ['Delete', doDelete], ['Trim start', () => trimTo('start')], ['Trim end', () => trimTo('end')],
  ['Move ◀', () => moveClip(-1)], ['Move ▶', () => moveClip(1)],
  ['Speed', () => togglePanel('speed')], ['Transform', () => togglePanel('tf')], ['Filter', () => togglePanel('filter')],
  ['Text', addTextTool], ['Cutout', () => togglePanel('cutout')], ['Sound', () => togglePanel('audio')], ['Fit', toggleFit],
];
const toolsEl = $('#tools');
TOOLS.forEach(([name, fn]) => toolsEl.append(el('button', { class: 'btn', 'data-tool': name, onclick: fn }, name)));

function needClip() {
  let c = selClip();
  if (!c) {
    const f = findAt(P, t);
    if (!f) { toast('Import a video first.'); return null; }
    c = f.clip; sel = { type: 'clip', id: c.id }; renderTimeline();
  }
  return c;
}
function doSplit() {
  const tx = selText();
  if (tx && t > tx.start + 0.2 && t < tx.start + tx.dur - 0.2) {
    checkpoint(); const b = clone(tx); b.id = uid(); b.start = t; b.dur = tx.start + tx.dur - t; tx.dur = t - tx.start;
    P.texts.push(b); return changed();
  }
  const f = findAt(P, t);
  if (!f) return toast('Import a video first.');
  const parts = splitClip(f.clip, f.local);
  if (!parts) return toast('Move the playhead into the clip, away from its edges, then tap Split.');
  checkpoint();
  const i = P.clips.indexOf(f.clip);
  P.clips.splice(i, 2 - 1, parts[0], parts[1]);
  sel = { type: 'clip', id: parts[1].id };
  changed(true);
}
function doDelete() {
  const c = selClip(), x = selText();
  if (!c && !x) return toast('Tap a clip or text on the timeline first.');
  checkpoint();
  if (c) P.clips = P.clips.filter(o => o !== c); else P.texts = P.texts.filter(o => o !== x);
  sel = null; changed(true);
}
function trimTo(side) {
  const c = needClip(); if (!c) return;
  const f = findAt(P, t);
  if (!f || f.clip !== c) return toast('Put the playhead inside the selected clip.');
  const parts = splitClip(c, f.local);
  if (!parts) return toast('Move the playhead further from the clip edge.');
  checkpoint();
  const keep = side === 'start' ? parts[1] : parts[0]; keep.id = c.id;
  P.clips[P.clips.indexOf(c)] = keep;
  changed(true);
}
function moveClip(d) {
  const c = needClip(); if (!c) return;
  const i = P.clips.indexOf(c), j = i + d;
  if (j < 0 || j >= P.clips.length) return;
  checkpoint(); [P.clips[i], P.clips[j]] = [P.clips[j], P.clips[i]]; changed(true);
}
function toggleFit() {
  const c = needClip(); if (!c) return;
  checkpoint(); c.fit = c.fit === 'cover' ? 'contain' : 'cover';
  toast(c.fit === 'cover' ? 'Fill: video crops to fill the frame.' : 'Fit: whole video shown, with bars if needed.');
  changed();
}
function addTextTool() {
  checkpoint();
  const x = newText(clamp(t, 0, Math.max(0, total() - 0.5)), 3);
  P.texts.push(x); sel = { type: 'text', id: x.id }; panel = 'text'; changed(true);
}

// ---------------------------------------------------------------- sheet panels
function closePanel() { panel = null; panelRefresh = null; $('#sheet').hidden = true; syncOverlay(); fitPreview(); }
function togglePanel(name) {
  if (name !== 'aspect' && name !== 'menu' && !needClip()) return;
  if (panel === name) return closePanel();
  openPanel(name);
}
function head(title) {
  return el('h3', {}, title, el('span', { class: 'sp' }), el('button', { class: 'btn', onclick: closePanel }, 'Done'));
}
function slider({ label, min, max, step, value, fmt = v => v, oninput, extra }) {
  const val = el('span', { class: 'val' }, fmt(value));
  const inp = el('input', { type: 'range', min, max, step, value });
  inp.addEventListener('input', () => { val.textContent = fmt(+inp.value); oninput(+inp.value); });
  return { root: el('div', { class: 'row' }, el('label', {}, label), inp, val, extra), set(v) { inp.value = v; val.textContent = fmt(v); } };
}
function chips(options, current, pick) {
  return el('div', { class: 'chips' }, options.map(([val, label]) => el('button', { class: 'chip' + (val === current ? ' on' : ''), onclick: () => pick(val) }, label)));
}
function openPanel(name) {
  panel = name; panelRefresh = null;
  const sh = $('#sheet'); sh.innerHTML = ''; sh.hidden = false;
  const builders = { speed: speedPanel, tf: tfPanel, filter: filterPanel, text: textPanel, cutout: cutoutPanel, audio: audioPanel, aspect: aspectPanel, menu: menuPanel };
  const node = builders[name]();
  if (node) sh.append(node);
  syncOverlay(); fitPreview();
}

// ----- aspect / project
function aspectPanel() {
  return el('div', {}, head('Aspect ratio & background'),
    chips(Object.keys(ASPECTS).map(a => [a, a]), P.aspect, a => { checkpoint(); P.aspect = a; changed(); }),
    el('div', { class: 'row' }, el('label', {}, 'Background'), el('input', { type: 'color', value: P.bg, oninput: e => { checkpoint('bg'); P.bg = e.target.value; requestRender(); saveSoon(); } })),
    el('p', { class: 'note' }, '16:9 for YouTube, 9:16 for TikTok/Reels/Shorts, 1:1 and 4:5 for Instagram feed.'));
}

// ----- transform + keyframes (clips and text share this)
function target() {
  const c = selClip(), x = selText();
  if (c) { const st = layout(P).starts[P.clips.indexOf(c)]; return { tf: c.tf, st, dur: clipDur(c) }; }
  if (x) return { tf: x.tf, st: x.start, dur: x.dur };
  return null;
}
function tfBlock() {
  const rows = {};
  const lt = () => { const g = target(); return clamp(t - g.st, 0, g.dur); };
  const wrap = el('div', {});
  for (const k of PROPS) {
    const info = PROP_INFO[k];
    const kb = el('button', { class: 'kf', 'aria-label': 'Keyframe ' + info.label, onclick: () => { const g = target(); checkpoint(); toggleKf(g.tf, k, lt()); refresh(); requestRender(); saveSoon(); } });
    const sl = slider({
      label: info.label, min: info.min, max: info.max, step: info.step, value: 0, fmt: info.fmt, extra: kb,
      oninput: v => { const g = target(); checkpoint('tf' + k); setProp(g.tf, k, v, lt()); refresh(); requestRender(); saveSoon(); },
    });
    rows[k] = { sl, kb }; wrap.append(sl.root);
  }
  const bar = el('div', { class: 'chips' },
    el('button', { class: 'chip', onclick: () => { const g = target(); checkpoint(); addAllKf(g.tf, lt()); refresh(); saveSoon(); toast('Keyframes added at the playhead.'); } }, '◆ Keyframe all here'),
    el('button', { class: 'chip', onclick: () => { const g = target(); checkpoint(); clearKf(g.tf, lt()); refresh(); requestRender(); saveSoon(); } }, 'Clear keyframes'),
    el('button', { class: 'chip', onclick: () => { const g = target(); checkpoint(); g.tf.ease = !g.tf.ease; refresh(); requestRender(); saveSoon(); } }, 'Easing: '));
  const easeBtn = bar.lastChild;
  const resetBtn = el('button', { class: 'chip', onclick: () => { const g = target(); checkpoint(); Object.assign(g.tf, { x: 0, y: 0, s: 1, r: 0, o: 1 }); for (const k of PROPS) g.tf.kf[k] = []; refresh(); requestRender(); saveSoon(); } }, 'Reset');
  bar.append(resetBtn);
  function refresh() {
    const g = target(); if (!g) return;
    const cur = tfAt(g.tf, lt());
    for (const k of PROPS) {
      rows[k].sl.set(cur[k]);
      rows[k].kb.className = 'kf' + (g.tf.kf[k].length ? ' has' : '') + (hasKfAt(g.tf, k, lt()) ? ' at' : '');
    }
    easeBtn.textContent = 'Easing: ' + (g.tf.ease ? 'smooth' : 'linear');
  }
  wrap.append(bar);
  refresh();
  return { root: wrap, refresh };
}
function tfPanel() {
  const b = tfBlock(); panelRefresh = b.refresh;
  return el('div', {}, head('Position · size · rotation · opacity'), b.root,
    el('p', { class: 'note' }, 'Keyframes: move the playhead, change a slider, then tap the ◆ button next to it. Once a property has a ◆, every change at a new time adds another keyframe and the value animates between them. You can also drag (move) and pinch (size, rotate) directly on the preview.'));
}

// ----- speed
const SPEED_PRESETS = {
  'Ramp up': [[0, 0.5], [1, 3]], 'Ramp down': [[0, 3], [1, 0.5]],
  'Slow-mo dip': [[0, 1], [0.35, 1], [0.5, 0.25], [0.65, 1], [1, 1]],
  'Hype': [[0, 2], [0.4, 0.3], [0.6, 0.3], [1, 2]],
  'Pulse': [[0, 1], [0.25, 0.3], [0.5, 2.5], [0.75, 0.3], [1, 1]],
};
const SPD_MIN = 0.1, SPD_MAX = 8;
const vToY = (v, h) => (1 - (Math.log(clamp(v, SPD_MIN, SPD_MAX) / SPD_MIN) / Math.log(SPD_MAX / SPD_MIN))) * h;
const yToV = (y, h) => SPD_MIN * Math.pow(SPD_MAX / SPD_MIN, 1 - clamp(y / h, 0, 1));
function speedPanel() {
  const c = selClip(); if (!c) return null;
  const durLbl = el('span', { class: 'dim' });
  const cv = el('canvas', { id: 'curve' });
  const draw = () => {
    const w = cv.clientWidth, h = cv.clientHeight, dpr = devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = h * dpr;
    const x = cv.getContext('2d'); x.scale(dpr, dpr);
    x.strokeStyle = '#2b323b'; x.fillStyle = '#8b94a1'; x.font = '10px sans-serif'; x.lineWidth = 1;
    for (const v of [0.25, 0.5, 1, 2, 4]) { const y = vToY(v, h); x.beginPath(); x.moveTo(0, y); x.lineTo(w, y); x.stroke(); x.fillText(v + 'x', 4, y - 3); }
    const pts = c.speed.pts;
    x.strokeStyle = '#f2b441'; x.lineWidth = 2.5; x.beginPath();
    pts.forEach((p, i) => { const px = p.u * (w - 24) + 12, py = vToY(p.v, h); i ? x.lineTo(px, py) : x.moveTo(px, py); });
    x.stroke();
    pts.forEach(p => { x.beginPath(); x.arc(p.u * (w - 24) + 12, vToY(p.v, h), 8, 0, 7); x.fillStyle = '#f2b441'; x.fill(); x.strokeStyle = '#1a1203'; x.lineWidth = 2; x.stroke(); });
    durLbl.textContent = 'Clip length: ' + clipDur(c).toFixed(2) + 's';
  };
  const setFlat = v => { c.speed.pts = [{ u: 0, v }, { u: 1, v }]; };
  const commit = () => { renderTimeline(); setScroll(); requestRender(); saveSoon(); draw(); };
  let drag = null, lastTap = 0;
  const pos = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }; };
  cv.addEventListener('pointerdown', e => {
    try { cv.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    const p = pos(e), pts = c.speed.pts;
    let hit = pts.findIndex(q => Math.hypot(q.u * (p.w - 24) + 12 - p.x, vToY(q.v, p.h) - p.y) < 22);
    checkpoint();
    if (hit >= 0 && performance.now() - lastTap < 350 && hit > 0 && hit < pts.length - 1) { pts.splice(hit, 1); lastTap = 0; return commit(); }
    lastTap = performance.now();
    if (hit < 0) {
      const u = clamp((p.x - 12) / (p.w - 24), 0.02, 0.98);
      pts.push({ u, v: yToV(p.y, p.h) }); pts.sort((a, b) => a.u - b.u); hit = pts.findIndex(q => q.u === u);
    }
    drag = hit; commit();
  });
  cv.addEventListener('pointermove', e => {
    if (drag == null) return;
    const p = pos(e), pts = c.speed.pts, q = pts[drag];
    q.v = yToV(p.y, p.h);
    if (drag > 0 && drag < pts.length - 1) q.u = clamp((p.x - 12) / (p.w - 24), pts[drag - 1].u + 0.01, pts[drag + 1].u - 0.01);
    commit();
  });
  const end = () => { drag = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  const flat = isConstSpeed(c) ? c.speed.pts[0].v : 1;
  const sl = slider({
    label: 'Speed', min: 0, max: 1, step: 0.001, value: Math.log(flat / SPD_MIN) / Math.log(SPD_MAX / SPD_MIN),
    fmt: x => (SPD_MIN * Math.pow(SPD_MAX / SPD_MIN, x)).toFixed(2) + 'x',
    oninput: x => { checkpoint('spd'); setFlat(+(SPD_MIN * Math.pow(SPD_MAX / SPD_MIN, x)).toFixed(3)); commit(); },
  });
  const node = el('div', {}, head('Speed'), sl.root,
    chips([0.25, 0.5, 1, 2, 4].map(v => [v, v + 'x']), isConstSpeed(c) ? flat : -1, v => { checkpoint(); setFlat(v); commit(); openPanel('speed'); }),
    el('div', { class: 'note' }, el('b', {}, 'Speed curve'), ' drag points up (faster) or down (slower). Tap empty space to add a point, double-tap a point to remove it. Left = start of clip.'),
    cv,
    el('div', { class: 'chips hscroll' }, Object.entries(SPEED_PRESETS).map(([n, pts]) => el('button', { class: 'chip', onclick: () => { checkpoint(); c.speed.pts = pts.map(([u, v]) => ({ u, v })); commit(); openPanel('speed'); } }, n))),
    durLbl,
    el('p', { class: 'note' }, 'Sound follows the speed (pitch changes with it, like tape). Speeds outside 0.5x–2x are silent in the preview but are in the export.'));
  requestAnimationFrame(draw);
  return node;
}

// ----- filters
function filterPanel() {
  const c = selClip(); if (!c) return null;
  const f = c.filter;
  const s = (label, k, min, max) => slider({ label, min, max, step: 0.01, value: f[k], fmt: v => v.toFixed(2), oninput: v => { checkpoint('f' + k); f[k] = v; requestRender(); saveSoon(); } }).root;
  return el('div', {}, head('Filters'),
    el('div', { class: 'chips hscroll' }, Object.keys(FILTERS).map(n => el('button', { class: 'chip' + (f.name === n ? ' on' : ''), onclick: () => { checkpoint(); c.filter = { ...defaultFilter(), name: n }; requestRender(); openPanel('filter'); saveSoon(); } }, n === 'none' ? 'Original' : n[0].toUpperCase() + n.slice(1)))),
    slider({ label: 'Strength', min: 0, max: 1, step: 0.01, value: f.amt, fmt: v => Math.round(v * 100) + '%', oninput: v => { checkpoint('famt'); f.amt = v; requestRender(); saveSoon(); } }).root,
    s('Brightness', 'b', -0.5, 0.5), s('Contrast', 'c', -0.5, 0.5), s('Saturation', 's', -1, 1), s('Warmth', 'w', -1, 1), s('Vignette', 'v', 0, 1));
}

// ----- text
function textPanel() {
  const x = selText(); if (!x) return null;
  const upd = (k, v, key) => { checkpoint(key || 'tx' + k); x[k] = v; requestRender(); saveSoon(); const l = textEls.get(x.id); if (l && k === 'text') l.querySelector('.lbl').textContent = v.split('\n')[0]; };
  const tf = tfBlock(); panelRefresh = tf.refresh;
  return el('div', {}, head('Text'),
    el('textarea', { id: 'txIn', oninput: e => upd('text', e.target.value) }, x.text),
    el('div', { class: 'chips hscroll' }, Object.keys(FONTS).map(f => el('button', { class: 'chip' + (x.font === f ? ' on' : ''), style: `font-family:${FONTS[f]}`, onclick: () => { upd('font', f, ''); openPanel('text'); } }, f))),
    slider({ label: 'Text size', min: 0.02, max: 0.3, step: 0.005, value: x.size, fmt: v => Math.round(v * 100), oninput: v => upd('size', v) }).root,
    slider({ label: 'Duration', min: 0.5, max: Math.max(10, x.dur), step: 0.1, value: x.dur, fmt: v => v.toFixed(1) + 's', oninput: v => { upd('dur', v); positionTimeline(); } }).root,
    el('div', { class: 'row' }, el('label', {}, 'Colour'), el('input', { type: 'color', value: x.color, oninput: e => upd('color', e.target.value) }),
      el('label', { style: 'width:auto' }, 'Outline'), el('input', { type: 'color', value: x.strokeColor, oninput: e => upd('strokeColor', e.target.value) }),
      el('label', { style: 'width:auto' }, 'Box'), el('input', { type: 'color', value: x.bgColor, oninput: e => upd('bgColor', e.target.value) })),
    el('div', { class: 'chips' },
      el('button', { class: 'chip' + (x.bold ? ' on' : ''), onclick: () => { upd('bold', !x.bold, ''); openPanel('text'); } }, 'Bold'),
      el('button', { class: 'chip' + (x.stroke ? ' on' : ''), onclick: () => { upd('stroke', !x.stroke, ''); openPanel('text'); } }, 'Outline'),
      el('button', { class: 'chip' + (x.bg ? ' on' : ''), onclick: () => { upd('bg', !x.bg, ''); openPanel('text'); } }, 'Box')),
    el('h3', { style: 'margin-top:14px' }, 'Move, resize, rotate, fade (keyframes)'), tf.root);
}

// ----- sound
function audioPanel() {
  const c = selClip(); if (!c) return null;
  const s = sources.get(c.srcId);
  const node = el('div', {}, head('Sound'),
    slider({ label: 'Volume', min: 0, max: 1, step: 0.01, value: c.vol, fmt: v => Math.round(v * 100) + '%', oninput: v => { checkpoint('vol'); c.vol = v; if (activeVid) activeVid.volume = v; saveSoon(); } }).root,
    el('p', { class: 'note' }, s && s.hasAudio ? 'Save this clip’s sound as an audio file (with your trim and speed applied):' : 'This clip has no sound track.'),
    el('div', { class: 'btns' },
      el('button', { class: 'btn', disabled: !(s && s.hasAudio), onclick: () => exportSound(false) }, 'Sound of this clip'),
      el('button', { class: 'btn', onclick: () => exportSound(true) }, 'Sound of whole project')));
  return node;
}
async function exportSound(whole) {
  const c = selClip();
  const proj = whole ? P : { ...P, clips: [{ ...clone(c), vol: Math.max(c.vol, 0.0001) }], texts: [] };
  busy('Extracting sound', 'This stays on your device.');
  try {
    const buf = await renderAudio(proj);
    if (!buf) throw new Error('There is no sound to export.');
    let file = null; try { file = await encodeM4a(buf); } catch (e) { console.warn(e); }
    const wav = new File([encodeWav(buf)], 'sound.wav', { type: 'audio/wav' });
    showResult('Sound ready', [file, wav].filter(Boolean), file ? 'M4A is small and plays everywhere. WAV is lossless.' : 'This Safari cannot make M4A, so you get lossless WAV.');
  } catch (e) { modal(el('h2', {}, 'Could not extract sound'), el('p', {}, e.message), el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Close'))); }
}

// ----- cutout
const cut = { taps: [], tapT: null, nx: [] , cancel: false };
function clearTapsIfMoved() { if (cut.taps.length && Math.abs(t - cut.tapT) > 0.03) { cut.taps = []; cut.nx = []; syncOverlay(); if (panel === 'cutout') openPanel('cutout'); } }
function cutoutPanel() {
  const c = selClip(); if (!c) return null;
  const co = c.cutout && cuts.get(c.cutout);
  if (!co) {
    return el('div', {}, head('Remove background'),
      el('p', { class: 'note' }, el('b', {}, '1. '), 'Move the playhead to a frame where the object is clearly visible. ', el('b', {}, '2. '), 'Tap the object in the preview (tap more spots on it if it is large, like a car with a dark roof). ', el('b', {}, '3. '), 'Tap Cut out.'),
      el('p', { class: 'note' }, cut.taps.length ? `${cut.taps.length} tap${cut.taps.length > 1 ? 's' : ''} placed.` : 'No taps yet.'),
      el('div', { class: 'btns' },
        el('button', { class: 'btn', onclick: () => { cut.taps = []; cut.nx = []; syncOverlay(); openPanel('cutout'); } }, 'Clear taps'),
        el('button', { class: 'btn primary', disabled: !cut.taps.length, onclick: runCutout }, 'Cut out')),
      el('p', { class: 'note' }, 'Works on cars, planes, people, pets and most objects. It processes about 12 frames per second of video on your device, so a 10 s clip takes a while (more on iPad Air than on iPhone 17). Best on clips under 30 s. If you trim the clip outward later, run it again.'));
  }
  return el('div', {}, head('Background removed'),
    el('div', { class: 'chips' },
      el('button', { class: 'chip' + (co.on ? ' on' : ''), onclick: () => { co.on = !co.on; requestRender(); openPanel('cutout'); } }, co.on ? 'Cutout on' : 'Cutout off')),
    el('p', { class: 'note' }, 'Behind the object:'),
    chips([['color', 'Solid colour'], ['blur', 'Blurred original']], co.mode, m => { co.mode = m; requestRender(); openPanel('cutout'); }),
    co.mode === 'color' ? el('div', { class: 'row' }, el('label', {}, 'Colour'), el('input', { type: 'color', value: co.color, oninput: e => { co.color = e.target.value; requestRender(); } })) : null,
    el('p', { class: 'note' }, 'Tip: use Transform to move/scale just the object over the backdrop, with keyframes for movement.'),
    el('div', { class: 'btns' },
      el('button', { class: 'btn', onclick: () => { checkpoint(); c.cutout = null; cut.taps = []; changed(); openPanel('cutout'); } }, 'Redo cutout'),
      el('button', { class: 'btn danger', onclick: () => { checkpoint(); c.cutout = null; changed(); } }, 'Remove cutout')));
}
async function runCutout() {
  const c = selClip(), f = findAt(P, t);
  if (!c || !f || f.clip !== c || !cut.taps.length) return;
  cut.cancel = false;
  const bar = el('i'), sub = el('p', { class: 'dim' }, 'Starting…');
  modal(el('h2', {}, 'Cutting out the object'), sub, el('div', { class: 'bar' }, bar),
    el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: () => { cut.cancel = true; } }, 'Cancel')));
  try {
    const co = await buildCutout({
      srcId: c.srcId, inT: c.in, outT: c.out, tTap: cut.tapT, pts: cut.taps, fps: 12,
      onProgress: p => { bar.style.width = Math.round(p * 100) + '%'; sub.textContent = Math.round(p * 100) + '% — keep this screen open'; },
      onStatus: s => { sub.textContent = s; }, shouldCancel: () => cut.cancel,
    });
    cuts.set(co.id, co); checkpoint(); c.cutout = co.id; cut.taps = []; cut.nx = [];
    closeModal(); changed(); openPanel('cutout'); toast('Done. Scrub through to check the edges.');
  } catch (e) {
    if (e.message === 'cancelled') closeModal();
    else modal(el('h2', {}, 'Cutout failed'), el('p', {}, String(e.message || e)), el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Close')));
  }
}

// ----- preview overlay: tap targets (cutout) and drag/pinch (transform/text)
const overlay = $('#overlay');
function syncOverlay() {
  overlay.innerHTML = '';
  const active = panel === 'cutout' && selClip() && !(selClip().cutout) || panel === 'tf' || panel === 'text';
  overlay.classList.toggle('on', !!active);
  if (panel === 'cutout' && selClip() && !selClip().cutout)
    cut.nx.forEach(p => overlay.append(el('div', { class: 'dot', style: `left:${p.x * 100}%;top:${p.y * 100}%` })));
}
const ptrs = new Map(); let gest = null;
overlay.addEventListener('pointerdown', e => {
  try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const g = target();
  if (panel === 'cutout') { cutoutTap(e); return; }
  if (!g) return;
  const lt = clamp(t - g.st, 0, g.dur), cur = tfAt(g.tf, lt);
  gest = { cur, lt, g, x0: e.clientX, y0: e.clientY, start: null };
  checkpoint();
});
overlay.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId) || !gest) return;
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const r = overlay.getBoundingClientRect(), { g, lt, cur } = gest;
  const pts = [...ptrs.values()];
  if (pts.length === 1) {
    setProp(g.tf, 'x', clamp(cur.x + (e.clientX - gest.x0) / r.width, -1.5, 1.5), lt);
    setProp(g.tf, 'y', clamp(cur.y + (e.clientY - gest.y0) / r.height, -1.5, 1.5), lt);
  } else if (pts.length >= 2) {
    const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), a = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
    if (!gest.start) gest.start = { d, a };
    setProp(g.tf, 's', clamp(cur.s * d / gest.start.d, 0.05, 4), lt);
    setProp(g.tf, 'r', cur.r + (a - gest.start.a) * 180 / Math.PI, lt);
  }
  if (panelRefresh) panelRefresh(); requestRender();
});
const upG = e => {
  ptrs.delete(e.pointerId);
  if (gest && ptrs.size === 1) { const g = gest.g, lt = gest.lt; const p = [...ptrs.values()][0]; gest = { cur: tfAt(g.tf, lt), lt, g, x0: p.x, y0: p.y, start: null }; }
  if (!ptrs.size) { gest = null; saveSoon(); }
};
overlay.addEventListener('pointerup', upG); overlay.addEventListener('pointercancel', upG);

function cutoutTap(e) {
  const c = selClip(), f = findAt(P, t), s = c && sources.get(c.srcId);
  if (!c || !f || f.clip !== c || !s) return toast('Put the playhead on the selected clip.');
  const r = overlay.getBoundingClientRect(), nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
  const tfv = tfAt(c.tf, f.local), g = layerGeom(s.w, s.h, R.W, R.H, c.fit, tfv);
  const dx = nx * R.W - g.cx, dy = ny * R.H - g.cy, co = Math.cos(g.th), si = Math.sin(g.th);
  const u = (dx * co + dy * si) / (g.cw * g.s) + 0.5, v = (-dx * si + dy * co) / (g.ch * g.s) + 0.5;
  if (u < 0 || u > 1 || v < 0 || v > 1) return toast('Tap on the video.');
  if (cut.tapT == null || Math.abs(cut.tapT - t) > 0.03 || !cut.taps.length) { cut.taps = []; cut.nx = []; }
  cut.tapT = t; cut.taps.push({ x: u, y: v }); cut.nx.push({ x: nx, y: ny });
  syncOverlay(); openPanel('cutout');
}

// ---------------------------------------------------------------- menu
function menuPanel() {
  return el('div', {}, head('Menu'),
    el('div', { class: 'btns' },
      el('button', { class: 'btn', onclick: () => { closePanel(); openAspect(); } }, 'Aspect & background'),
      el('button', { class: 'btn danger', onclick: newProjectConfirm }, 'New project')),
    el('p', { class: 'note' }, el('b', {}, 'Private: '), 'videos are read, edited and exported on this device. Nothing is uploaded. Imported files are copied into this app’s private storage so your project survives a reload; “New project” clears them.'),
    el('p', { class: 'note' }, el('b', {}, 'Tip: '), 'In Safari tap Share → Add to Home Screen to run this as a full-screen app that also works offline after the first load.'),
    el('p', { class: 'note' }, el('b', {}, 'Limits: '), 'Keep the screen on and the app in the foreground while exporting. 4K at 60 fps is the heaviest setting and may not work on every device; if it fails, try 4K at 30 or 1440p at 60.'));
}
$('#btnMenu').onclick = () => (panel === 'menu' ? closePanel() : openPanel('menu'));
function openAspect() { openPanel('aspect'); }
$('#btnAspect').onclick = () => (panel === 'aspect' ? closePanel() : openAspect());
function newProjectConfirm() {
  modal(el('h2', {}, 'Start a new project?'), el('p', {}, 'This removes the current project and its imported copies from this device.'),
    el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Cancel'),
      el('button', { class: 'btn danger', onclick: async () => { closeModal(); stop(); P = newProject(); sources.clear(); cuts.clear(); hist.undo = []; hist.redo = []; sel = null; t = 0; panel = null; $('#sheet').hidden = true; await forgetSources(new Set()); localStorage.removeItem('clipwright-project'); changed(true); } }, 'Remove everything')));
}

// ---------------------------------------------------------------- undo / redo buttons
$('#btnUndo').onclick = undo; $('#btnRedo').onclick = redo;

// ---------------------------------------------------------------- export
let exportOpts = { short: 1080, fps: 60, boost: false };
$('#btnExport').onclick = () => {
  if (!P.clips.length) return toast('Import a video first.');
  stop(); showExport();
};
function showExport() {
  const o = exportOpts;
  const sizes = [[720, '720p'], [1080, '1080p'], [1440, '1440p'], [2160, '4K']];
  const { W, H } = outputSize(P.aspect, o.short);
  const heavy = o.short >= 2160 && o.fps >= 60;
  modal(el('h2', {}, 'Export video'),
    el('p', { class: 'note' }, 'Resolution'), chips(sizes, o.short, v => { o.short = v; showExport(); }),
    el('p', { class: 'note' }, 'Frame rate'), chips([[24, '24'], [30, '30'], [60, '60 fps']], o.fps, v => { o.fps = v; showExport(); }),
    el('p', { class: 'note' }, 'Quality'), chips([[false, 'Standard'], [true, 'High (bigger file)']], o.boost, v => { o.boost = v; showExport(); }),
    el('p', { class: 'note' }, `Output: ${W}×${H} MP4, ${o.fps} fps, ${P.aspect}, ${total().toFixed(1)}s. No watermark.`),
    heavy ? el('p', { class: 'note' }, el('b', {}, 'Heads-up: '), '4K at 60 fps is the heaviest option. It can run out of memory or time on some devices. If it fails, use 4K at 30 or 1440p at 60.') : null,
    el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Cancel'), el('button', { class: 'btn primary', onclick: startExport }, 'Export')));
}
async function startExport() {
  let cancelled = false, wake = null;
  const bar = el('i'), sub = el('p', { class: 'dim' }, 'Starting…'), pct = el('p', {}, '0%');
  modal(el('h2', {}, 'Exporting…'), sub, el('div', { class: 'bar' }, bar), pct,
    el('p', { class: 'note' }, 'Keep this screen open and Safari in front until it finishes.'),
    el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: () => { cancelled = true; } }, 'Cancel')));
  try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) { /* optional */ }
  const t0x = performance.now();
  try {
    const res = await exportVideo(clone(P), {
      ...exportOpts, isCancelled: () => cancelled, onStatus: s => { sub.textContent = s; },
      onProgress: p => {
        bar.style.width = Math.round(p * 100) + '%';
        const el_ = (performance.now() - t0x) / 1000, eta = p > 0.02 ? el_ / p - el_ : null;
        pct.textContent = Math.round(p * 100) + '%' + (eta ? ` · about ${Math.ceil(eta)}s left` : '');
      },
    });
    showResult('Export finished', [res.file], `${res.W}×${res.H} · ${res.fps} fps · ${res.codec}${res.note}`);
  } catch (e) {
    if (e.message === 'cancelled') closeModal();
    else modal(el('h2', {}, 'Export failed'), el('p', {}, String(e.message || e)), el('p', { class: 'note' }, 'Try a lower resolution or frame rate, or a shorter project.'), el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Close')));
  } finally { try { wake && wake.release(); } catch (e) { /* */ } }
}
function showResult(title, files, note) {
  const rows = files.map(f => {
    const url = URL.createObjectURL(f), mb = (f.size / 1048576).toFixed(1) + ' MB';
    const canShare = navigator.canShare && navigator.canShare({ files: [f] });
    return el('div', { style: 'margin:10px 0' }, el('div', { class: 'note' }, f.name + ' · ' + mb),
      el('div', { class: 'btns', style: 'margin-top:4px' },
        canShare ? el('button', { class: 'btn primary', onclick: async () => { try { await navigator.share({ files: [f] }); } catch (e) { /* user closed the sheet */ } } }, 'Save / Share') : null,
        el('a', { class: 'btn', href: url, download: f.name, style: 'text-decoration:none;text-align:center' }, 'Download')));
  });
  modal(el('h2', {}, title), el('p', { class: 'note' }, note), rows,
    el('p', { class: 'note' }, 'On iPhone/iPad choose “Save Video” in the share sheet to put it in Photos.'),
    el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: closeModal }, 'Close')));
}

// ---------------------------------------------------------------- startup (restore project)
(async function init() {
  fitPreview();
  try {
    const raw = localStorage.getItem('clipwright-project');
    if (raw) {
      const d = JSON.parse(raw); P = d.P;
      for (const m of d.srcs) { try { const s = await restoreSource(m); makeThumbs(s).then(renderTimeline); } catch (e) { console.warn('restore', m.name, e); } }
      P.clips = P.clips.filter(c => sources.has(c.srcId));
      P.clips.forEach(c => { c.cutout = null; });
    }
  } catch (e) { console.warn(e); P = newProject(); }
  changed(true);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
