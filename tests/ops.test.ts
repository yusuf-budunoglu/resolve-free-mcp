import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteMarkersLua, deleteTimelineLua, luaProps, setClipPropsLua } from '../src/ops.ts';
import { createServer } from '../src/server.ts';

test('luaProps validates keys and value types', () => {
  assert.equal(luaProps({ ZoomX: 1.5, Tilt: -40, FlipX: true }), '{ ZoomX = 1.5, Tilt = -40, FlipX = true }');
  assert.throws(() => luaProps({}), /empty/);
  assert.throws(() => luaProps({ Zoom: 2 }), /unsupported property "Zoom"/);
  assert.throws(() => luaProps({ constructor: 1 }), /unsupported/);
  assert.throws(() => luaProps({ ZoomX: '2' }), /finite number/);
  assert.throws(() => luaProps({ ZoomX: NaN }), /finite number/);
  assert.throws(() => luaProps({ FlipX: 1 }), /true or false/);
  assert.throws(() => luaProps({ TransitionType: 'x' }), /unsupported/);
});

test('setClipPropsLua targets the track and items', () => {
  const all = setClipPropsLua('video', 2, 'all', { Opacity: 50 });
  assert.match(all, /local props = \{ Opacity = 50 \}/);
  assert.match(all, /GetItemListInTrack\("video", 2\)/);
  assert.match(all, /SetProperties\(props\)/);
  assert.doesNotMatch(all, /SetProperty\(/);
  assert.match(setClipPropsLua('audio', 1, [1, 3], { AudioVolume: -3 }), /\(\{ \[1\] = true, \[3\] = true \}\)\[i\]/);
});

test('deleteMarkersLua needs one selector and confirm', () => {
  assert.throws(() => deleteMarkersLua({ all: true }), /refused/);
  assert.throws(() => deleteMarkersLua({ confirm: true }), /exactly one/);
  assert.throws(() => deleteMarkersLua({ confirm: true, all: true, frame: 3 }), /exactly one/);
  assert.match(deleteMarkersLua({ confirm: true, color: 'Red' }), /DeleteMarkersByColor\("Red"\)/);
  assert.match(deleteMarkersLua({ confirm: true, frame: 12 }), /DeleteMarkerAtFrame\(12\)/);
  assert.match(deleteMarkersLua({ confirm: true, all: true }), /DeleteMarkersByColor\("All"\)/);
});

test('deleteTimelineLua refuses without confirm and for scratch names', () => {
  assert.throws(() => deleteTimelineLua('Cut', undefined), /refused/);
  assert.throws(() => deleteTimelineLua('_mcp_3_4', true), /scratch/);
  const lua = deleteTimelineLua('My "cut"', true);
  assert.match(lua, /DeleteTimelines\(\{ target \}\)/);
  assert.match(lua, /My \\"cut\\"/);
});

test('server registers the new tools', () => {
  const s = createServer() as unknown as { _registeredTools: Record<string, unknown> };
  for (const n of ['set_clip_props', 'delete_markers', 'delete_timeline', 'import_subtitles']) assert.ok(s._registeredTools[n], n);
});
