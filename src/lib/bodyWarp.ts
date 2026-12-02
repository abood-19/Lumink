/**
 * Reads the body's curve from a client photo and wraps a tattoo design onto it, the way the 3D studio does.
 *
 * 1. buildSkinProbe: a small skin map of the photo (colour model learnt from the skin under the design).
 * 2. limbProfile: for every slice along the design, finds where the limb's edges are, which gives the
 *    limb's local centre and radius (an arm or leg is close to a cylinder slice by slice).
 * 3. drawWarped: paints the design onto those cylinders with a triangle mesh: true size in the middle,
 *    curving away and fading at the sides, hidden past the limb's silhouette. If the limb can't be read
 *    (clothes, busy background), a gentle default curve is used instead, so it never twists or jumps.
 */

export type Axis = "v" | "h";
export type SkinProbe = { a: Float32Array; W: number; H: number; k: number };
export type Profile = { off: Float32Array; r: Float32Array; ok: boolean };
type Img = CanvasImageSource & { width: number; height: number };

const MAX_PROBE = 520;

/** Skin likelihood (0..1) over a small copy of the photo. `near` (photo px) is where the tattoo sits. */
export function buildSkinProbe(img: Img, photoW: number, photoH: number, near: { x: number; y: number; x1: number; y1: number }): SkinProbe | null {
  const k = Math.min(1, MAX_PROBE / Math.max(photoW, photoH));
  const W = Math.max(8, Math.round(photoW * k)), H = Math.max(8, Math.round(photoH * k));
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.filter = "blur(1px)"; g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  const n = W * H, Y = new Float32Array(n), CB = new Float32Array(n), CR = new Float32Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const r = d[i], gg = d[i + 1], b = d[i + 2];
    Y[p] = 0.299 * r + 0.587 * gg + 0.114 * b;
    CB[p] = 128 - 0.168736 * r - 0.331264 * gg + 0.5 * b;
    CR[p] = 128 + 0.5 * r - 0.418688 * gg - 0.081312 * b;
  }
  // learn this person's skin colour from the area around the design (broad skin rule first)
  const pad = Math.max(near.x1 - near.x, near.y1 - near.y) * 0.5;
  const x0 = Math.max(0, Math.floor((near.x - pad) * k)), y0 = Math.max(0, Math.floor((near.y - pad) * k));
  const x1 = Math.min(W, Math.ceil((near.x1 + pad) * k)), y1 = Math.min(H, Math.ceil((near.y1 + pad) * k));
  let cnt = 0, mb = 0, mr = 0, bb = 0, rr = 0, br = 0, tot = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = y * W + x; tot++;
    if (Y[p] < 35 || CB[p] < 77 || CB[p] > 135 || CR[p] < 133 || CR[p] > 180) continue;
    cnt++; mb += CB[p]; mr += CR[p]; bb += CB[p] * CB[p]; rr += CR[p] * CR[p]; br += CB[p] * CR[p];
  }
  if (cnt < Math.max(20, tot * 0.05)) return null;
  mb /= cnt; mr /= cnt;
  const vb = bb / cnt - mb * mb + 9, vr = rr / cnt - mr * mr + 9, cv = br / cnt - mb * mr;
  const det = vb * vr - cv * cv; if (det <= 0) return null;
  const ib = vr / det, ir = vb / det, ic = -cv / det;
  const raw = new Float32Array(n);
  for (let p = 0; p < n; p++) {
    const db = CB[p] - mb, dr = CR[p] - mr;
    const m = Math.sqrt(Math.max(0, db * db * ib + dr * dr * ir + 2 * db * dr * ic));
    raw[p] = Y[p] < 28 ? 0 : 1 - Math.min(1, Math.max(0, (m - 2.8) / 1.6));
  }
  // close pores, tattoos and freckles inside the skin (3x3 box, twice)
  const a = new Float32Array(n);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass ? a.slice() : raw;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let s = 0, m = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, YY = y + dy; if (X < 0 || YY < 0 || X >= W || YY >= H) continue;
        s += src[YY * W + X]; m++;
      }
      a[y * W + x] = s / m;
    }
  }
  return { a, W, H, k };
}

const at = (pr: SkinProbe, x: number, y: number) => {
  const X = Math.round(x * pr.k), Y = Math.round(y * pr.k);
  return X < 0 || Y < 0 || X >= pr.W || Y >= pr.H ? 0 : pr.a[Y * pr.W + X];
};

const dirs = (rot: number, axis: Axis) => {
  const c = Math.cos(rot), s = Math.sin(rot);
  // a: the direction that wraps around the body, b: along the limb
  return axis === "v" ? { a: [c, s], b: [-s, c] } : { a: [-s, c], b: [c, s] };
};

export const ROWS = 36;

/** Limb centre offset and radius (photo px) for ROWS slices along the design. */
export function limbProfile(pr: SkinProbe | null, P: { x: number; y: number }, w: number, h: number, rot: number, axis: Axis): Profile {
  const off = new Float32Array(ROWS), r = new Float32Array(ROWS);
  if (!pr) return { off, r, ok: false };
  const { a, b } = dirs(rot, axis);
  const span = axis === "v" ? w : h, len = axis === "v" ? h : w;
  const step = Math.max(0.5, 1 / pr.k), maxD = Math.max(span * 1.6, 60 / pr.k);
  const valid = new Uint8Array(ROWS);
  for (let j = 0; j < ROWS; j++) {
    const t = -len / 2 + (len * (j + 0.5)) / ROWS;
    const qx = P.x + b[0] * t, qy = P.y + b[1] * t;
    if (at(pr, qx, qy) < 0.4) continue;
    const edge = (sg: number) => {
      let miss = 0;
      for (let dd = step; dd <= maxD; dd += step) {
        if (at(pr, qx + a[0] * dd * sg, qy + a[1] * dd * sg) < 0.35) { if (++miss >= 3) return dd - 2 * step; } else miss = 0;
      }
      return -1;
    };
    const dl = edge(-1), dr = edge(1);
    if (dl < 0 || dr < 0) continue;
    const rad = (dl + dr) / 2;
    if (rad < span * 0.25) continue;
    off[j] = (dr - dl) / 2; r[j] = rad; valid[j] = 1;
  }
  let nv = 0; for (let j = 0; j < ROWS; j++) nv += valid[j];
  if (nv < ROWS * 0.35) return { off, r, ok: false };
  // fill gaps from the nearest readable slice, then smooth (median 5, mean 7) so the curve never jitters
  for (let j = 0; j < ROWS; j++) if (!valid[j]) {
    let best = -1; for (let d = 1; d < ROWS && best < 0; d++) { if (j - d >= 0 && valid[j - d]) best = j - d; else if (j + d < ROWS && valid[j + d]) best = j + d; }
    off[j] = off[best]; r[j] = r[best];
  }
  const med = (v: Float32Array) => { const o = v.slice(); for (let j = 0; j < ROWS; j++) { const win: number[] = []; for (let d = -2; d <= 2; d++) win.push(v[Math.min(ROWS - 1, Math.max(0, j + d))]); win.sort((x, y) => x - y); o[j] = win[2]; } return o; };
  const avg = (v: Float32Array) => { const o = v.slice(); for (let j = 0; j < ROWS; j++) { let s = 0, m = 0; for (let d = -3; d <= 3; d++) { const q = j + d; if (q >= 0 && q < ROWS) { s += v[q]; m++; } } o[j] = s / m; } return o; };
  return { off: avg(med(off)), r: avg(med(r)), ok: true };
}

/** Scales a profile measured in photo px to another pixel space. */
export function scaleProfile(p: Profile, k: number): Profile {
  return { ok: p.ok, off: p.off.map((v) => v * k), r: p.r.map((v) => v * k) };
}

function tri(ctx: CanvasRenderingContext2D, img: Img, s: number[], d: number[]) {
  // source triangle (s) -> destination triangle (d), drawn through a clip, slightly inflated to hide seams
  const [sx0, sy0, sx1, sy1, sx2, sy2] = s;
  let [dx0, dy0, dx1, dy1, dx2, dy2] = d;
  const cx = (dx0 + dx1 + dx2) / 3, cy = (dy0 + dy1 + dy2) / 3;
  const inf = (x: number, y: number) => { const vx = x - cx, vy = y - cy, l = Math.hypot(vx, vy) || 1; return [x + (vx / l) * 0.7, y + (vy / l) * 0.7]; };
  const den = sx0 * (sy2 - sy1) - sx1 * sy2 + sx2 * sy1 + (sx1 - sx2) * sy0;
  if (Math.abs(den) < 1e-6) return;
  const m11 = -(sy0 * (dx2 - dx1) - sy1 * dx2 + sy2 * dx1 + (sy1 - sy2) * dx0) / den;
  const m12 = (sy1 * dy2 + sy0 * (dy1 - dy2) - sy2 * dy1 + (sy2 - sy1) * dy0) / den;
  const m21 = (sx0 * (dx2 - dx1) - sx1 * dx2 + sx2 * dx1 + (sx1 - sx2) * dx0) / den;
  const m22 = -(sx1 * dy2 + sx0 * (dy1 - dy2) - sx2 * dy1 + (sx2 - sx1) * dy0) / den;
  const dx = (sx0 * (sy2 * dx1 - sy1 * dx2) + sy0 * (sx1 * dx2 - sx2 * dx1) + (sx2 * sy1 - sx1 * sy2) * dx0) / den;
  const dy = (sx0 * (sy2 * dy1 - sy1 * dy2) + sy0 * (sx1 * dy2 - sx2 * dy1) + (sx2 * sy1 - sx1 * sy2) * dy0) / den;
  [dx0, dy0] = inf(dx0, dy0); [dx1, dy1] = inf(dx1, dy1); [dx2, dy2] = inf(dx2, dy2);
  ctx.save();
  ctx.beginPath(); ctx.moveTo(dx0, dy0); ctx.lineTo(dx1, dy1); ctx.lineTo(dx2, dy2); ctx.closePath(); ctx.clip();
  ctx.transform(m11, m12, m21, m22, dx, dy);
  // only the part of the source this triangle needs
  const bx = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)) - 2), by = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)) - 2);
  const bw = Math.min(img.width, Math.ceil(Math.max(sx0, sx1, sx2)) + 2) - bx, bh = Math.min(img.height, Math.ceil(Math.max(sy0, sy1, sy2)) + 2) - by;
  if (bw > 0 && bh > 0) ctx.drawImage(img, bx, by, bw, bh, bx, by, bw, bh);
  ctx.restore();
}

/**
 * Draws `src` wrapped onto the body. P, w, h are in the target canvas's pixels; `prof` must be in the same units.
 * strength 0 = flat, 1 = full body curve. Returns the touched box.
 */
export function drawWarped(ctx: CanvasRenderingContext2D, src: Img, P: { x: number; y: number }, w: number, h: number, rot: number, axis: Axis, prof: Profile, strength: number, quality: "preview" | "final") {
  const { a, b } = dirs(rot, axis);
  const span = axis === "v" ? w : h, len = axis === "v" ? h : w;
  const nu = quality === "final" ? 40 : 16, nv = quality === "final" ? 56 : 22;
  const fallbackTheta = 0.55; // a gentle default curve when the limb can't be read
  const pts: { x: number; y: number; vis: number }[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let j = 0; j <= nv; j++) {
    const t = -len / 2 + (len * j) / nv;
    const fj = Math.min(ROWS - 1, Math.max(0, (j / nv) * ROWS - 0.5));
    const j0 = Math.floor(fj), j1 = Math.min(ROWS - 1, j0 + 1), u = fj - j0;
    const off = prof.off[j0] * (1 - u) + prof.off[j1] * u, R = prof.r[j0] * (1 - u) + prof.r[j1] * u;
    for (let i = 0; i <= nu; i++) {
      const s = -span / 2 + (span * i) / nu;
      let x = s, vis = 1;
      if (strength > 0.001) {
        let xw: number, c: number;
        if (prof.ok && R > 1) {
          const phi0 = Math.asin(Math.max(-0.95, Math.min(0.95, -off / R)));
          const phi = phi0 + s / R;
          xw = off + R * Math.sin(Math.max(-Math.PI / 2, Math.min(Math.PI / 2, phi)));
          c = Math.cos(phi);
        } else {
          const half = span / 2, Rr = half / fallbackTheta, phi = s / Rr;
          xw = (half * Math.sin(phi)) / Math.sin(fallbackTheta);
          c = Math.cos(phi);
        }
        x = s + (xw - s) * strength;
        vis = 1 - strength + strength * (c <= 0 ? 0 : 0.5 + 0.5 * Math.sqrt(c));
      }
      const px = P.x + a[0] * x + b[0] * t, py = P.y + a[1] * x + b[1] * t;
      pts.push({ x: px, y: py, vis });
      if (px < minX) minX = px; if (px > maxX) maxX = px; if (py < minY) minY = py; if (py > maxY) maxY = py;
    }
  }
  const sw = src.width, sh = src.height;
  const srcPt = (i: number, j: number) => axis === "v" ? [(i / nu) * sw, (j / nv) * sh] : [(j / nv) * sw, (i / nu) * sh];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const p00 = pts[j * (nu + 1) + i], p10 = pts[j * (nu + 1) + i + 1], p01 = pts[(j + 1) * (nu + 1) + i], p11 = pts[(j + 1) * (nu + 1) + i + 1];
    const vis = (p00.vis + p10.vis + p01.vis + p11.vis) / 4;
    if (vis <= 0.02) continue;
    const [s00x, s00y] = srcPt(i, j), [s10x, s10y] = srcPt(i + 1, j), [s01x, s01y] = srcPt(i, j + 1), [s11x, s11y] = srcPt(i + 1, j + 1);
    ctx.globalAlpha = Math.min(1, vis);
    tri(ctx, src, [s00x, s00y, s10x, s10y, s11x, s11y], [p00.x, p00.y, p10.x, p10.y, p11.x, p11.y]);
    tri(ctx, src, [s00x, s00y, s11x, s11y, s01x, s01y], [p00.x, p00.y, p11.x, p11.y, p01.x, p01.y]);
  }
  ctx.globalAlpha = 1;
  return { x: Math.floor(minX) - 3, y: Math.floor(minY) - 3, x1: Math.ceil(maxX) + 3, y1: Math.ceil(maxY) + 3 };
}
