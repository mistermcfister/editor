// Export: renders every frame with the same compositor, encodes on-device with WebCodecs, muxes to MP4.
import {
  Output, Mp4OutputFormat, StreamTarget, BufferTarget, CanvasSource, AudioBufferSource, CanvasSink,
  AudioBufferSink, getFirstEncodableAudioCodec,
} from '../vendor/mediabunny/mediabunny.min.mjs';
import { ASPECTS, layout, clipDur, localToSrc, speedAt } from './model.js';
import { Renderer, composeFrame } from './gl.js';
import { sources, getTracks } from './media.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function outputSize(aspect, short) {
  const [aw, ah] = ASPECTS[aspect];
  const ev = n => Math.round(n / 2) * 2;
  return aw >= ah ? { W: ev(short * aw / ah), H: short } : { W: short, H: ev(short * ah / aw) };
}

// Some Safari versions accept an H.264 High-profile config but never output frames. Test before trusting.
async function probe(cfg) {
  try {
    if (!(await VideoEncoder.isConfigSupported(cfg)).supported) return false;
    return await new Promise(resolve => {
      let done = false, enc;
      const fin = ok => { if (done) return; done = true; try { enc.close(); } catch (e) { /* */ } resolve(ok); };
      enc = new VideoEncoder({ output: () => fin(true), error: () => fin(false) });
      enc.configure(cfg);
      const cv = new OffscreenCanvas(cfg.width, cfg.height), x = cv.getContext('2d');
      for (let i = 0; i < 14; i++) {
        x.fillStyle = `hsl(${i * 20},70%,50%)`; x.fillRect(0, 0, cfg.width, cfg.height);
        const f = new VideoFrame(cv, { timestamp: i * 16667 }); enc.encode(f, { keyFrame: i === 0 }); f.close();
      }
      enc.flush().catch(() => {});
      setTimeout(() => fin(false), 4000);
    });
  } catch (e) { return false; }
}

export async function pickCodec(W, H, fps) {
  const big = W * H * fps > 1920 * 1080 * 61;
  const cands = [
    { codec: 'hevc', full: big ? 'hvc1.1.6.L153.B0' : 'hvc1.1.6.L123.B0', name: 'HEVC (H.265)', bpp: 0.075 },
    { codec: 'avc', full: big ? 'avc1.640034' : 'avc1.64002a', name: 'H.264 High', bpp: 0.11 },
    { codec: 'avc', full: big ? 'avc1.42c034' : 'avc1.42c02a', name: 'H.264 Baseline', bpp: 0.14 },
  ];
  for (const c of cands) {
    const bitrate = Math.round(W * H * fps * c.bpp);
    if (await probe({ codec: c.full, width: W, height: H, bitrate, framerate: fps })) return { ...c, bitrate };
  }
  return null;
}

async function makeTarget(name) {
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    return { target: new StreamTarget(w), finish: async () => fh.getFile(), cleanup: async () => { try { await root.removeEntry(name); } catch (e) { /* */ } } };
  } catch (e) {
    const target = new BufferTarget();
    return { target, finish: async () => new Blob([target.buffer]), cleanup: async () => {} };
  }
}

// ---------- audio ----------
export async function renderAudio(p, { sampleRate = 48000 } = {}) {
  const { starts, total } = layout(p);
  if (total <= 0) return null;
  const ctx = new OfflineAudioContext(2, Math.ceil(total * sampleRate), sampleRate);
  let any = false;
  for (let i = 0; i < p.clips.length; i++) {
    const c = p.clips[i], s = sources.get(c.srcId);
    if (!s || c.vol <= 0) continue;
    const { a } = await getTracks(s);
    if (!a) continue;
    const sink = new AudioBufferSink(a), list = [];
    for await (const wb of sink.buffers(c.in, c.out)) list.push(wb);
    if (!list.length) continue;
    const rate = list[0].buffer.sampleRate, chs = Math.max(...list.map(w => w.buffer.numberOfChannels));
    const frames = list.reduce((n, w) => n + w.buffer.length, 0);
    const buf = ctx.createBuffer(chs, frames, rate);
    for (let ch = 0; ch < chs; ch++) {
      const dst = buf.getChannelData(ch); let o = 0;
      for (const w of list) { dst.set(w.buffer.getChannelData(Math.min(ch, w.buffer.numberOfChannels - 1)), o); o += w.buffer.length; }
    }
    const src = ctx.createBufferSource(); src.buffer = buf;
    const g = ctx.createGain(); g.gain.value = c.vol;
    src.connect(g).connect(ctx.destination);
    const d = clipDur(c);
    src.playbackRate.setValueAtTime(speedAt(c, 0), starts[i]);
    for (let t = 0.04; t < d; t += 0.04) src.playbackRate.setValueAtTime(speedAt(c, t), starts[i] + t);
    src.start(starts[i], Math.max(0, c.in - list[0].timestamp));
    src.stop(starts[i] + d);
    any = true;
  }
  return any ? ctx.startRendering() : null;
}

export function encodeWav(buf) {
  const ch = buf.numberOfChannels, n = buf.length, bytes = n * ch * 2;
  const ab = new ArrayBuffer(44 + bytes), v = new DataView(ab);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, buf.sampleRate, true);
  v.setUint32(28, buf.sampleRate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  const d = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
    const x = Math.max(-1, Math.min(1, d[c][i])); v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); o += 2;
  }
  return new Blob([ab], { type: 'audio/wav' });
}

export async function encodeM4a(buf) {
  const codec = await getFirstEncodableAudioCodec(['aac']);
  if (!codec) return null;
  const { target, finish } = await makeTarget('audio-export.m4a');
  const out = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
  const src = new AudioBufferSource({ codec, bitrate: 192000 });
  out.addAudioTrack(src);
  await out.start();
  await src.add(buf); src.close();
  await out.finalize();
  return new File([await finish()], 'audio.m4a', { type: 'audio/mp4' });
}

// ---------- video ----------
export async function exportVideo(p, { short, fps, boost, onProgress, onStatus, isCancelled }) {
  const { W, H } = outputSize(p.aspect, short);
  onStatus('Checking which video encoder works on this device…');
  const codec = await pickCodec(W, H, fps);
  if (!codec) throw new Error('This device could not start a video encoder at ' + W + '×' + H + ' ' + fps + ' fps. Try a lower resolution or frame rate.');
  const bitrate = Math.round(codec.bitrate * (boost ? 1.6 : 1));
  const { starts, total } = layout(p);
  const N = Math.max(1, Math.round(total * fps));
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  const r = new Renderer(canvas, { preserve: true });
  r.resize(W, H);
  const tg = await makeTarget('video-export.mp4');
  const out = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: tg.target });
  const vsrc = new CanvasSource(canvas, { codec: codec.codec, fullCodecString: codec.full, bitrate, keyFrameInterval: 1 });
  out.addVideoTrack(vsrc, { frameRate: fps });

  onStatus('Mixing sound…');
  let audio = null, audioNote = '';
  try { audio = await renderAudio(p); } catch (e) { console.warn(e); audioNote = ' (sound skipped: ' + e.message + ')'; }
  let asrc = null, audioDone = Promise.resolve();
  if (audio) {
    const ac = await getFirstEncodableAudioCodec(['aac', 'opus']);
    if (ac) { asrc = new AudioBufferSource({ codec: ac, bitrate: 192000 }); out.addAudioTrack(asrc); } else audioNote = ' (this Safari cannot encode audio, sound skipped)';
  }
  await out.start();
  if (asrc) {
    audioDone = (async () => {
      const step = audio.sampleRate * 5;
      for (let o = 0; o < audio.length; o += step) {
        const len = Math.min(step, audio.length - o);
        const part = new AudioBuffer({ length: len, numberOfChannels: audio.numberOfChannels, sampleRate: audio.sampleRate });
        for (let c = 0; c < audio.numberOfChannels; c++) part.copyToChannel(audio.getChannelData(c).subarray(o, o + len), c);
        await asrc.add(part);
      }
      asrc.close();
    })();
  }

  onStatus(`Encoding ${W}×${H} · ${fps} fps · ${codec.name}`);
  let frame = 0, lastTick = 0;
  try {
    for (let ci = 0; ci < p.clips.length; ci++) {
      const clip = p.clips[ci], s = sources.get(clip.srcId);
      const i0 = ci === 0 ? 0 : Math.round(starts[ci] * fps);
      const i1 = ci === p.clips.length - 1 ? N : Math.round(starts[ci + 1] * fps);
      if (i1 <= i0) continue;
      const { v } = await getTracks(s);
      const sink = new CanvasSink(v, { poolSize: 3 });
      const times = [];
      for (let i = i0; i < i1; i++) times.push(Math.min(localToSrc(clip, Math.max(0, i / fps - starts[ci])), s.dur - 0.001));
      let idx = 0, last = null;
      for await (const wc of sink.canvasesAtTimestamps(times)) {
        if (isCancelled()) throw new Error('cancelled');
        const cv = wc ? wc.canvas : last;
        const i = i0 + idx++;
        if (cv) {
          last = cv;
          composeFrame(r, p, i / fps, () => ({ img: cv, w: cv.width, h: cv.height }), ci);
          await vsrc.add(i / fps, 1 / fps);
        }
        frame++;
        const now = performance.now();
        if (now - lastTick > 250) { lastTick = now; onProgress(frame / N); await sleep(0); }
      }
    }
    vsrc.close();
    await audioDone;
    await out.finalize();
  } catch (e) {
    try { await out.cancel(); } catch (x) { /* */ }
    await tg.cleanup();
    throw e;
  }
  const blob = await tg.finish();
  const file = new File([blob], 'video-' + W + 'x' + H + '-' + fps + 'fps.mp4', { type: 'video/mp4' });
  return { file, W, H, fps, codec: codec.name, note: audioNote };
}
