// Pure logic for cutting a talking-head recording by its transcript: drops retakes (keeps the LAST take),
// stutters, listed filler words and long silences, and returns padded, non-overlapping source segments.

export interface Word { word: string; start: number; end: number }

export interface CutOptions {
  /** Silences longer than this are shortened to this length (seconds). Default 0.28. */
  maxGap?: number;
  /** Padding kept before the first word of a piece next to a removed part (seconds). Default 0.05. */
  pre?: number;
  /** Padding kept after the last word of a piece next to a removed part, so final consonants survive. Default 0.08. */
  post?: number;
  /** Words (case/punctuation ignored) to cut out, e.g. ["um", "uh", "eee"]. */
  removeWords?: string[];
  /** A restart counts when this many words repeat the start of the earlier attempt. Default 3 (2 when the attempt itself is only 2 words). */
  minMatch?: number;
  /** Longest earlier attempt, in words, that a restart may replace. Default 30. */
  maxRetakeWords?: number;
  /** Longest earlier attempt, in seconds. Default 30. */
  maxRetakeSeconds?: number;
  /** Drop immediate word repeats ("I I I want"). Default true. */
  stutter?: boolean;
  /** Largest pause between two repeated words that still counts as a stutter. Default 0.7. */
  stutterGap?: number;
  /** Source duration, used to clamp the last piece. */
  duration?: number;
}

export interface Segment { in: number; out: number; text: string }

export interface DropGroup { kind: 'retake' | 'stutter' | 'removed'; start: number; end: number; text: string }

export interface CutResult {
  segments: Segment[];
  dropped: DropGroup[];
  plan: string;
  sourceSeconds: number;
  keptSeconds: number;
}

export const norm = (w: string): string => w.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const fmt = (x: number) => x.toFixed(2);

/** Accepts [{word,start,end}], {words:[…]}, {segments:[{words:[…]}]}, also {w,s,e} / {text} spellings. */
export function wordsFromJson(j: unknown): Word[] {
  const out: Word[] = [];
  const take = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const x of arr as Array<Record<string, unknown>>) {
      const word = String(x.word ?? x.w ?? x.text ?? '');
      const start = Number(x.start ?? x.s);
      const end = Number(x.end ?? x.e);
      if (word.trim() && Number.isFinite(start) && Number.isFinite(end)) out.push({ word: word.trim(), start, end });
    }
  };
  if (Array.isArray(j)) take(j);
  else if (j && typeof j === 'object') {
    const o = j as Record<string, unknown>;
    if (Array.isArray(o.words)) take(o.words);
    if (Array.isArray(o.segments)) for (const s of o.segments as Array<Record<string, unknown>>) take(s.words);
  }
  return out;
}

type St = 'keep' | 'retake' | 'stutter' | 'removed';
interface W extends Word { n: string; st: St }

export function cutByTranscript(input: Word[], opt: CutOptions = {}): CutResult {
  const maxGap = opt.maxGap ?? 0.28;
  const pre = opt.pre ?? 0.05;
  const post = opt.post ?? 0.08;
  const minMatch = Math.max(2, opt.minMatch ?? 3);
  const maxWords = opt.maxRetakeWords ?? 30;
  const maxSecs = opt.maxRetakeSeconds ?? 30;
  const stutterGap = opt.stutterGap ?? 0.7;
  const remove = new Set((opt.removeWords ?? []).map(norm).filter(Boolean));

  // normalise: sort, drop empty tokens, make sure no word overlaps the next one
  const all: W[] = input
    .map((w) => ({ word: w.word, start: Math.max(0, w.start), end: Math.max(w.start, w.end), n: norm(w.word), st: 'keep' as St }))
    .filter((w) => w.n)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  for (let k = 0; k + 1 < all.length; k++) if (all[k].end > all[k + 1].start) all[k].end = Math.max(all[k].start, all[k + 1].start);

  for (const w of all) if (remove.has(w.n)) w.st = 'removed';
  const live = () => all.filter((w) => w.st === 'keep');

  if (opt.stutter ?? true) {
    const s = live();
    for (let k = 0; k + 1 < s.length; k++) {
      if (s[k].n === s[k + 1].n && s[k + 1].start - s[k].end <= stutterGap) s[k].st = 'stutter';
    }
  }

  // retakes: a run that repeats the start of an earlier run replaces it; nearest restart first, so chains end on the last take
  const a = live();
  let i = 0;
  while (i < a.length) {
    let hit = -1;
    for (let j = i + 2; j < a.length && j - i <= maxWords; j++) {
      if (a[j - 1].end - a[i].start > maxSecs) break;
      let t = 0;
      while (j + t < a.length && t < 24 && a[i + t].n === a[j + t].n) t++;
      if (t >= Math.max(2, Math.min(minMatch, j - i))) { hit = j; break; }
    }
    if (hit > 0) { for (let k = i; k < hit; k++) a[k].st = 'retake'; i = hit; } else i++;
  }

  // dropped groups for the plan
  const dropped: DropGroup[] = [];
  for (let k = 0; k < all.length; k++) {
    if (all[k].st === 'keep') continue;
    let e = k;
    while (e + 1 < all.length && all[e + 1].st === all[k].st) e++;
    dropped.push({ kind: all[k].st as DropGroup['kind'], start: r3(all[k].start), end: r3(all[e].end), text: all.slice(k, e + 1).map((w) => w.word).join(' ') });
    k = e;
  }

  // pieces
  const idx = all.map((w, k) => ({ w, k })).filter((x) => x.w.st === 'keep');
  const raw: Array<{ in: number; out: number; words: string[] }> = [];
  const lim = (k: number, dir: 1 | -1) => {
    // free time between word k and its immediate neighbour (kept or not), never negative
    const nb = all[k + dir];
    if (!nb) return dir === 1 ? Infinity : all[k].start;
    return Math.max(0, dir === 1 ? nb.start - all[k].end : all[k].start - nb.end);
  };
  if (idx.length) {
    let cur = { in: Math.max(0, idx[0].w.start - Math.min(pre, lim(idx[0].k, -1))), out: 0, words: [] as string[] };
    for (let m = 0; m < idx.length; m++) {
      const { w, k } = idx[m];
      cur.words.push(w.word);
      const nx = idx[m + 1];
      if (!nx) { cur.out = w.end + Math.min(post, lim(k, 1)); break; }
      const hasRemoved = nx.k - k > 1;
      const gap = nx.w.start - w.end;
      if (!hasRemoved && gap <= maxGap) continue;
      if (hasRemoved) {
        cur.out = w.end + Math.min(post, lim(k, 1));
        raw.push(cur);
        cur = { in: nx.w.start - Math.min(pre, lim(nx.k, -1)), out: 0, words: [] };
      } else {
        const keep = Math.min(Math.max(post, pre, maxGap / 2), gap / 2);
        cur.out = w.end + keep;
        raw.push(cur);
        cur = { in: nx.w.start - keep, out: 0, words: [] };
      }
    }
    raw.push(cur);
  }
  if (opt.duration) for (const p of raw) { p.out = Math.min(p.out, opt.duration); p.in = Math.min(p.in, opt.duration); }

  // no overlap, merge touching, drop slivers
  const segments: Segment[] = [];
  for (const p of raw) {
    let s = p.in;
    const prev = segments[segments.length - 1];
    if (prev && s < prev.out) s = prev.out;
    if (p.out - s < 0.02) continue;
    if (prev && s - prev.out < 0.001) { prev.out = r3(p.out); prev.text += ' ' + p.words.join(' '); continue; }
    segments.push({ in: r3(s), out: r3(p.out), text: p.words.join(' ') });
  }

  const sourceSeconds = all.length ? all[all.length - 1].end - all[0].start : 0;
  const keptSeconds = segments.reduce((t, s) => t + (s.out - s.in), 0);
  const lines: string[] = [];
  segments.forEach((s, n) => lines.push(`KEEP ${n + 1}: ${fmt(s.in)}-${fmt(s.out)} (${fmt(s.out - s.in)}s)  ${s.text}`));
  for (const d of dropped) lines.push(`DROP ${d.kind}: ${fmt(d.start)}-${fmt(d.end)}  ${d.text}`);
  lines.push(`Kept ${fmt(keptSeconds)}s of ${fmt(sourceSeconds)}s spoken span, ${segments.length} pieces.`);
  return { segments, dropped, plan: lines.join('\n'), sourceSeconds: r3(sourceSeconds), keptSeconds: r3(keptSeconds) };
}
