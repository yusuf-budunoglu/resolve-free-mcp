import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFcpxml, frameDuration, timecodeSeconds } from '../src/fcpxml.ts';
import { probe, grabFrames, type MediaInfo } from '../src/media.ts';
import { buildTransform, cubeText, lookDistance, oklabToSrgb, samplesFrom, srgbToOklab, stats } from '../src/colormatch.ts';
import { otioNotes, otioRequest, payloadFromOtio } from '../src/otio.ts';
import { Bridge, requestChunk } from '../src/bridge.ts';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const A = path.join(fx, 'a.mp4'), B = path.join(fx, 'g.mp4'), M = path.join(fx, 'music.m4a');
const G = path.join(fx, 'g.mp4'), GG = path.join(fx, 'g_graded.mp4');

test('frame durations', () => {
  assert.deepEqual(frameDuration(25), [1, 25]);
  assert.deepEqual(frameDuration(29.97), [1001, 30000]);
  assert.deepEqual(frameDuration(23.976), [1001, 24000]);
  assert.throws(() => frameDuration(26.5));
  assert.equal(timecodeSeconds('01:00:00:12', 25), 3600.48);
});

test('probe reads timecode, fps and audio', async () => {
  const a = await probe(A);
  assert.equal(a.fps, 25);
  assert.equal(a.timecode, '01:00:00:00');
  assert.ok(a.hasAudio && a.hasVideo);
  const m = await probe(M);
  assert.ok(m.hasAudio && !m.hasVideo);
});

test('fcpxml: main track, gap, overlay and music lane', async () => {
  const media = new Map<string, MediaInfo>();
  for (const p of [A, B, M]) media.set(path.resolve(p), await probe(p));
  const r = buildFcpxml({
    name: 'Test & cut', fps: 25, width: 1920, height: 1080,
    clips: [
      { path: A, in: 1, out: 3 },
      { path: B, at: 3, in: 0, out: 1.5 },
      { path: B, lane: 1, at: 0.6, in: 0, out: 1 },
      { path: M, lane: -1, at: 0, out: 6 },
    ],
  }, media);
  // a: 2 s, gap 1 s, b: 1.5 s => 4.5 s main; music runs to 6 s => trailing gap
  assert.equal(r.frames, 150);
  assert.match(r.xml, /<gap name="Gap" offset="2s" duration="1s"/);
  assert.match(r.xml, /name="g" offset="3s" duration="38\/25s"/);
  // a.mp4 has timecode 01:00:00:00, so its in-point at 1 s is start 3601 s
  assert.match(r.xml, /name="a" offset="0s" duration="2s" start="3601s"/);
  // overlay at 0.6 s sits inside clip a: local start 3601.6 s
  assert.match(r.xml, /lane="1" name="g" offset="18008\/5s"/);
  assert.match(r.xml, /lane="-1" name="music"/);
  assert.match(r.xml, /Test &amp; cut/);
  assert.match(r.xml, /src="file:\/\//);
  assert.throws(() => buildFcpxml({ name: 'x', fps: 25, width: 1, height: 1, clips: [{ path: A, out: 99 }] }, media), /past the end/);
});

test('oklab round trip', () => {
  for (const c of [[0, 0, 0], [1, 1, 1], [0.2, 0.5, 0.9], [1, 0, 0]] as const) {
    const back = oklabToSrgb(...srgbToOklab(c[0], c[1], c[2]));
    back.forEach((v, i) => assert.ok(Math.abs(v - c[i]!) < 1e-4, `${c} -> ${back}`));
  }
});

test('color match: identity when target == reference, closer when different', async () => {
  const a = samplesFrom(await grabFrames(G, 8));
  const same = buildTransform(a, a);
  const cube = cubeText(same, 17).split('\n').filter((l) => /^[\d.]+ [\d.]+ [\d.]+$/.test(l));
  assert.equal(cube.length, 17 ** 3);
  let maxErr = 0;
  cube.forEach((l, k) => {
    const [r, g, b] = l.split(' ').map(Number) as [number, number, number];
    const ri = k % 17, gi = Math.floor(k / 17) % 17, bi = Math.floor(k / 289);
    maxErr = Math.max(maxErr, Math.abs(r - ri / 16), Math.abs(g - gi / 16), Math.abs(b - bi / 16));
  });
  assert.ok(maxErr < 0.12, `identity LUT drift ${maxErr}`);

  const b = samplesFrom(await grabFrames(GG, 8));
  const t = buildTransform(a, b);
  const before = lookDistance(stats(a), stats(b)), after = lookDistance(stats(a, t), stats(b));
  assert.ok(after < before / 5, `before ${before} after ${after}`);
});

test('otio request round trip', () => {
  const doc = otioRequest('return { id = "x" }');
  assert.deepEqual(otioNotes(doc), ['return { id = "x" }']);
  const resp = otioRequest(`MCP1 ${Buffer.from('{"ok":true}').toString('hex')}`);
  assert.equal(payloadFromOtio(resp), '{"ok":true}');
});

test('bridge client against a fake file-channel bridge', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rfm-'));
  await fs.writeFile(path.join(dir, 'gen-1.json'), '{"gen":1,"state":"running"}');
  await fs.writeFile(path.join(dir, 'gen-2.json'), JSON.stringify({ gen: 2, state: 'running', version: '0.1.0' }));
  const b = new Bridge(dir);
  const h = await b.hello();
  assert.equal(h?.gen, 2);
  assert.equal(h?.channel, 'file');
  // fake bridge: answer req-2-n.lua with resp-2-n.json echoing the decoded code
  let stop = false;
  const fake = (async () => {
    let n = 1;
    while (!stop) {
      const req = path.join(dir, `req-2-${n}.lua`);
      const src = await fs.readFile(req, 'utf8').catch(() => undefined);
      if (src) {
        const hexcode = /codehex = "([0-9a-f]*)"/.exec(src)![1]!;
        await fs.writeFile(path.join(dir, `resp-2-${n}.json`), JSON.stringify({ ok: true, seq: n, result: Buffer.from(hexcode, 'hex').toString() }));
        n++;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  assert.equal((await b.call('run', 'return "ü"')).result, 'return "ü"');
  assert.equal((await b.call('run', 'second')).result, 'second');
  await b.pruneOlder(2);
  await assert.rejects(fs.access(path.join(dir, 'gen-1.json')));
  stop = true;
  await fake;
  assert.match(requestChunk('id', 'run', 'x'), /codehex = "78"/);
});
