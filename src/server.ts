import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Bridge, BridgeError, luaStr, START_HINT } from './bridge.ts';
import { bridgeInstalled, installBridge } from './install.ts';
import { buildFcpxml } from './fcpxml.ts';
import { grabFrames, probe, runTool, type MediaInfo } from './media.ts';
import { buildTransform, cubeText, lookDistance, samplesFrom, stats } from './colormatch.ts';
import { CLIP_PROP_KEYS, MARKER_COLORS, deleteMarkersLua, deleteTimelineLua, setClipPropsLua } from './ops.ts';
import { cutByTranscript, wordsFromJson, type Word } from './transcriptcut.ts';
import { transcribeWords } from './transcribe.ts';
import { apiDocsDir, lutRoot, stateDir } from './paths.ts';

const VERSION = '0.1.0';
const LUT_SUBDIR = 'ResolveFreeMCP';

type Content = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (v: unknown): Content => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });

function fail(e: unknown): Content {
  if (e instanceof BridgeError) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.code, message: e.message, hint: e.hint || undefined }, null, 2) }] };
  }
  return { isError: true, content: [{ type: 'text', text: (e as Error)?.message ?? String(e) }] };
}

const wrap = <A>(fn: (a: A) => Promise<unknown>) => async (a: A): Promise<Content> => {
  try { return ok(await fn(a)); } catch (e) { return fail(e); }
};

const fwd = (p: string) => path.resolve(p).replace(/\\/g, '/');

// Lua snippets ------------------------------------------------------------------------------------

const LUA_NEED_PROJECT = `local p = project(); if not p then error("no project is open in Resolve") end`;

const timelineByName = (name?: string) => name
  ? `local tl; for i = 1, p:GetTimelineCount() do local t = p:GetTimelineByIndex(i); if t:GetName() == ${luaStr(name)} then tl = t end end
     if not tl then error("no timeline named " .. ${luaStr(name)}) end`
  : `local tl = p:GetCurrentTimeline(); if not tl then error("no current timeline") end`;

export function createServer(bridge = new Bridge()): McpServer {
  const server = new McpServer({ name: 'resolve-free-mcp', version: VERSION });

  // status & setup ------------------------------------------------------------------------------

  server.registerTool('resolve_status', {
    description: 'Whether the in-Resolve bridge is running, which channel it uses (file or otio), Resolve product/version and current page. Read-only. When it is not running, the answer says what the user has to click.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => {
    const installed = await bridgeInstalled();
    const h = await bridge.hello();
    if (!h) return { running: false, bridge_installed: installed, state_dir: stateDir(), hint: installed ? START_HINT : 'Run install_bridge, restart Resolve once, then click Workspace > Scripts > resolve_free_mcp.' };
    try {
      const a = await bridge.call('ping', '', 8000);
      await bridge.pruneOlder(h.gen);
      return { running: true, gen: h.gen, channel: h.channel, ...(a.result as object), state_dir: stateDir() };
    } catch (e) {
      return { running: false, last_seen_gen: h.gen, channel: h.channel, reason: (e as Error).message, hint: START_HINT };
    }
  }));

  server.registerTool('install_bridge', {
    description: 'Copies the Lua bridge into Resolve\'s Workspace > Scripts menu (per-user Fusion/Scripts/Utility folder). After the first install Resolve must be restarted once; then the user clicks Workspace > Scripts > resolve_free_mcp each time Resolve opens.',
    inputSchema: {},
  }, wrap(async () => installBridge()));

  server.registerTool('stop_bridge', {
    description: 'Stops the bridge loop inside Resolve. The user has to click the script again to restart it.',
    inputSchema: {},
  }, wrap(async () => (await bridge.call('stop', '', 10000)).result));

  // generic ---------------------------------------------------------------------------------------

  server.registerTool('run_lua', {
    description: 'Runs a Lua chunk inside DaVinci Resolve and returns its first return value as JSON, with captured print output. Globals: resolve, fusion, and helpers project(), mediapool(), timeline(). Call methods with a colon (p:GetName()); API lists are 1-based tables. Can change the project. Look methods up with api_docs first. Avoid Studio-only features on the free edition: they open an upgrade dialog that blocks the bridge.',
    inputSchema: {
      code: z.string().min(1).describe('Lua source; `return` a value to get it back.'),
      timeout_s: z.number().int().min(1).max(600).default(30),
    },
  }, wrap(async ({ code, timeout_s }: { code: string; timeout_s: number }) => {
    const a = await bridge.call('run', code, timeout_s * 1000);
    return a;
  }));

  server.registerTool('api_docs', {
    description: "Searches Blackmagic's shipped scripting reference (DaVinciResolveScript.pyi) for method signatures and docstrings. Read-only and local.",
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(20).default(8) },
    annotations: { readOnlyHint: true },
  }, wrap(async ({ query, limit }: { query: string; limit: number }) => {
    const file = path.join(apiDocsDir(), 'DaVinciResolveScript.pyi');
    const text = await fs.readFile(file, 'utf8').catch(() => { throw new Error(`reference not found at ${file}`); });
    const lines = text.split(/\r?\n/);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    let cls = '';
    const hits: Array<{ score: number; text: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      const c = /^class (\w+)/.exec(l);
      if (c) { cls = c[1]!; continue; }
      if (!/^\s+def /.test(l)) continue;
      const doc = (lines[i + 1] ?? '').trim().replace(/^"""|"""$/g, '');
      const hay = `${cls} ${l} ${doc}`.toLowerCase();
      const score = words.reduce((s, w) => s + (hay.includes(w) ? (l.toLowerCase().includes(w) ? 3 : 1) : 0), 0);
      if (score > 0) hits.push({ score, text: `${cls}.${l.trim().replace(/^def /, '')}  # ${doc}` });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit).map((h) => h.text);
  }));

  // project reading -------------------------------------------------------------------------------

  server.registerTool('project_info', {
    description: 'Open project: name, timeline count, current timeline, frame rate, resolution, current page.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => bridge.lua(`${LUA_NEED_PROJECT}
    local tl = p:GetCurrentTimeline()
    return { project = p:GetName(), timelines = p:GetTimelineCount(), current_timeline = tl and tl:GetName() or nil,
      fps = p:GetSetting("timelineFrameRate"), width = p:GetSetting("timelineResolutionWidth"),
      height = p:GetSetting("timelineResolutionHeight"), page = resolve:GetCurrentPage(),
      product = resolve:GetProductName(), version = resolve:GetVersionString() }`)));

  server.registerTool('list_timelines', {
    description: 'Timelines in the open project with start/end frame and track counts.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => bridge.lua(`${LUA_NEED_PROJECT}
    local out, cur = {}, p:GetCurrentTimeline()
    for i = 1, p:GetTimelineCount() do
      local t = p:GetTimelineByIndex(i)
      local n = t:GetName()
      if n:sub(1, 5) ~= "_mcp_" then
        out[#out + 1] = { index = i, name = n, start = t:GetStartFrame(), ["end"] = t:GetEndFrame(),
          video_tracks = t:GetTrackCount("video"), audio_tracks = t:GetTrackCount("audio"),
          current = cur ~= nil and cur:GetName() == n }
      end
    end
    return out`)));

  server.registerTool('timeline_items', {
    description: 'Clips on a timeline (current one by default): track, index, name, timeline start/end frames, source file.',
    inputSchema: {
      timeline: z.string().optional().describe('Timeline name; default the current one.'),
      track_type: z.enum(['video', 'audio', 'subtitle']).default('video'),
    },
    annotations: { readOnlyHint: true },
  }, wrap(async ({ timeline, track_type }: { timeline?: string; track_type: string }) => bridge.lua(`${LUA_NEED_PROJECT}
    ${timelineByName(timeline)}
    local out = {}
    for t = 1, tl:GetTrackCount("${track_type}") do
      for i, it in ipairs(tl:GetItemListInTrack("${track_type}", t) or {}) do
        local mpi = it:GetMediaPoolItem()
        out[#out + 1] = { track = t, index = i, name = it:GetName(), start = it:GetStart(), ["end"] = it:GetEnd(),
          duration = it:GetDuration(), file = mpi and mpi:GetClipProperty("File Path") or nil }
      end
    end
    return { timeline = tl:GetName(), items = out }`)));

  server.registerTool('media_pool', {
    description: 'Every clip in the Media Pool, folder by folder: name, file path, duration, fps, type.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => bridge.lua(`${LUA_NEED_PROJECT}
    local out = {}
    local function walk(f, prefix)
      for _, c in ipairs(f:GetClipList() or {}) do
        out[#out + 1] = { folder = prefix, name = c:GetName(), file = c:GetClipProperty("File Path"),
          duration = c:GetClipProperty("Duration"), fps = c:GetClipProperty("FPS"), type = c:GetClipProperty("Type") }
      end
      for _, s in ipairs(f:GetSubFolderList() or {}) do walk(s, prefix .. "/" .. s:GetName()) end
    end
    walk(p:GetMediaPool():GetRootFolder(), "")
    return out`)));

  // project changes -------------------------------------------------------------------------------

  server.registerTool('import_media', {
    description: 'Imports files into the Media Pool, optionally into a bin (created under the root if missing).',
    inputSchema: { paths: z.array(z.string()).min(1), bin: z.string().optional() },
  }, wrap(async ({ paths, bin }: { paths: string[]; bin?: string }) => bridge.lua(`${LUA_NEED_PROJECT}
    local mp = p:GetMediaPool()
    ${bin ? `local root = mp:GetRootFolder(); local target
    for _, s in ipairs(root:GetSubFolderList() or {}) do if s:GetName() == ${luaStr(bin)} then target = s end end
    target = target or mp:AddSubFolder(root, ${luaStr(bin)}); mp:SetCurrentFolder(target)` : ''}
    local items = mp:ImportMedia({ ${paths.map((p) => luaStr(fwd(p))).join(', ')} }) or {}
    local out = {}
    for _, c in ipairs(items) do out[#out + 1] = c:GetName() end
    return { imported = out, requested = ${paths.length} }`, 120000)));

  server.registerTool('add_marker', {
    description: 'Adds a marker to a timeline. frame counts from the timeline start (0 = first frame).',
    inputSchema: {
      frame: z.number().int().min(0),
      color: z.enum(['Blue', 'Cyan', 'Green', 'Yellow', 'Red', 'Pink', 'Purple', 'Fuchsia', 'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream']).default('Blue'),
      name: z.string().default(''),
      note: z.string().default(''),
      duration: z.number().int().min(1).default(1),
      timeline: z.string().optional(),
    },
  }, wrap(async (a: { frame: number; color: string; name: string; note: string; duration: number; timeline?: string }) => bridge.lua(`${LUA_NEED_PROJECT}
    ${timelineByName(a.timeline)}
    return { added = tl:AddMarker(${a.frame}, ${luaStr(a.color)}, ${luaStr(a.name)}, ${luaStr(a.note)}, ${a.duration}) }`)));

  server.registerTool('set_clip_props', {
    description: `Sets transform/crop/composite/audio properties on timeline clips (current timeline) with TimelineItem:SetProperties, all keys of one clip applied or none. Allowed keys: ${Object.keys(CLIP_PROP_KEYS).join(', ')}. Ranges per Blackmagic: ZoomX/ZoomY 0-100, Opacity 0-100, RotationAngle -360..360, Pan/Tilt in pixels. Measured: Tilt negative = image moves down. Returns per-clip success.`,
    inputSchema: {
      track_type: z.enum(['video', 'audio']).default('video'),
      track: z.number().int().min(1).default(1),
      items: z.union([z.literal('all'), z.array(z.number().int().min(1)).min(1)]).default('all').describe('1-based clip indices on the track (as in timeline_items), or "all".'),
      props: z.record(z.union([z.number(), z.boolean()])).describe('e.g. { "ZoomX": 1.2, "ZoomY": 1.2, "Tilt": -40 }'),
    },
  }, wrap(async (a: { track_type: 'video' | 'audio'; track: number; items: 'all' | number[]; props: Record<string, number | boolean> }) => {
    const body = setClipPropsLua(a.track_type, a.track, a.items, a.props);
    return bridge.lua(`${LUA_NEED_PROJECT}
      ${timelineByName()}
      ${body}`, 60000);
  }));

  server.registerTool('delete_markers', {
    description: 'Deletes timeline markers: all of one color, the one at a frame, or every marker. Destructive: needs confirm=true, and refuses without it.',
    inputSchema: {
      color: z.enum(MARKER_COLORS).optional(),
      frame: z.number().int().min(0).optional().describe('Frame as used by add_marker (0 = first frame of the timeline).'),
      all: z.boolean().optional().describe('Delete every marker.'),
      timeline: z.string().optional().describe('Timeline name; default the current one.'),
      confirm: z.boolean().optional(),
    },
    annotations: { destructiveHint: true },
  }, wrap(async (a: { color?: string; frame?: number; all?: boolean; timeline?: string; confirm?: boolean }) => {
    const body = deleteMarkersLua(a);
    return bridge.lua(`${LUA_NEED_PROJECT}
      ${timelineByName(a.timeline)}
      ${body}`);
  }));

  server.registerTool('delete_timeline', {
    description: 'Deletes a timeline by name (MediaPool:DeleteTimelines). Destructive: needs confirm=true. If it is the open timeline, Resolve first switches to another timeline; with none to switch to, it refuses.',
    inputSchema: { name: z.string().min(1), confirm: z.boolean().optional() },
    annotations: { destructiveHint: true },
  }, wrap(async (a: { name: string; confirm?: boolean }) => bridge.lua(`${LUA_NEED_PROJECT}
    ${deleteTimelineLua(a.name, a.confirm)}`)));

  server.registerTool('import_subtitles', {
    description: 'Imports an .srt into the Media Pool and tries to put it on a subtitle track of the current timeline (adds the track if missing, appends at the timeline start). The scripting reference documents no way to place an SRT, so placement is attempted with MediaPool:AppendToTimeline and checked: the result says placed=true or false. When false, the SRT is in the Media Pool and has to be dragged onto a subtitle track by hand.',
    inputSchema: { path: z.string().min(1).describe('Path to the .srt file.'), place: z.boolean().default(true) },
  }, wrap(async (a: { path: string; place: boolean }) => {
    const file = path.resolve(a.path);
    await fs.access(file).catch(() => { throw new Error(`file not found: ${file}`); });
    return bridge.lua(`${LUA_NEED_PROJECT}
      local mp = p:GetMediaPool()
      local items = mp:ImportMedia({ { FilePath = ${luaStr(fwd(file))} } }) or {}
      local item = items[1]
      if not item then error("ImportMedia did not import the file") end
      local res = { media_pool_item = item:GetName(), placed = false }
      local tl = p:GetCurrentTimeline()
      if ${a.place ? 'true' : 'false'} and tl then
        if tl:GetTrackCount("subtitle") == 0 then tl:AddTrack("subtitle") end
        local before = #(tl:GetItemListInTrack("subtitle", 1) or {})
        local appended = mp:AppendToTimeline({ { mediaPoolItem = item, recordFrame = tl:GetStartFrame() } }) or {}
        res.placed = #(tl:GetItemListInTrack("subtitle", 1) or {}) > before
        if not res.placed and #appended > 0 then
          tl:DeleteClips(appended)
          res.note = "AppendToTimeline put the SRT on a non-subtitle track; that was undone"
        elseif not res.placed then
          res.note = "AppendToTimeline did not place the SRT"
        end
      elseif ${a.place ? 'true' : 'false'} then
        res.note = "no current timeline"
      end
      return res`, 60000);
  }));

  // FCPXML timeline -------------------------------------------------------------------------------

  const clipSchema = z.object({
    path: z.string(),
    in: z.number().min(0).optional().describe('Source in-point, seconds.'),
    out: z.number().min(0).optional().describe('Source out-point, seconds (default end of file).'),
    lane: z.number().int().optional().describe('0/omitted = main track in order; 1,2… = video tracks above; -1,-2… = audio lanes (music, VO).'),
    at: z.number().min(0).optional().describe('Timeline position, seconds. Required when lane is not 0.'),
    name: z.string().optional(),
  });

  type BuildArgs = { name: string; clips: Array<z.infer<typeof clipSchema>>; fps?: number; width?: number; height?: number; out_path?: string; import: boolean };

  server.registerTool('build_timeline', {
    description: 'Builds a cut as an FCPXML 1.9 file from a list of clips with in/out points (main track in order, plus overlay video and audio lanes), probing each file with ffprobe. With import=true and the bridge running, it is imported into the open project and made current; otherwise the user imports it via File > Import > Timeline. Needs no scripting access, so it also works when the bridge is not running.',
    inputSchema: {
      name: z.string().min(1),
      clips: z.array(clipSchema).min(1),
      fps: z.number().positive().optional().describe('Timeline fps; default the first video clip\'s.'),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      out_path: z.string().optional().describe('Where to write the .fcpxml; default the state folder.'),
      import: z.boolean().default(true),
    },
  }, wrap((a: BuildArgs) => buildAndImport(a)));

  async function buildAndImport(a: BuildArgs): Promise<Record<string, unknown>> {
    const media = new Map<string, MediaInfo>();
    for (const c of a.clips) {
      const key = path.resolve(c.path);
      if (!media.has(key)) media.set(key, await probe(key));
    }
    const firstVideo = [...media.values()].find((m) => m.hasVideo && !m.isImage);
    const fps = a.fps ?? (firstVideo?.fps ? Math.round(firstVideo.fps * 1000) / 1000 : 25);
    const width = a.width ?? firstVideo?.width ?? 1920;
    const height = a.height ?? firstVideo?.height ?? 1080;
    const built = buildFcpxml({ name: a.name, fps, width, height, clips: a.clips }, media);
    const out = path.resolve(a.out_path ?? path.join(stateDir(), 'timelines', `${a.name.replace(/[^\w.-]+/g, '_')}.fcpxml`));
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, built.xml, 'utf8');
    const res: Record<string, unknown> = { file: out, fps, width, height, seconds: Math.round(built.seconds * 100) / 100, clips: built.clips };
    if (a.import) {
      try {
        res.imported = await bridge.lua(`${LUA_NEED_PROJECT}
          local mp = p:GetMediaPool()
          local tl = mp:ImportTimelineFromFile(${luaStr(fwd(out))}, { timelineName = ${luaStr(a.name)}, importSourceClips = true })
          if not tl then error("ImportTimelineFromFile failed (check that the media paths exist)") end
          p:SetCurrentTimeline(tl)
          return { timeline = tl:GetName(), start = tl:GetStartFrame(), ["end"] = tl:GetEndFrame() }`, 120000);
      } catch (e) {
        res.imported = false;
        res.import_error = (e as Error).message;
        res.hint = 'Import it by hand: File > Import > Timeline… and pick the file above.';
      }
    }
    return res;
  }

  // cut by transcript -----------------------------------------------------------------------------

  server.registerTool('cut_by_transcript', {
    description: 'Cuts a talking recording by its transcript: removes retakes (keeps the LAST take of a repeated phrase), stutters, optional filler words (remove_words) and long silences (shortened to max_gap), pads cuts so words are not clipped, and guarantees pieces never overlap. Words come from `words`, a `transcript_json` file, or transcribe=true (runs scripts/transcribe.py with Python + faster-whisper; command in env RESOLVE_MCP_WHISPER, default "python"). Returns the kept segments and a readable keep/drop plan; with build=true (default) it also builds and imports a timeline like build_timeline. preview_only=true never builds.',
    inputSchema: {
      media: z.string().describe('Recording (video or audio) to cut.'),
      words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })).optional().describe('Word timings in seconds.'),
      transcript_json: z.string().optional().describe('Path to a JSON file: [{word,start,end}], {words:[...]} or faster-whisper style {segments:[{words:[{w,s,e}]}]}.'),
      transcribe: z.boolean().default(false).describe('Transcribe the media with faster-whisper (needs Python).'),
      model: z.string().default('small').describe('Whisper model name for transcribe.'),
      language: z.string().optional().describe('Language code for transcribe (default auto).'),
      name: z.string().default('Cut by transcript').describe('Timeline name.'),
      max_gap: z.number().min(0).default(0.28).describe('Silences longer than this are shortened to this many seconds.'),
      pre: z.number().min(0).default(0.05).describe('Padding before a piece that follows a removed part, seconds.'),
      post: z.number().min(0).default(0.08).describe('Padding after a piece that precedes a removed part (keeps final consonants), seconds.'),
      remove_words: z.array(z.string()).optional().describe('Words to cut out, e.g. ["um","uh","eee"].'),
      min_match: z.number().int().min(2).default(3).describe('Words that must repeat the start of the earlier attempt to count as a retake.'),
      stutter: z.boolean().default(true).describe('Drop immediate word repeats ("I I I want").'),
      build: z.boolean().default(true),
      preview_only: z.boolean().default(false),
      import: z.boolean().default(true),
      fps: z.number().positive().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      out_path: z.string().optional(),
    },
  }, wrap(async (a: { media: string; words?: Word[]; transcript_json?: string; transcribe: boolean; model: string; language?: string; name: string; max_gap: number; pre: number; post: number; remove_words?: string[]; min_match: number; stutter: boolean; build: boolean; preview_only: boolean; import: boolean; fps?: number; width?: number; height?: number; out_path?: string }) => {
    const media = path.resolve(a.media);
    let words = a.words;
    let transcriptFile: string | undefined;
    if (!words?.length && a.transcript_json) words = wordsFromJson(JSON.parse(await fs.readFile(path.resolve(a.transcript_json), 'utf8')));
    if (!words?.length && a.transcribe) {
      const t = await transcribeWords(media, a.model, a.language);
      words = t.words;
      const dir = path.join(stateDir(), 'transcripts');
      await fs.mkdir(dir, { recursive: true });
      transcriptFile = path.join(dir, `${path.basename(media).replace(/[^\w.-]+/g, '_')}.${a.model}.json`);
      await fs.writeFile(transcriptFile, JSON.stringify(t, null, 1), 'utf8');
    }
    if (!words?.length) throw new Error('No words: pass `words`, `transcript_json`, or transcribe=true.');
    const info = await probe(media);
    const cut = cutByTranscript(words, { maxGap: a.max_gap, pre: a.pre, post: a.post, removeWords: a.remove_words, minMatch: a.min_match, stutter: a.stutter, duration: info.duration || undefined });
    if (!cut.segments.length) throw new Error('Nothing left after cutting; check the words.');
    const res: Record<string, unknown> = { segments: cut.segments.map((s) => ({ in: s.in, out: s.out })), kept_seconds: cut.keptSeconds, spoken_seconds: cut.sourceSeconds, plan: cut.plan };
    if (transcriptFile) res.transcript_file = transcriptFile;
    if (a.build && !a.preview_only) {
      const clips = cut.segments.map((s, n) => ({ path: media, in: s.in, out: s.out, name: `${a.name} ${n + 1}` }));
      res.timeline = await buildAndImport({ name: a.name, clips, fps: a.fps, width: a.width, height: a.height, out_path: a.out_path, import: a.import });
    }
    return res;
  }));

  // color -----------------------------------------------------------------------------------------

  server.registerTool('color_match', {
    description: 'Matches the look of a target shot to a reference (image or video): lightness distribution, per-tone tint and color spread in Oklab, with a soft saturation ceiling. Writes a 3D .cube LUT and a before | after | reference preview PNG, and reports how far the target was from the reference before and after (lower is closer). By default the LUT maps display (Rec.709) footage. With target_log="apple_log" the target is converted from Apple Log to Rec.709 before matching and the LUT takes Apple Log footage in (no separate conversion needed on the node). With install=true the LUT is copied into Resolve\'s LUT folder so apply_lut can use it.',
    inputSchema: {
      reference: z.string().describe('Reference image or video (the look to copy).'),
      target: z.string().describe('Your shot: video or a still exported from Resolve.'),
      name: z.string().default('match').describe('LUT file name without extension.'),
      strength: z.number().min(0).max(1).default(1),
      protect_skin: z.number().min(0).max(1).default(0.7).describe('How much skin tones keep their own color and brightness (0 = match them fully).'),
      target_log: z.enum(['apple_log', 'none']).default('none').describe('Encoding of the target footage. apple_log: the LUT maps Apple Log input to the matched look.'),
      size: z.number().int().min(17).max(65).default(33),
      frames: z.number().int().min(1).max(120).default(24).describe('Frames sampled from each video.'),
      out_dir: z.string().optional(),
      install: z.boolean().default(true),
    },
  }, wrap(async (a: { reference: string; target: string; name: string; strength: number; protect_skin: number; target_log: 'apple_log' | 'none'; size: number; frames: number; out_dir?: string; install: boolean }) => {
    const [rf, tf] = await Promise.all([grabFrames(path.resolve(a.reference), a.frames), grabFrames(path.resolve(a.target), a.frames)]);
    const ref = samplesFrom(rf), tgt = samplesFrom(tf, undefined, a.target_log);
    const t = buildTransform(tgt, ref, a.strength, a.protect_skin);
    const before = stats(tgt), after = stats(tgt, t), refStats = stats(ref);
    const safe = a.name.replace(/[^\w.-]+/g, '_');
    const dir = path.resolve(a.out_dir ?? path.join(stateDir(), 'luts'));
    await fs.mkdir(dir, { recursive: true });
    const cube = path.join(dir, `${safe}.cube`);
    await fs.writeFile(cube, cubeText(t, a.size, `match ${path.basename(a.reference)}`, a.target_log), 'utf8');

    const preview = path.join(dir, `${safe}_preview.png`);
    let previewError: string | undefined;
    try {
      const ti = await probe(path.resolve(a.target)), ri = await probe(path.resolve(a.reference));
      const ss = (m: MediaInfo) => (m.isImage ? [] : ['-ss', (m.duration / 2).toFixed(2)]);
      await runTool('ffmpeg', ['-v', 'error', '-y', ...ss(ti), '-i', path.resolve(a.target), ...ss(ri), '-i', path.resolve(a.reference),
        '-filter_complex', `[0:v]scale=-2:360,format=rgb24,split[a][b];[b]lut3d=file=${safe}.cube[c];[1:v]scale=-2:360,format=rgb24[r];[a][c][r]hstack=inputs=3`,
        '-frames:v', '1', `${safe}_preview.png`], { cwd: dir });
    } catch (e) { previewError = (e as Error).message; }

    let installed: string | undefined;
    if (a.install) {
      try {
        const d = path.join(lutRoot(), LUT_SUBDIR);
        await fs.mkdir(d, { recursive: true });
        installed = path.join(d, `${safe}.cube`);
        await fs.copyFile(cube, installed);
        await bridge.lua('local p = project(); if p then p:RefreshLUTList() end; return true', 15000).catch(() => undefined);
      } catch (e) { installed = `failed: ${(e as Error).message}`; }
    }
    return {
      lut: cube, preview: previewError ? undefined : preview, preview_error: previewError, installed_to: installed,
      distance_before: lookDistance(before, refStats), distance_after: lookDistance(after, refStats),
      reference: refStats, target_before: before, target_after: after,
    };
  }));

  server.registerTool('apply_lut', {
    description: 'Puts a .cube LUT on a grading node of timeline clips (current timeline). A LUT outside Resolve\'s LUT folder is copied in first (SetLUT only loads from there).',
    inputSchema: {
      lut: z.string().describe('Path to a .cube file, or a name already in the ResolveFreeMCP LUT folder.'),
      track: z.number().int().min(1).default(1),
      items: z.union([z.literal('all'), z.array(z.number().int().min(1))]).default('all').describe('1-based clip indices on the track, or "all".'),
      node: z.number().int().min(1).default(1),
    },
  }, wrap(async (a: { lut: string; track: number; items: 'all' | number[]; node: number }) => {
    const base = path.basename(a.lut).replace(/\.cube$/i, '') + '.cube';
    const dest = path.join(lutRoot(), LUT_SUBDIR, base);
    if (a.lut.includes('/') || a.lut.includes('\\')) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      if (path.resolve(a.lut) !== path.resolve(dest)) await fs.copyFile(path.resolve(a.lut), dest);
    }
    await fs.access(dest).catch(() => { throw new Error(`LUT not found: ${dest}`); });
    const pick = a.items === 'all' ? 'true' : `({ ${a.items.map((i) => `[${i}] = true`).join(', ')} })[i]`;
    return bridge.lua(`${LUA_NEED_PROJECT}
      p:RefreshLUTList()
      local tl = p:GetCurrentTimeline(); if not tl then error("no current timeline") end
      local out = {}
      for i, it in ipairs(tl:GetItemListInTrack("video", ${a.track}) or {}) do
        if ${pick} then
          local okset = false
          local g = it.GetNodeGraph and it:GetNodeGraph()
          for _, path in ipairs({ ${luaStr(`${LUT_SUBDIR}/${base}`)}, ${luaStr(fwd(dest))} }) do
            if not okset and g then okset = g:SetLUT(${a.node}, path) and true or false end
            if not okset and it.SetLUT then okset = it:SetLUT(${a.node}, path) and true or false end
          end
          out[#out + 1] = { index = i, name = it:GetName(), applied = okset }
        end
      end
      return out`, 60000);
  }));

  // render ----------------------------------------------------------------------------------------

  // The OTIO channel answers through a timeline export, which Resolve refuses while rendering, so
  // during a render the bridge cannot answer at all. After StartRendering we therefore stop
  // waiting and report "rendering"; the held answer is picked up as a late answer by the next call.
  let renderJob: string | undefined;
  const rendering = (extra: object = {}) => ({
    rendering: true, job_id: renderJob, ...extra,
    note: 'Resolve is rendering and cannot answer scripting calls until the render ends (progress is not readable meanwhile on the otio channel). Call render_status again later.',
  });

  server.registerTool('render_start', {
    description: 'Queues the current timeline for render and starts it without waiting. Resolve cannot answer scripting calls while it renders, so progress is only available after the render ends: poll render_status later. Optionally loads a render preset first (e.g. "YouTube - 1080p", "H.264 Master").',
    inputSchema: {
      target_dir: z.string(),
      name: z.string().min(1),
      preset: z.string().optional(),
      format: z.string().optional().describe('e.g. "mp4" (with codec).'),
      codec: z.string().optional().describe('e.g. "H264".'),
    },
  }, wrap(async (a: { target_dir: string; name: string; preset?: string; format?: string; codec?: string }) => {
    await fs.mkdir(path.resolve(a.target_dir), { recursive: true });
    if (renderJob && await bridge.unanswered()) return rendering();
    // Two calls: the job id is answered before the render starts, while the bridge can still answer.
    const queued = await bridge.lua<{ job_id: string; format: unknown }>(`${LUA_NEED_PROJECT}
      ${a.preset ? `if not p:LoadRenderPreset(${luaStr(a.preset)}) then error("render preset not found: " .. ${luaStr(a.preset)}) end` : ''}
      ${a.format && a.codec ? `if not p:SetCurrentRenderFormatAndCodec(${luaStr(a.format)}, ${luaStr(a.codec)}) then error("format/codec rejected") end` : ''}
      p:SetRenderSettings({ TargetDir = ${luaStr(fwd(a.target_dir))}, CustomName = ${luaStr(a.name)} })
      local id = p:AddRenderJob()
      if not id or id == "" then error("AddRenderJob failed") end
      return { job_id = id, format = p:GetCurrentRenderFormatAndCodec() }`, 60000);
    renderJob = queued.job_id;
    try {
      const s = await bridge.lua<{ started: boolean }>(`${LUA_NEED_PROJECT}
        return { started = p:StartRendering(${luaStr(queued.job_id)}) and true or false }`, 15000);
      if (!s.started) { renderJob = undefined; throw new Error('StartRendering refused the job (see Resolve for a dialog)'); }
      return { job_id: queued.job_id, started: true, format: queued.format };
    } catch (e) {
      // No answer after StartRendering means the render began and the answer is held.
      if (e instanceof BridgeError && e.code === 'timeout') return rendering({ started: true, format: queued.format });
      throw e;
    }
  }));

  server.registerTool('render_status', {
    description: 'Progress of a render job (or of all jobs when no id is given). While Resolve is rendering it cannot answer, so this returns {rendering: true} without progress; call again later and the real status comes once the render has ended.',
    inputSchema: { job_id: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, wrap(async ({ job_id }: { job_id?: string }) => {
    if (renderJob && await bridge.unanswered()) return rendering();
    try {
      const r = await bridge.lua<{ rendering?: boolean }>(`${LUA_NEED_PROJECT}
        local function one(id) local s = p:GetRenderJobStatus(id) or {}; s.job_id = id; return s end
        if ${job_id ? 'true' : 'false'} then return { rendering = p:IsRenderingInProgress(), job = one(${luaStr(job_id ?? '')}) } end
        local jobs = {}
        for _, j in ipairs(p:GetRenderJobList() or {}) do jobs[#jobs + 1] = one(j.JobId) end
        return { rendering = p:IsRenderingInProgress(), jobs = jobs }`, 15000);
      if (!r.rendering) renderJob = undefined;
      return r;
    } catch (e) {
      if (renderJob && e instanceof BridgeError && (e.code === 'timeout' || e.code === 'busy')) return rendering();
      throw e;
    }
  }));

  return server;
}
