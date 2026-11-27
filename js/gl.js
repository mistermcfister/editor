// WebGL2 compositor used for BOTH preview and export, so what you see is what you get.
import { cuts, localToSrc, tfAt, findAt, layout, clipDur, clamp } from './model.js';

export const FILTERS = {
  none: {},
  vivid: { c: 0.15, s: 0.5, b: 0.02 },
  pop: { c: 0.3, s: 0.8 },
  warm: { w: 0.25, s: 0.1, c: 0.05 },
  cool: { w: -0.25, s: 0.05, c: 0.05 },
  bw: { s: -1, c: 0.15 },
  noir: { s: -1, c: 0.45, b: -0.05, v: 0.5 },
  sepia: { sepia: 1, c: 0.05 },
  fade: { fade: 0.25, s: -0.2, c: -0.1 },
  vintage: { sepia: 0.4, fade: 0.15, w: 0.1, v: 0.35, c: 0.05 },
  cinema: { w: -0.1, tint: 0.5, c: 0.2, s: -0.05, v: 0.3 },
  dream: { b: 0.08, c: -0.15, s: 0.2, fade: 0.1, w: 0.08 },
};
export function filterParams(f) {
  const p = FILTERS[f.name] || {}, a = f.amt ?? 1;
  const g = k => (p[k] || 0) * a;
  return {
    b: g('b') + (f.b || 0), c: g('c') + (f.c || 0), s: g('s') + (f.s || 0), w: g('w') + (f.w || 0),
    tint: g('tint'), sepia: g('sepia'), fade: g('fade'), v: g('v') + (f.v || 0),
  };
}

export const FONTS = {
  sans: '-apple-system, "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  rounded: '"SF Pro Rounded", "Arial Rounded MT Bold", -apple-system, sans-serif',
  mono: 'Menlo, "Courier New", monospace',
  impact: 'Impact, "Arial Narrow", sans-serif',
  script: '"Snell Roundhand", "Brush Script MT", cursive',
};

const VS = `#version 300 es
in vec2 a; uniform mat3 u_m; out vec2 v_uv;
void main(){ v_uv=a; vec3 p=u_m*vec3(a,1.0); gl_Position=vec4(p.xy,0.0,1.0); }`;
const FS = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 o;
uniform sampler2D u_tex, u_m0, u_m1;
uniform float u_op, u_hasMask, u_mf, u_lod, u_dim;
uniform vec4 u_a, u_b;
void main(){
  vec4 t = textureLod(u_tex, v_uv, u_lod);
  vec3 c = t.rgb;
  c += u_a.x;
  c = (c-0.5)*(1.0+u_a.y)+0.5;
  float l = dot(c, vec3(0.2126,0.7152,0.0722));
  c = mix(vec3(l), c, 1.0+u_a.z);
  c.r += u_a.w*0.1; c.b -= u_a.w*0.1;
  c.g += u_b.x*0.08;
  vec3 sp = vec3(dot(c,vec3(.393,.769,.189)), dot(c,vec3(.349,.686,.168)), dot(c,vec3(.272,.534,.131)));
  c = mix(c, sp, u_b.y);
  c = c*(1.0-u_b.z) + u_b.z*0.12;
  c *= 1.0 - u_b.w*smoothstep(0.3,0.85,distance(v_uv,vec2(0.5)));
  c = clamp(c*u_dim, 0.0, 1.0);
  float a = t.a*u_op;
  if(u_hasMask>0.5){
    float m = mix(texture(u_m0,v_uv).r, texture(u_m1,v_uv).r, u_mf);
    a *= smoothstep(0.3,0.7,m);
  }
  o = vec4(c*a, a);
}`;

function hexToRgb(h) {
  const n = parseInt((h || '#000000').slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

// Where a layer of size (w,h) lands on a W x H canvas. Shared by drawing and by tap->source mapping.
export function layerGeom(w, h, W, H, fit, tfv) {
  const k = fit === 'cover' ? Math.max(W / w, H / h) : Math.min(W / w, H / h);
  return { cw: w * k, ch: h * k, cx: W / 2 + tfv.x * W, cy: H / 2 + tfv.y * H, s: tfv.s, th: tfv.r * Math.PI / 180 };
}

export class Renderer {
  constructor(canvas, { preserve = false } = {}) {
    this.c = canvas;
    const gl = this.gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, preserveDrawingBuffer: preserve, premultipliedAlpha: true,
    });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const pr = this.pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'a');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const n of ['u_m', 'u_tex', 'u_m0', 'u_m1', 'u_op', 'u_hasMask', 'u_mf', 'u_lod', 'u_dim', 'u_a', 'u_b'])
      this.u[n] = gl.getUniformLocation(pr, n);
    gl.uniform1i(this.u.u_tex, 0); gl.uniform1i(this.u.u_m0, 1); gl.uniform1i(this.u.u_m1, 2);
    const mk = (unit, filt) => {
      const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.tex = mk(0, gl.LINEAR);
    this.maskTex = [mk(1, gl.LINEAR), mk(2, gl.LINEAR)];
    this.maskKey = [null, null];
    this.textTex = mk(0, gl.LINEAR);
    this.textKey = null;
    this.W = canvas.width; this.H = canvas.height;
  }
  resize(w, h) {
    this.c.width = w; this.c.height = h; this.W = w; this.H = h;
    this.gl.viewport(0, 0, w, h);
  }
  begin(color) {
    const gl = this.gl, [r, g, b] = hexToRgb(color);
    gl.clearColor(r, g, b, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
  _setMask(m) {
    const gl = this.gl, u = this.u;
    if (!m) { gl.uniform1f(u.u_hasMask, 0); return; }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    [m.d0, m.d1].forEach((d, i) => {
      const key = m.id + ':' + (i ? m.k1 : m.k0);
      if (this.maskKey[i] !== key) {
        gl.activeTexture(gl.TEXTURE1 + i); gl.bindTexture(gl.TEXTURE_2D, this.maskTex[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, m.w, m.h, 0, gl.RED, gl.UNSIGNED_BYTE, d);
        this.maskKey[i] = key;
      }
    });
    gl.uniform1f(u.u_hasMask, 1); gl.uniform1f(u.u_mf, m.f);
  }
  _draw(g, tex, o) {
    const gl = this.gl, u = this.u, { W, H } = this;
    const A = g.cw * g.s, B = g.ch * g.s, co = Math.cos(g.th), si = Math.sin(g.th);
    const m00 = (2 / W) * co * A, m01 = (2 / W) * (-si * B), m02 = (2 / W) * (g.cx - 0.5 * co * A + 0.5 * si * B) - 1;
    const m10 = -(2 / H) * si * A, m11 = -(2 / H) * co * B, m12 = 1 - (2 / H) * (g.cy - 0.5 * si * A - 0.5 * co * B);
    gl.uniformMatrix3fv(u.u_m, false, [m00, m10, 0, m01, m11, 0, m02, m12, 1]);
    gl.uniform1f(u.u_op, o.op); gl.uniform1f(u.u_lod, o.lod || 0); gl.uniform1f(u.u_dim, o.dim ?? 1);
    const f = o.fp;
    gl.uniform4f(u.u_a, f.b, f.c, f.s, f.w); gl.uniform4f(u.u_b, f.tint, f.sepia, f.fade, f.v);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  // o: {img,w,h,tf,fit,fp,mask,lod,dim}
  drawLayer(o) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex);
    if (!o.reuse || o.lod) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, o.img);
    if (o.lod) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
    } else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    this._setMask(o.mask);
    this._draw(layerGeom(o.w, o.h, this.W, this.H, o.fit, o.tf), this.tex, { ...o, op: o.tf.o });
  }
  drawText(t, tfv) {
    const gl = this.gl;
    const bm = textBitmap(t, this.H);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.textTex);
    if (this.textKey !== bm.key) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bm.canvas);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      this.textKey = bm.key;
    }
    this._setMask(null);
    const g = { cw: bm.w, ch: bm.h, cx: this.W / 2 + tfv.x * this.W, cy: this.H / 2 + tfv.y * this.H, s: tfv.s, th: tfv.r * Math.PI / 180 };
    this._draw(g, this.textTex, { op: tfv.o, fp: filterParams({ name: 'none' }) });
  }
}

const textCache = new Map();
export function textBitmap(t, H) {
  const key = JSON.stringify([t.text, t.font, t.size, t.color, t.bg, t.bgColor, t.stroke, t.strokeColor, t.bold, H]);
  if (textCache.has(key)) return textCache.get(key);
  const px = Math.max(8, Math.round(t.size * H));
  const font = `${t.bold ? '700' : '400'} ${px}px ${FONTS[t.font] || FONTS.sans}`;
  const m = document.createElement('canvas').getContext('2d');
  m.font = font;
  const lines = String(t.text || ' ').split('\n');
  const lh = Math.round(px * 1.2), pad = Math.round(px * 0.4);
  const wMax = Math.max(...lines.map(l => m.measureText(l).width));
  const w = Math.ceil(wMax + pad * 2), h = lh * lines.length + pad * 2;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const x = cv.getContext('2d');
  if (t.bg) {
    x.fillStyle = t.bgColor; x.beginPath();
    x.roundRect ? x.roundRect(0, 0, w, h, px * 0.25) : x.rect(0, 0, w, h); x.fill();
  }
  x.font = font; x.textAlign = 'center'; x.textBaseline = 'middle'; x.lineJoin = 'round';
  lines.forEach((l, i) => {
    const y = pad + lh * (i + 0.5);
    if (t.stroke) { x.lineWidth = px * 0.14; x.strokeStyle = t.strokeColor; x.strokeText(l, w / 2, y); }
    x.fillStyle = t.color; x.fillText(l, w / 2, y);
  });
  const r = { canvas: cv, w, h, key };
  textCache.set(key, r);
  if (textCache.size > 40) textCache.delete(textCache.keys().next().value);
  return r;
}

// Mask pair (+blend factor) for a cutout at source time ts.
export function maskAt(co, ts) {
  if (!co || !co.on || !co.frames.length) return null;
  const x = (ts - co.start) * co.fps;
  if (x < -0.5 || x > co.frames.length + 0.5) return null;
  const k0 = clamp(Math.floor(x), 0, co.frames.length - 1), k1 = Math.min(co.frames.length - 1, k0 + 1);
  return { id: co.id, w: co.w, h: co.h, d0: co.frames[k0], d1: co.frames[k1], k0, k1, f: clamp(x - k0, 0, 1) };
}

const NO_FILTER = { name: 'none' };
// Draw one frame of the project. prov(clip, srcTime) -> {img,w,h} | null.
export function composeFrame(r, p, t, prov, forceIdx = null) {
  let f = forceIdx != null ? null : findAt(p, t);
  if (forceIdx != null) {
    const { starts } = layout(p), clip = p.clips[forceIdx];
    f = { clip, local: clamp(t - starts[forceIdx], 0, clipDur(clip)) };
  }
  const co = f && f.clip.cutout ? cuts.get(f.clip.cutout) : null;
  r.begin(co && co.on && co.mode === 'color' ? co.color : p.bg);
  if (f) {
    const { clip, local } = f, ts = localToSrc(clip, local), im = prov(clip, ts);
    if (im) {
      const tfv = tfAt(clip.tf, local), fp = filterParams(clip.filter);
      const m = maskAt(co, ts);
      if (m && co.mode === 'blur')
        r.drawLayer({ ...im, tf: { x: 0, y: 0, s: 1, r: 0, o: 1 }, fit: 'cover', fp, lod: 4, dim: 0.7 });
      r.drawLayer({ ...im, tf: tfv, fit: clip.fit, fp, mask: m });
    }
  }
  for (const tx of p.texts)
    if (t >= tx.start && t < tx.start + tx.dur) r.drawText(tx, tfAt(tx.tf, t - tx.start));
}
