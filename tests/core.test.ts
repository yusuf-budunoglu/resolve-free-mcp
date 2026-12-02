import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFcpxml, frameDuration, timecodeSeconds } from '../src/fcpxml.ts';
import { probe, grabFrames, type MediaInfo } from '../src/media.ts';
import { appleLogToLinear, appleLogToRec709, buildTransform, cubeText, lookDistance, oklabToSrgb, samplesFrom, srgbToOklab, stats } from '../src/colormatch.ts';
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

// What the Lua bridge's otio_emit leaves behind after Timeline:Export(EXPORT_OTIO): an empty
// timeline whose one marker carries the answer as "MCP1 <hex>" under metadata.Resolve_OTIO.Note.
function exportedAnswer(payload: object): string {
  return JSON.stringify({
    OTIO_SCHEMA: 'Timeline.1', name: '_mcp_2_1', metadata: {},
    tracks: {
      OTIO_SCHEMA: 'Stack.1', name: 'tracks', metadata: {}, children: [],
      markers: [{
        OTIO_SCHEMA: 'Marker.2', name: 'MCP', color: 'BLUE',
        metadata: { Resolve_OTIO: { Keywords: [], Note: `MCP1 ${Buffer.from(JSON.stringify(payload)).toString('hex')}` } },
        marked_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 0 }, duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 1 } },
      }],
    },
  });
}

test('bridge client against a fake otio-channel bridge', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rfm-otio-'));
  await fs.writeFile(path.join(dir, 'gen-1.otio'), exportedAnswer({ gen: 1, state: 'running', version: '0.1.0' }));
  const b = new Bridge(dir);
  const h = await b.hello();
  assert.equal(h?.gen, 1);
  assert.equal(h?.channel, 'otio');
  let stop = false;
  const fake = (async () => {
    let n = 1;
    while (!stop) {
      const src = await fs.readFile(path.join(dir, `req-1-${n}.otio`), 'utf8').catch(() => undefined);
      if (src) {
        // like the Lua: read the MCPReq marker note, which is a Lua chunk with id and codehex
        const chunk = otioNotes(src)[0]!;
        const id = /id = "([0-9a-f]+)"/.exec(chunk)![1];
        const code = Buffer.from(/codehex = "([0-9a-f]*)"/.exec(chunk)![1]!, 'hex').toString();
        const out = path.join(dir, `resp-1-${n}.otio`);
        await fs.writeFile(`${out}.tmp`, exportedAnswer({ v: 1, id, seq: n, ok: true, result: code }));
        await fs.rename(`${out}.tmp`, out);
        n++;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  assert.equal((await b.call('run', 'return "ü"')).result, 'return "ü"');
  assert.equal(await b.lua('second'), 'second');
  assert.equal(await b.unanswered(), false);
  stop = true;
  await fake;
  // an answer that arrives after a timeout is matched by its seq
  await assert.rejects(b.call('run', 'slow', 150), /no answer/);
  assert.equal(await b.unanswered(), true);
  await fs.writeFile(path.join(dir, 'resp-1-3.otio'), exportedAnswer({ ok: true, seq: 3, result: 'late' }));
  assert.equal(await b.unanswered(), false);
});

test('apple log curve', () => {
  // Apple Log Profile white paper: 18% grey encodes to about 0.488
  assert.ok(Math.abs(appleLogToLinear(0.4882) - 0.18) < 0.002, String(appleLogToLinear(0.4882)));
  assert.ok(Math.abs(appleLogToLinear(0) - -0.05641088) < 1e-9);
  // continuous at the toe/log join (Pt ~ 0.2086)
  assert.ok(Math.abs(appleLogToLinear(0.2085) - appleLogToLinear(0.2087)) < 1e-3);
  let prev = -Infinity;
  for (let i = 0; i <= 1000; i++) {
    const v = appleLogToLinear(i / 1000);
    assert.ok(v >= prev, `not monotonic at ${i}`);
    prev = v;
  }
  // grey card lands on a plausible Rec.709 code (~0.41), neutral stays neutral, output stays in range
  const g = appleLogToRec709(0.4882, 0.4882, 0.4882);
  assert.ok(Math.abs(g[0] - 0.409) < 0.02, String(g));
  assert.ok(Math.abs(g[0] - g[1]) < 0.01 && Math.abs(g[1] - g[2]) < 0.01);
  for (const c of [0, 0.3, 1]) appleLogToRec709(c, 1 - c, c).forEach((v) => assert.ok(v >= 0 && v <= 1));
  // the sample path converts too: an 8-bit grey code of 124 (0.486) is a mid grey in Rec.709
  const a = samplesFrom({ width: 1, height: 1, frames: [new Uint8Array([124, 124, 124])] }, 10, 'apple_log');
  assert.ok(a.L[0]! > 0.47 && a.L[0]! < 0.56, String(a.L[0]));
});
