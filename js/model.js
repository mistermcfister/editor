// Project data, timing maths (incl. non-linear speed) and keyframes.
export const uid = () => Math.random().toString(36).slice(2, 9);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const ASPECTS = {
  '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5],
  '3:4': [3, 4], '4:3': [4, 3], '21:9': [21, 9],
};
export const PROPS = ['x', 'y', 's', 'r', 'o'];
export const PROP_INFO = {
  x: { label: 'Position X', min: -1, max: 1, step: 0.005, fmt: v => Math.round(v * 100) + '%' },
  y: { label: 'Position Y', min: -1, max: 1, step: 0.005, fmt: v => Math.round(v * 100) + '%' },
  s: { label: 'Size', min: 0.05, max: 4, step: 0.01, fmt: v => Math.round(v * 100) + '%' },
  r: { label: 'Rotation', min: -360, max: 360, step: 1, fmt: v => Math.round(v) + '°' },
  o: { label: 'Opacity', min: 0, max: 1, step: 0.01, fmt: v => Math.round(v * 100) + '%' },
};

// Cutout masks live outside the project JSON (they are big). Clips refer to them by id.
export const cuts = new Map();

export const defaultTf = () => ({
  x: 0, y: 0, s: 1, r: 0, o: 1, ease: true,
  kf: { x: [], y: [], s: [], r: [], o: [] },
});
export const defaultFilter = () => ({ name: 'none', amt: 1, b: 0, c: 0, s: 0, w: 0, v: 0 });
export const newProject = () => ({ aspect: '16:9', fps: 60, bg: '#000000', clips: [], texts: [] });
export const newClip = (src, inT = 0, outT = src.dur) => ({
  id: uid(), srcId: src.id, in: inT, out: outT,
  speed: { pts: [{ u: 0, v: 1 }, { u: 1, v: 1 }] },
  filter: defaultFilter(), vol: 1, fit: 'contain', tf: defaultTf(), cutout: null,
});
export const newText = (start, dur = 3) => ({
  id: uid(), start, dur, text: 'Your text', font: 'sans', size: 0.07, color: '#ffffff',
  bg: false, bgColor: '#000000', stroke: true, strokeColor: '#000000', bold: true, tf: defaultTf(),
});

export const clone = o => JSON.parse(JSON.stringify(o, (k, v) => (k[0] === '_' ? undefined : v)));

// ---------- keyframes ----------
export function evalTrack(tr, base, t, ease = true) {
  if (!tr.length) return base;
  if (t <= tr[0].t) return tr[0].v;
  const last = tr[tr.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 0; i < tr.length - 1; i++) {
    const a = tr[i], b = tr[i + 1];
    if (t >= a.t && t <= b.t) {
      let f = (t - a.t) / (b.t - a.t || 1);
      if (ease) f = f * f * (3 - 2 * f);
      return a.v + (b.v - a.v) * f;
    }
  }
  return base;
}
export function tfAt(tf, t) {
  const o = {};
  for (const k of PROPS) o[k] = evalTrack(tf.kf[k], tf[k], t, tf.ease);
  return o;
}
const near = (p, t) => Math.abs(p.t - t) < 0.03;
function upsert(tr, t, v) {
  const e = tr.find(p => near(p, t));
  if (e) e.v = v; else { tr.push({ t, v }); tr.sort((a, b) => a.t - b.t); }
}
export function setProp(tf, k, v, t) {
  if (tf.kf[k].length) upsert(tf.kf[k], t, v); else tf[k] = v;
}
export function hasKfAt(tf, k, t) { return tf.kf[k].some(p => near(p, t)); }
export function toggleKf(tf, k, t) {
  const cur = evalTrack(tf.kf[k], tf[k], t, tf.ease);
  const tr = tf.kf[k];
  const i = tr.findIndex(p => near(p, t));
  if (i >= 0) { tr.splice(i, 1); if (!tr.length) tf[k] = cur; } else upsert(tr, t, cur);
}
export function addAllKf(tf, t) {
  const cur = tfAt(tf, t);
  for (const k of PROPS) upsert(tf.kf[k], t, cur[k]);
}
export function clearKf(tf, t) {
  const cur = tfAt(tf, t);
  for (const k of PROPS) { tf[k] = cur[k]; tf.kf[k] = []; }
}
export const anyKf = tf => PROPS.some(k => tf.kf[k].length);

// ---------- speed (non-linear) ----------
export function speedAtU(pts, u) {
  if (u <= pts[0].u) return pts[0].v;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (u <= b.u) { const f = (u - a.u) / (b.u - a.u || 1); return a.v + (b.v - a.v) * f; }
  }
  return pts[pts.length - 1].v;
}
export function timing(c) {
  const key = c.in + '|' + c.out + '|' + JSON.stringify(c.speed.pts);
  if (c._tk === key) return c._tm;
  const N = 240, span = Math.max(1e-3, c.out - c.in), T = new Float64Array(N + 1);
  for (let i = 0; i < N; i++) {
    const v = Math.max(0.05, speedAtU(c.speed.pts, (i + 0.5) / N));
    T[i + 1] = T[i] + (span / N) / v;
  }
  c._tk = key; c._tm = { dur: T[N], T, N, span };
  return c._tm;
}
export const clipDur = c => timing(c).dur;
export function localToU(c, t) {
  const { dur, T, N } = timing(c);
  if (t <= 0) return 0;
  if (t >= dur) return 1;
  let lo = 0, hi = N;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m; }
  return (lo + (t - T[lo]) / (T[lo + 1] - T[lo] || 1)) / N;
}
export const localToSrc = (c, t) => c.in + localToU(c, t) * (c.out - c.in);
export const speedAt = (c, t) => speedAtU(c.speed.pts, localToU(c, t));
export function srcToLocal(c, ts) {
  const { dur, T, N, span } = timing(c);
  const u = clamp((ts - c.in) / span, 0, 1) * N;
  const i = Math.min(N - 1, Math.floor(u));
  return T[i] + (T[i + 1] - T[i]) * (u - i);
}
export const isConstSpeed = c => c.speed.pts.every(p => Math.abs(p.v - c.speed.pts[0].v) < 1e-6);

// ---------- layout ----------
export function layout(p) {
  const starts = []; let t = 0;
  for (const c of p.clips) { starts.push(t); t += clipDur(c); }
  return { starts, total: t };
}
export function findAt(p, t) {
  const { starts, total } = layout(p);
  if (!p.clips.length) return null;
  if (t >= total - 1e-6) t = Math.max(0, total - 1e-4);
  let i = starts.length - 1;
  while (i > 0 && starts[i] > t + 1e-9) i--;
  const clip = p.clips[i];
  return { i, clip, start: starts[i], local: clamp(t - starts[i], 0, clipDur(clip)) };
}

// ---------- splitting ----------
function sliceCurve(pts, u0, u1) {
  const out = [{ u: 0, v: speedAtU(pts, u0) }];
  for (const p of pts) if (p.u > u0 + 1e-4 && p.u < u1 - 1e-4) out.push({ u: (p.u - u0) / (u1 - u0), v: p.v });
  out.push({ u: 1, v: speedAtU(pts, u1) });
  return out;
}
function sliceTf(tf, t0, t1) {
  const o = clone(tf);
  const cur = tfAt(tf, t0), end = tfAt(tf, t1);
  for (const k of PROPS) {
    if (!tf.kf[k].length) continue;
    const mid = tf.kf[k].filter(p => p.t > t0 + 0.03 && p.t < t1 - 0.03).map(p => ({ t: p.t - t0, v: p.v }));
    o.kf[k] = [{ t: 0, v: cur[k] }, ...mid, { t: t1 - t0, v: end[k] }];
  }
  return o;
}
// Split a clip at local time t. Returns [left, right] or null when too close to an edge.
export function splitClip(c, t) {
  const d = clipDur(c);
  if (t < 0.1 || t > d - 0.1) return null;
  const u = localToU(c, t), ts = c.in + u * (c.out - c.in);
  const a = clone(c), b = clone(c);
  a.out = ts; b.in = ts; b.id = uid();
  a.speed.pts = sliceCurve(c.speed.pts, 0, u);
  b.speed.pts = sliceCurve(c.speed.pts, u, 1);
  a.tf = sliceTf(c.tf, 0, t);
  b.tf = sliceTf(c.tf, t, d);
  return [a, b];
}

export const fmtTime = t => {
  t = Math.max(0, t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
};
