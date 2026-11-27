// Background removal: tap an object, MediaPipe "magic touch" model finds it, we follow it through the clip.
import { CanvasSink } from '../vendor/mediabunny/mediabunny.min.mjs';
import { sources, getTracks } from './media.js';
import { uid } from './model.js';

let segPromise = null;
export function ensureSegmenter(status = () => {}) {
  if (segPromise) return segPromise;
  segPromise = (async () => {
    status('Loading the cutout model (first time only)…');
    const mp = await import('../vendor/mediapipe/vision_bundle.mjs');
    const fileset = await mp.FilesetResolver.forVisionTasks('vendor/mediapipe');
    let lastErr;
    for (const delegate of ['GPU', 'CPU']) {
      try {
        return await mp.InteractiveSegmenterLegacy.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: 'vendor/mediapipe/magic_touch.tflite', delegate },
          outputConfidenceMasks: true, outputCategoryMask: false,
        });
      } catch (e) { lastErr = e; console.warn('segmenter', delegate, e); }
    }
    throw lastErr || new Error('The cutout model could not start on this device.');
  })();
  segPromise.catch(() => { segPromise = null; });
  return segPromise;
}

function segmentFrame(seg, canvas, pts) {
  const roi = pts.length === 1 ? { keypoint: { x: pts[0].x, y: pts[0].y } } : { scribble: pts.map(p => ({ x: p.x, y: p.y })) };
  const res = seg.segment(canvas, roi);
  const m = res.confidenceMasks && res.confidenceMasks[0];
  if (!m) { res.close && res.close(); throw new Error('No mask returned'); }
  const f = m.getAsFloat32Array(), w = m.width, h = m.height;
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(255, Math.max(0, f[i] * 255));
  res.close && res.close();
  return { data: out, w, h };
}

// Follow the object: next tap point = centre of the current mask (snapped onto the mask).
function nextPoint(m, prev) {
  const { data, w, h } = m;
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (data[y * w + x] > 128) { sx += x; sy += y; n++; }
  if (n < 12) return prev;
  const cx = Math.round(sx / n), cy = Math.round(sy / n);
  if (data[cy * w + cx] > 128) return [{ x: cx / w, y: cy / h }];
  let best = null, bd = 1e9;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (data[y * w + x] > 128) {
    const d = (x - cx) ** 2 + (y - cy) ** 2; if (d < bd) { bd = d; best = { x, y }; }
  }
  return best ? [{ x: best.x / w, y: best.y / h }] : prev;
}

// pts: normalized source-frame points tapped at source time tTap.
export async function buildCutout({ srcId, inT, outT, tTap, pts, fps = 12, onProgress, shouldCancel, onStatus }) {
  const seg = await ensureSegmenter(onStatus);
  const s = sources.get(srcId), { v } = await getTracks(s);
  const long = 360, landscape = s.w >= s.h;
  const sink = new CanvasSink(v, landscape ? { width: long } : { height: long });
  const n = Math.max(2, Math.ceil((outT - inT) * fps) + 1);
  const frames = new Array(n).fill(null);
  const k0 = Math.min(n - 1, Math.max(0, Math.round((tTap - inT) * fps)));
  let dims = null, done = 0;
  const run = async (k, p) => {
    const wc = await sink.getCanvas(Math.min(inT + k / fps, s.dur - 0.01));
    if (!wc) { frames[k] = frames[k - 1] || frames[k + 1] || null; return p; }
    const m = segmentFrame(seg, wc.canvas, p);
    frames[k] = m.data; dims = dims || { w: m.w, h: m.h };
    done++; onProgress && onProgress(done / n);
    return nextPoint(m, p);
  };
  let p = pts;
  for (let k = k0; k < n; k++) { if (shouldCancel && shouldCancel()) throw new Error('cancelled'); p = await run(k, p); await new Promise(r => setTimeout(r)); }
  p = pts;
  for (let k = k0 - 1; k >= 0; k--) { if (shouldCancel && shouldCancel()) throw new Error('cancelled'); p = await run(k, p); await new Promise(r => setTimeout(r)); }
  if (!dims) throw new Error('Nothing was found at that spot.');
  const blank = new Uint8Array(dims.w * dims.h);
  return { id: uid(), on: true, mode: 'color', color: '#00b140', start: inT, fps, w: dims.w, h: dims.h, frames: frames.map(f => f || blank) };
}
