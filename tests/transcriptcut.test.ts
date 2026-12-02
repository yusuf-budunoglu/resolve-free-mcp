import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutByTranscript, wordsFromJson, type Word } from '../src/transcriptcut.ts';

/** Builds words from "text" with 0.3 s per word and the given pauses (seconds) before specific word indexes. */
function mk(text: string, t0 = 1, pauses: Record<number, number> = {}): Word[] {
  let t = t0;
  return text.split(' ').map((w, i) => {
    t += pauses[i] ?? 0.04;
    const o = { word: w, start: t, end: t + 0.3 };
    t += 0.3;
    return o;
  });
}

const text = (r: ReturnType<typeof cutByTranscript>) => r.segments.map((s) => s.text).join(' | ');

test('retake: the last take is kept', () => {
  // first attempt is abandoned mid-way, then restarted twice
  const w = mk('so today I want to show so today I want to show you how it works');
  const r = cutByTranscript(w, { maxGap: 0.28 });
  assert.match(text(r), /^so today I want to show you how it works$/);
  assert.equal(r.dropped.filter((d) => d.kind === 'retake').length, 1);
  assert.equal(r.dropped[0].text, 'so today I want to show');
});

test('retake chain of three attempts keeps only the last', () => {
  const w = mk('here is the plan here is the plan here is the plan and it is simple');
  const r = cutByTranscript(w);
  assert.equal(text(r), 'here is the plan and it is simple');
});

test('retake: earlier attempt cut off after two words', () => {
  const w = mk('so today so today we ship');
  assert.equal(text(cutByTranscript(w)), 'so today we ship');
});

test('unrelated repeated single words are not retakes', () => {
  const w = mk('the cat saw the dog and the bird');
  assert.equal(text(cutByTranscript(w)), 'the cat saw the dog and the bird');
});

test('stutter repeat is removed', () => {
  const w = mk('I I I want to go');
  const r = cutByTranscript(w);
  assert.equal(text(r), 'I want to go');
  assert.equal(r.dropped[0].kind, 'stutter');
  // stutter off keeps it
  assert.equal(text(cutByTranscript(w, { stutter: false })), 'I I I want to go');
});

test('repeat across a long pause is not a stutter', () => {
  const w = mk('no no way', 1, { 1: 1.5 });
  assert.equal(text(cutByTranscript(w)).replace(/ \| /g, ' '), 'no no way');
});

test('long gaps are shortened to max_gap, short ones kept', () => {
  const w = mk('one two three four', 0, { 2: 2.0, 3: 0.1 });
  const r = cutByTranscript(w, { maxGap: 0.28 });
  assert.equal(r.segments.length, 2);
  const kept = r.segments[1].in - w[1].end; // silence before "three" kept in piece 2
  const silence = (r.segments[0].out - w[1].end) + (w[2].start - r.segments[1].in);
  assert.ok(Math.abs(silence - 0.28) < 0.01, `silence ${silence} kept ${kept}`);
  // the 0.1 s gap stays inside one piece
  assert.match(r.segments[1].text, /three four/);
});

test('remove_words cuts fillers, with padding inside free space', () => {
  const w = mk('so um we ship uh today', 1, { 1: 0.2, 2: 0.2, 3: 0.2, 4: 0.2, 5: 0.2 });
  const r = cutByTranscript(w, { removeWords: ['um', 'Uh.'] });
  assert.equal(text(r), 'so | we ship | today');
  assert.equal(r.dropped.filter((d) => d.kind === 'removed').length, 2);
});

test('pieces never overlap and are ordered, even with overlapping word timings', () => {
  const w: Word[] = [
    { word: 'alpha', start: 0.0, end: 0.5 },
    { word: 'beta', start: 0.4, end: 0.9 }, // overlaps alpha
    { word: 'um', start: 0.92, end: 1.0 },
    { word: 'gamma', start: 1.02, end: 1.5 },
    { word: 'delta', start: 3.0, end: 3.4 },
    { word: 'um', start: 3.42, end: 3.5 },
    { word: 'echo', start: 3.52, end: 3.9 },
  ];
  const r = cutByTranscript(w, { removeWords: ['um'], pre: 0.2, post: 0.2 });
  for (let k = 0; k < r.segments.length; k++) {
    assert.ok(r.segments[k].out > r.segments[k].in);
    if (k) assert.ok(r.segments[k].in >= r.segments[k - 1].out, `overlap at ${k}`);
  }
});

test('cuts stay on word boundaries: padding never enters a dropped neighbour', () => {
  const w = mk('keep this um drop', 1, { 2: 0.03, 3: 0.03 });
  // "this" ends, then "um" starts 0.03 s later: post padding (0.08) must be limited to 0.03
  const r = cutByTranscript(w, { removeWords: ['um'], post: 0.08, pre: 0.05 });
  const um = w[2];
  const first = r.segments[0];
  assert.ok(first.out <= um.start + 1e-9, `${first.out} > ${um.start}`);
  assert.ok(r.segments[1].in >= um.end - 1e-9);
});

test('final consonant pad and start pad are applied when there is room', () => {
  const w = mk('hello there', 2);
  const r = cutByTranscript(w, { pre: 0.05, post: 0.08 });
  assert.equal(r.segments.length, 1);
  assert.ok(Math.abs(r.segments[0].in - (w[0].start - 0.05)) < 0.002);
  assert.ok(Math.abs(r.segments[0].out - (w[1].end + 0.08)) < 0.002);
});

test('start is clamped at 0 and end at duration', () => {
  const w: Word[] = [{ word: 'hi', start: 0.01, end: 0.3 }, { word: 'you', start: 0.35, end: 0.6 }];
  const r = cutByTranscript(w, { duration: 0.65 });
  assert.equal(r.segments[0].in, 0);
  assert.ok(r.segments[0].out <= 0.65);
});

test('wordsFromJson reads several layouts', () => {
  assert.equal(wordsFromJson([{ word: 'a', start: 0, end: 1 }]).length, 1);
  assert.equal(wordsFromJson({ words: [{ word: 'a', start: 0, end: 1 }] }).length, 1);
  const fw = wordsFromJson({ segments: [{ words: [{ w: ' hi', s: 0, e: 0.5, p: 0.9 }, { w: 'there', s: 0.5, e: 1 }] }] });
  assert.deepEqual(fw.map((x) => x.word), ['hi', 'there']);
});

test('empty input gives no segments', () => {
  assert.equal(cutByTranscript([]).segments.length, 0);
});
