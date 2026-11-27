// Imported media: a <video> element for fast preview + Mediabunny input for exact decoding on export.
import { Input, BlobSource, ALL_FORMATS, CanvasSink } from '../vendor/mediabunny/mediabunny.min.mjs';
import { uid } from './model.js';

export const sources = new Map();
const holder = document.createElement('div');
holder.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;overflow:hidden';
document.body.appendChild(holder);

export async function addSource(file, id = uid()) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.setAttribute('playsinline', ''); video.playsInline = true; video.preload = 'auto';
  video.src = url; holder.appendChild(video);
  await new Promise((res, rej) => {
    video.onloadedmetadata = res;
    video.onerror = () => rej(new Error('Safari cannot open "' + file.name + '".'));
  });
  const s = { id, name: file.name, type: file.type, file, url, video, dur: video.duration, w: video.videoWidth, h: video.videoHeight, thumbs: [], hasAudio: false };
  sources.set(id, s);
  try { const tr = await getTracks(s); s.hasAudio = !!tr.a; } catch (e) { console.warn(e); }
  return s;
}
export async function getTracks(s) {
  if (!s._tr) {
    s.input = new Input({ source: new BlobSource(s.file), formats: ALL_FORMATS });
    s._tr = { v: await s.input.getPrimaryVideoTrack(), a: await s.input.getPrimaryAudioTrack() };
  }
  return s._tr;
}

export async function makeThumbs(s, n = 16) {
  try {
    const { v } = await getTracks(s);
    if (!v) return;
    const sink = new CanvasSink(v, { width: 120 });
    const t0 = v.getFirstTimestamp ? await v.getFirstTimestamp() : 0;
    const ts = Array.from({ length: n }, (_, i) => t0 + (s.dur - 0.05) * (i + 0.5) / n);
    const out = [];
    for await (const wc of sink.canvasesAtTimestamps(ts)) {
      const c = document.createElement('canvas');
      if (wc) { c.width = wc.canvas.width; c.height = wc.canvas.height; c.getContext('2d').drawImage(wc.canvas, 0, 0); }
      out.push(c);
    }
    s.thumbs = out;
  } catch (e) { console.warn('thumbs', e); }
}

// ---------- keep imported files + project across reloads (private, on this device) ----------
export async function persistSource(s) {
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle('src-' + s.id, { create: true });
    const w = await fh.createWritable();
    await s.file.stream().pipeTo(w);
  } catch (e) { console.warn('persist', e); }
}
export async function restoreSource(meta) {
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle('src-' + meta.id);
  const f = await fh.getFile();
  return addSource(new File([f], meta.name, { type: meta.type }), meta.id);
}
export async function forgetSources(keep) {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) if (name.startsWith('src-') && !keep.has(name.slice(4))) await root.removeEntry(name);
  } catch (e) { /* ignore */ }
}
