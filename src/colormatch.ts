// Reference color matching in Oklab, baked into a 3D .cube LUT.
//  1. Lightness: the target's lightness distribution is mapped onto the reference's (CDF matching),
//     smoothed, with its slope held between 0.25 and 3 so contrast never jumps and gradients
//     never posterize.
//  2. Color: pixels are split into lightness bands by quantile. In each band the target's mean tint
//     (a, b) moves to the reference's, and its color spread is scaled toward the reference's
//     (gain limited to 0.5–1.6). Band parameters are interpolated so neighbouring tones stay smooth.
//  3. A soft chroma ceiling at the reference's own 99th percentile keeps grey or green objects from
//     turning neon when the reference is very saturated.
//  4. Skin protection: colors in the skin hue range keep most of their own tint, saturation and
//     brightness (protect_skin, default 0.7).
// Frames are read as display-referred sRGB/Rec.709 video. The LUT maps what ffmpeg decodes, so it
// belongs on a node that sees the clip the way it plays back (Rec.709 timeline, no log input).
// For Apple Log footage (target_log = "apple_log") the target frames are first converted to
// Rec.709 display (appleLogToRec709) before matching, and the same conversion is composed into the
// cube, so the LUT takes Apple Log code values in and gives the matched look out.

import type { Frames } from './media.ts';

type Vec3 = [number, number, number];

const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

export function srgbToOklab(r: number, g: number, b: number): Vec3 {
  const R = toLin(r), G = toLin(g), B = toLin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToSrgb(L: number, a: number, b: number): Vec3 {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const R = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const G = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const B = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [toGam(clamp(R, 0, 1)), toGam(clamp(G, 0, 1)), toGam(clamp(B, 0, 1))];
}

type Pix = (r: number, g: number, b: number) => Vec3;

// Apple Log Profile white paper (Rec.2020 primaries). OETF: P = c (R-R0)^2 for R0 <= R < Rt,
// P = gamma log2(R + beta) + delta for R >= Rt, P = 0 below R0. Pt = c (Rt-R0)^2.
const AL = { R0: -0.05641088, Rt: 0.01, c: 47.28711236, beta: 0.00964052, gamma: 0.08550479, delta: 0.69336945 };
const AL_PT = AL.c * (AL.Rt - AL.R0) ** 2;

/** Apple Log code value (0..1) to scene-linear Rec.2020 (0.18 = grey card). */
export function appleLogToLinear(p: number): number {
  if (p <= 0) return AL.R0;
  if (p < AL_PT) return Math.sqrt(p / AL.c) + AL.R0;
  return 2 ** ((p - AL.delta) / AL.gamma) - AL.beta;
}

const toRec709 = (c: number) => (c < 0.018 ? 4.5 * c : 1.099 * c ** 0.45 - 0.099);
// Soft clip: untouched up to the knee, then rolls off toward 1 so highlights keep detail.
const softClip = (x: number) => (x <= 0 ? 0 : x <= 0.7 ? x : 0.7 + 0.3 * Math.tanh((x - 0.7) / 0.3));
const CODE_TO_LIN = Float64Array.from({ length: 256 }, (_, i) => appleLogToLinear(i / 255));

/** Apple Log encoded RGB (0..1) to Rec.709 display RGB (0..1): inverse OETF, Rec.2020 -> Rec.709 matrix, soft clip, Rec.709 OETF. */
export function appleLogToRec709(r: number, g: number, b: number): Vec3 {
  const lin = (v: number) => appleLogToLinear(clamp(v, 0, 1));
  const R = lin(r), G = lin(g), B = lin(b);
  return [
    toRec709(softClip(1.6605 * R - 0.5876 * G - 0.0728 * B)),
    toRec709(softClip(-0.1246 * R + 1.1329 * G - 0.0083 * B)),
    toRec709(softClip(-0.0182 * R - 0.1006 * G + 1.1187 * B)),
  ];
}

/** Same as appleLogToRec709 for 8-bit codes, with the inverse OETF read from a table. */
function appleLog8(r8: number, g8: number, b8: number): Vec3 {
  const R = CODE_TO_LIN[r8]!, G = CODE_TO_LIN[g8]!, B = CODE_TO_LIN[b8]!;
  return [
    toRec709(softClip(1.6605 * R - 0.5876 * G - 0.0728 * B)),
    toRec709(softClip(-0.1246 * R + 1.1329 * G - 0.0083 * B)),
    toRec709(softClip(-0.0182 * R - 0.1006 * G + 1.1187 * B)),
  ];
}

export type InputLog = 'none' | 'apple_log';

export interface Samples { L: Float32Array; a: Float32Array; b: Float32Array }

/** Oklab samples from frames, at most `max` pixels (evenly strided). */
export function samplesFrom(f: Frames, max = 250000, log: InputLog = 'none'): Samples {
  const total = f.frames.length * f.width * f.height;
  const step = Math.max(1, Math.floor(total / max));
  const n = Math.ceil(total / step);
  const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
  let k = 0, i = 0;
  for (const fr of f.frames) {
    for (let p = 0; p < fr.length; p += 3, i++) {
      if (i % step !== 0 || k >= n) continue;
      const [l, a, b] = log === 'apple_log'
        ? srgbToOklab(...appleLog8(fr[p]!, fr[p + 1]!, fr[p + 2]!))
        : srgbToOklab(fr[p]! / 255, fr[p + 1]! / 255, fr[p + 2]! / 255);
      L[k] = l; A[k] = a; B[k] = b; k++;
    }
  }
  return { L: L.subarray(0, k), a: A.subarray(0, k), b: B.subarray(0, k) };
}

const BINS = 1024;
const BANDS = 8;
const SLOPE_MIN = 0.25, SLOPE_MAX = 3;
const GAIN_MIN = 0.5, GAIN_MAX = 1.6;

interface Band { ta: number; tb: number; ra: number; rb: number; gain: number }

export interface Transform {
  apply(L: number, a: number, b: number): Vec3;
  strength: number;
}

function sorted(x: Float32Array): Float32Array { return Float32Array.from(x).sort(); }

function cdfAt(s: Float32Array, v: number): number {
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid]! <= v) lo = mid + 1; else hi = mid; }
  return lo / s.length;
}

function quantile(s: Float32Array, p: number): number {
  return s[clamp(Math.floor(p * (s.length - 1)), 0, s.length - 1)]!;
}

/** 0..1: how much an Oklab color looks like skin (hue ~35-80 degrees, some chroma). */
export function skinWeight(a: number, b: number): number {
  const C = Math.hypot(a, b);
  if (C < 0.008) return 0;
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  const dh = (h - 58) / 24;
  const sat = clamp((C - 0.008) / 0.02, 0, 1) * clamp((0.2 - C) / 0.08, 0, 1);
  return Math.exp(-dh * dh) * sat;
}

export function buildTransform(target: Samples, ref: Samples, strength = 1, protectSkin = 0.7): Transform {
  const tL = sorted(target.L), rL = sorted(ref.L);

  // 1. Lightness curve: L -> ref quantile at the target CDF, smoothed and monotonic.
  const curve = new Float32Array(BINS);
  // Outside the range the target actually covers, extend linearly toward black and white instead of
  // clamping, so tones the shot does not contain are not crushed.
  const tLo = quantile(tL, 0.002), tHi = quantile(tL, 0.998);
  const rLo = quantile(rL, 0.002), rHi = quantile(rL, 0.998);
  for (let i = 0; i < BINS; i++) {
    const x = i / (BINS - 1);
    if (x < tLo) curve[i] = tLo > 0 ? (rLo * x) / tLo : rLo;
    else if (x > tHi) curve[i] = tHi < 1 ? rHi + ((x - tHi) * (1 - rHi)) / (1 - tHi) : rHi;
    else curve[i] = quantile(rL, cdfAt(tL, x));
  }
  const sm = new Float32Array(BINS);
  const W = 64;
  for (let i = 0; i < BINS; i++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - W); j <= Math.min(BINS - 1, i + W); j++) { s += curve[j]!; c++; }
    sm[i] = s / c;
  }
  // Limit the local contrast change (slope 0.25–3): histogram matching between different scenes
  // otherwise blows out faces and posterizes gradients. Re-integrate, then re-center on the raw curve.
  const step = 1 / (BINS - 1);
  const lim = new Float32Array(BINS);
  lim[0] = sm[0]!;
  for (let i = 1; i < BINS; i++) lim[i] = lim[i - 1]! + clamp(sm[i]! - sm[i - 1]!, SLOPE_MIN * step, SLOPE_MAX * step);
  // Center by where the shot's pixels actually are, so its average brightness lands where the raw
  // match puts it.
  const hist = new Float64Array(BINS);
  for (let i = 0; i < target.L.length; i++) hist[Math.round(clamp(target.L[i]!, 0, 1) * (BINS - 1))]! += 1;
  let off = 0, wsum = 0;
  for (let i = 0; i < BINS; i++) { off += hist[i]! * (sm[i]! - lim[i]!); wsum += hist[i]!; }
  off /= Math.max(1, wsum);
  for (let i = 0; i < BINS; i++) sm[i] = clamp(lim[i]! + off, 0, 1);
  const mapL = (L: number) => {
    const x = clamp(L, 0, 1) * (BINS - 1);
    const i = Math.min(BINS - 2, Math.floor(x));
    return sm[i]! + (sm[i + 1]! - sm[i]!) * (x - i);
  };

  // 2. Per-band tint and spread.
  const bandOf = (s: Samples, sortedL: Float32Array) => {
    const acc = Array.from({ length: BANDS }, () => ({ a: 0, b: 0, a2: 0, b2: 0, n: 0 }));
    for (let i = 0; i < s.L.length; i++) {
      const k = Math.min(BANDS - 1, Math.floor(cdfAt(sortedL, s.L[i]!) * BANDS * 0.99999));
      const q = acc[k]!;
      q.a += s.a[i]!; q.b += s.b[i]!; q.a2 += s.a[i]! ** 2; q.b2 += s.b[i]! ** 2; q.n++;
    }
    return acc.map((q) => {
      const n = Math.max(1, q.n);
      const ma = q.a / n, mb = q.b / n;
      return { ma, mb, rms: Math.sqrt(Math.max(1e-8, q.a2 / n - ma * ma + q.b2 / n - mb * mb)), n: q.n };
    });
  };
  const tb = bandOf(target, tL), rb = bandOf(ref, rL);
  const bands: Band[] = tb.map((t, k) => {
    const r = rb[k]!;
    if (!t.n || !r.n) return { ta: 0, tb: 0, ra: 0, rb: 0, gain: 1 };
    return { ta: t.ma, tb: t.mb, ra: r.ma, rb: r.mb, gain: clamp(r.rms / t.rms, GAIN_MIN, GAIN_MAX) };
  });
  const bandAt = (u: number): Band => {
    const x = clamp(u * BANDS - 0.5, 0, BANDS - 1);
    const i = Math.min(BANDS - 2, Math.floor(x));
    const f = x - i, A = bands[i]!, B = bands[i + 1]!;
    const lerp = (p: number, q: number) => p + (q - p) * f;
    return { ta: lerp(A.ta, B.ta), tb: lerp(A.tb, B.tb), ra: lerp(A.ra, B.ra), rb: lerp(A.rb, B.rb), gain: lerp(A.gain, B.gain) };
  };

  // 3. Chroma ceiling from the reference.
  const rc = new Float32Array(ref.L.length);
  for (let i = 0; i < rc.length; i++) rc[i] = Math.hypot(ref.a[i]!, ref.b[i]!);
  const cmax = Math.max(0.03, quantile(rc.sort(), 0.99) * 1.1);
  const knee = 0.7 * cmax;

  const s = clamp(strength, 0, 1);
  return {
    strength: s,
    apply(L, a, b) {
      const bd = bandAt(cdfAt(tL, L));
      let na = (a - bd.ta) * bd.gain + bd.ra;
      let nb = (b - bd.tb) * bd.gain + bd.rb;
      // Only limit chroma the transform added: a color never ends up less saturated than it came in
      // because of the ceiling, so already-vivid colors outside the sample pass through.
      const C = Math.hypot(na, nb), Cin = Math.hypot(a, b);
      if (C > knee && C > Cin) {
        const soft = knee + (cmax - knee) * Math.tanh((C - knee) / (cmax - knee));
        const C2 = Math.max(soft, Math.min(C, Cin));
        na *= C2 / C; nb *= C2 / C;
      }
      const nL = mapL(L);
      // Skin keeps most of its own tint, saturation and brightness: a global match otherwise turns
      // faces grey-white and beards orange when the reference is a different scene.
      const k = s * (1 - protectSkin * skinWeight(a, b));
      const kL = s * (1 - 0.6 * protectSkin * skinWeight(a, b));
      return [L + (nL - L) * kL, a + (na - a) * k, b + (nb - b) * k];
    },
  };
}

export interface Stats { meanL: number; stdL: number; meanA: number; meanB: number; chroma: number }

export function stats(s: Samples, t?: Transform): Stats {
  let sl = 0, sl2 = 0, sa = 0, sb = 0, sc = 0;
  const n = s.L.length;
  for (let i = 0; i < n; i++) {
    let L = s.L[i]!, a = s.a[i]!, b = s.b[i]!;
    if (t) [L, a, b] = t.apply(L, a, b);
    sl += L; sl2 += L * L; sa += a; sb += b; sc += Math.hypot(a, b);
  }
  const r = (x: number) => Math.round(x * 10000) / 10000;
  return { meanL: r(sl / n), stdL: r(Math.sqrt(Math.max(0, sl2 / n - (sl / n) ** 2))), meanA: r(sa / n), meanB: r(sb / n), chroma: r(sc / n) };
}

/** Distance between two looks: mean lightness, contrast, tint and saturation, ×100. */
export function lookDistance(x: Stats, y: Stats): number {
  return Math.round(100 * Math.hypot(x.meanL - y.meanL, x.stdL - y.stdL, x.meanA - y.meanA, x.meanB - y.meanB, x.chroma - y.chroma) * 100) / 100;
}

export function cubeText(t: Transform, size = 33, title = 'resolve-free-mcp color match', log: InputLog = 'none'): string {
  const prep: Pix = log === 'apple_log' ? appleLogToRec709 : (r, g, b) => [r, g, b];
  const lines = [`TITLE "${title.replace(/"/g, '')}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  const n = size - 1;
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const [L, a, b] = srgbToOklab(...prep(ri / n, gi / n, bi / n));
        const [r, g, bb] = oklabToSrgb(...t.apply(L, a, b));
        lines.push(`${r.toFixed(6)} ${g.toFixed(6)} ${bb.toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}
