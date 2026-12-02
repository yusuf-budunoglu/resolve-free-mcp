import { luaStr } from './bridge.ts';

/**
 * TimelineItem properties that TimelineItem:SetProperties accepts, as documented in
 * DaVinciResolveScript.pyi (class TimelineItemProperties). Only plain number / boolean keys are
 * listed: read-only keys (Transition type/category) and keys that take Resolve constants
 * (CompositeMode, Scaling, RetimeProcess, ...) are left to run_lua.
 */
export const CLIP_PROP_KEYS: Readonly<Record<string, 'number' | 'boolean'>> = {
  TransformEnabled: 'boolean', Pan: 'number', Tilt: 'number', ZoomX: 'number', ZoomY: 'number', ZoomGang: 'boolean',
  RotationAngle: 'number', AnchorPointX: 'number', AnchorPointY: 'number', Pitch: 'number', Yaw: 'number',
  FlipX: 'boolean', FlipY: 'boolean',
  CroppingEnabled: 'boolean', CropLeft: 'number', CropRight: 'number', CropTop: 'number', CropBottom: 'number',
  CropSoftness: 'number', CropRetain: 'boolean',
  DynamicZoomEnabled: 'boolean', CompositeEnabled: 'boolean', Opacity: 'number',
  LensCorrectionEnabled: 'boolean', Distortion: 'number', RetimeAndScalingEnabled: 'boolean',
  AudioVolumeEnabled: 'boolean', AudioVolume: 'number', AudioPanEnabled: 'boolean', AudioPan: 'number',
  AudioPitchEnabled: 'boolean', AudioPitchSemiTones: 'number', AudioPitchCents: 'number',
};

/** Validates a props object against CLIP_PROP_KEYS and renders it as a Lua table constructor. */
export function luaProps(props: Record<string, unknown>): string {
  const keys = Object.keys(props);
  if (!keys.length) throw new Error('props is empty');
  const parts: string[] = [];
  for (const k of keys) {
    const want = Object.hasOwn(CLIP_PROP_KEYS, k) ? CLIP_PROP_KEYS[k] : undefined;
    if (!want) throw new Error(`unsupported property "${k}". Allowed: ${Object.keys(CLIP_PROP_KEYS).join(', ')}`);
    const v = props[k];
    if (want === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`property ${k} needs a finite number`);
    } else if (typeof v !== 'boolean') {
      throw new Error(`property ${k} needs true or false`);
    }
    parts.push(`${k} = ${v}`);
  }
  return `{ ${parts.join(', ')} }`;
}

/** Lua for set_clip_props: runs against `tl` (already bound) and returns per-item results. */
export function setClipPropsLua(trackType: 'video' | 'audio', track: number, items: 'all' | number[], props: Record<string, unknown>): string {
  const pick = items === 'all' ? 'true' : `({ ${items.map((i) => `[${i}] = true`).join(', ')} })[i]`;
  return `local props = ${luaProps(props)}
    if tl:GetTrackCount("${trackType}") < ${track} then error("timeline has no ${trackType} track ${track}") end
    local out = {}
    for i, it in ipairs(tl:GetItemListInTrack("${trackType}", ${track}) or {}) do
      if ${pick} then
        local okc, r = pcall(function() return it:SetProperties(props) end)
        out[#out + 1] = { index = i, name = it:GetName(), ok = okc and r == true, error = (not okc) and tostring(r) or nil }
      end
    end
    return { timeline = tl:GetName(), results = out }`;
}

export const MARKER_COLORS = ['Blue', 'Cyan', 'Green', 'Yellow', 'Red', 'Pink', 'Purple', 'Fuchsia', 'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream'] as const;

export interface DeleteMarkersArgs { color?: string; frame?: number; all?: boolean; confirm?: boolean }

/** Exactly one selector (color, frame, all) and confirm=true; returns the Lua that deletes on `tl`. */
export function deleteMarkersLua(a: DeleteMarkersArgs): string {
  const sel = [a.color !== undefined, a.frame !== undefined, a.all === true].filter(Boolean).length;
  if (sel !== 1) throw new Error('give exactly one of color, frame or all=true');
  if (a.confirm !== true) throw new Error('refused: deleting markers cannot be undone from here. Ask the user, then call again with confirm=true.');
  const body = a.color !== undefined ? `tl:DeleteMarkersByColor(${luaStr(a.color)})`
    : a.frame !== undefined ? `tl:DeleteMarkerAtFrame(${Math.trunc(a.frame)})`
    : 'tl:DeleteMarkersByColor("All")';
  return `local before = 0; for _ in pairs(tl:GetMarkers() or {}) do before = before + 1 end
    local okd = ${body}
    local after = 0; for _ in pairs(tl:GetMarkers() or {}) do after = after + 1 end
    return { timeline = tl:GetName(), ok = okd, markers_before = before, markers_after = after }`;
}

/** Lua for delete_timeline (refusal of a missing confirm happens here, before any Lua is sent). */
export function deleteTimelineLua(name: string, confirm: boolean | undefined): string {
  if (confirm !== true) throw new Error('refused: deleting a timeline cannot be undone from here. Ask the user, then call again with confirm=true.');
  if (/^_mcp_\d+_\d+$/.test(name)) throw new Error('that name is a bridge scratch timeline; the bridge cleans those up itself');
  return `local target; local others = {}
    local cur = p:GetCurrentTimeline()
    local curname = cur and cur:GetName() or nil
    for i = 1, p:GetTimelineCount() do
      local t = p:GetTimelineByIndex(i); local n = t:GetName()
      if n == ${luaStr(name)} then target = t
      elseif not n:match("^_mcp_%d+_%d+$") then others[#others + 1] = t end
    end
    if not target then error("no timeline named " .. ${luaStr(name)}) end
    local switched
    if curname == ${luaStr(name)} then
      if #others == 0 then error("refused: it is the only timeline and it is open; create another timeline first") end
      if not p:SetCurrentTimeline(others[1]) then error("could not switch away from the current timeline") end
      switched = others[1]:GetName()
    end
    local okd = p:GetMediaPool():DeleteTimelines({ target })
    return { deleted = okd == true, name = ${luaStr(name)}, switched_to = switched }`;
}
