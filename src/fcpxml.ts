// FCPXML 1.9 writer for DaVinci Resolve's File > Import > Timeline (and MediaPool:ImportTimelineFromFile).
// Works without any scripting access, so it is the free-edition path for building a cut.
// All times are whole timeline frames written as rationals of the sequence frame duration.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MediaInfo } from './media.ts';

export interface ClipSpec {
  /** Media file path. */
  path: string;
  /** Source in-point, seconds from the start of the file. Default 0. */
  in?: number;
  /** Source out-point, seconds. Default: end of file. */
  out?: number;
  /** 0 (default) = main track, in order. 1, 2… = video tracks above. -1, -2… = audio-only lanes below. */
  lane?: number;
  /** Timeline position in seconds. Required for lane != 0; on lane 0 it inserts a gap if later than the current end. */
  at?: number;
  /** Clip name shown in Resolve. */
  name?: string;
}

export interface TimelineSpec {
  name: string;
  fps: number;
  width: number;
  height: number;
  clips: ClipSpec[];
}

export interface BuiltTimeline {
  xml: string;
  frames: number;
  seconds: number;
  clips: number;
}

/** Frame duration as [num, den] seconds for common rates (NTSC rates use 1001). */
export function frameDuration(fps: number): [number, number] {
  const ntsc: Record<string, [number, number]> = {
    '23.976': [1001, 24000], '23.98': [1001, 24000], '29.97': [1001, 30000],
    '47.952': [1001, 48000], '59.94': [1001, 60000], '119.88': [1001, 120000],
  };
  const key = (Math.round(fps * 1000) / 1000).toString();
  if (ntsc[key]) return ntsc[key];
  const r = Math.round(fps);
  if (Math.abs(r - fps) > 0.001) throw new Error(`unsupported frame rate ${fps}`);
  return [1, r];
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : Math.abs(a));

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Parses HH:MM:SS:FF (or ;FF) into seconds at `fps`. */
export function timecodeSeconds(tc: string | undefined, fps: number | undefined): number {
  if (!tc || !fps) return 0;
  const m = /^(\d+):(\d+):(\d+)[:;.](\d+)$/.exec(tc.trim());
  if (!m) return 0;
  const [h, mi, s, f] = m.slice(1).map(Number) as [number, number, number, number];
  return h * 3600 + mi * 60 + s + f / Math.round(fps);
}

export function buildFcpxml(spec: TimelineSpec, media: Map<string, MediaInfo>): BuiltTimeline {
  const [fdN, fdD] = frameDuration(spec.fps);
  const fps = fdD / fdN;
  const T = (frames: number): string => {
    if (frames === 0) return '0s';
    const num = frames * fdN;
    const g = gcd(num, fdD);
    return fdD / g === 1 ? `${num / g}s` : `${num / g}/${fdD / g}s`;
  };
  const toF = (sec: number) => Math.round(sec * fps);

  // resources
  const formats: string[] = [`<format id="r1" name="Sequence" frameDuration="${T(1)}" width="${spec.width}" height="${spec.height}"/>`];
  const formatIds = new Map<string, string>();
  const assets: string[] = [];
  const assetIds = new Map<string, { id: string; startF: number; durF: number; info: MediaInfo }>();

  const assetFor = (p: string) => {
    const key = path.resolve(p);
    const hit = assetIds.get(key);
    if (hit) return hit;
    const info = media.get(key);
    if (!info) throw new Error(`no media info for ${p}`);
    let fmt = '';
    if (info.hasVideo && info.width && info.height) {
      const fr = info.fpsRational ? `${info.fpsRational[1]}/${info.fpsRational[0]}s` : T(1);
      const k = `${fr}|${info.width}|${info.height}`;
      let id = formatIds.get(k);
      if (!id) {
        id = `r${formats.length + 1}`;
        formatIds.set(k, id);
        formats.push(`<format id="${id}" frameDuration="${fr}" width="${info.width}" height="${info.height}"/>`);
      }
      fmt = ` format="${id}"`;
    }
    const id = `a${assetIds.size + 1}`;
    const startF = toF(timecodeSeconds(info.timecode, info.fps));
    const durF = Math.max(1, toF(info.duration));
    const audio = info.hasAudio
      ? ` hasAudio="1" audioSources="1" audioChannels="${info.audioChannels ?? 2}" audioRate="${info.audioRate ?? 48000}"`
      : ' hasAudio="0"';
    assets.push(
      `<asset id="${id}" name="${esc(path.basename(p))}" start="${T(startF)}" duration="${T(durF)}" hasVideo="${info.hasVideo ? 1 : 0}"${fmt}${audio}>` +
        `<media-rep kind="original-media" src="${esc(pathToFileURL(key).href)}"/></asset>`,
    );
    const rec = { id, startF, durF, info };
    assetIds.set(key, rec);
    return rec;
  };

  interface Placed { offset: number; dur: number; start: number; xml: (children: string) => string; children: string[] }
  const spine: Placed[] = [];
  let end = 0;

  const clipEl = (c: ClipSpec, lane: number | undefined, offsetF: number) => {
    const a = assetFor(c.path);
    const inF = toF(c.in ?? 0);
    const outF = c.out !== undefined ? toF(c.out) : a.durF;
    if (inF < 0 || outF <= inF) throw new Error(`bad in/out for ${c.path}: in=${c.in} out=${c.out}`);
    if (outF > a.durF + 1) throw new Error(`${c.path}: out ${c.out}s is past the end (${a.info.duration.toFixed(2)}s)`);
    const dur = outF - inF;
    const start = a.startF + inF;
    const name = esc(c.name ?? path.parse(c.path).name);
    const laneAttr = lane !== undefined ? ` lane="${lane}"` : '';
    const tag = 'asset-clip';
    const open = `<${tag} ref="${a.id}"${laneAttr} name="${name}" offset="${T(offsetF)}" duration="${T(dur)}" start="${T(start)}"${a.info.hasAudio ? ' audioRole="dialogue"' : ''} tcFormat="NDF"`;
    return { dur, start, xml: (children: string) => (children ? `${open}>${children}</${tag}>` : `${open}/>`) };
  };

  const gap = (offsetF: number, durF: number): Placed => {
    const start = 3600 * Math.round(fps);
    const open = `<gap name="Gap" offset="${T(offsetF)}" duration="${T(durF)}" start="${T(start)}"`;
    return { offset: offsetF, dur: durF, start, children: [], xml: (ch) => (ch ? `${open}>${ch}</gap>` : `${open}/>`) };
  };

  // main track
  for (const c of spec.clips.filter((c) => !c.lane)) {
    if (c.at !== undefined) {
      const atF = toF(c.at);
      if (atF > end) { spine.push(gap(end, atF - end)); end = atF; }
    }
    const e = clipEl(c, undefined, end);
    spine.push({ offset: end, dur: e.dur, start: e.start, xml: e.xml, children: [] });
    end += e.dur;
  }

  // connected clips
  for (const c of spec.clips.filter((c) => c.lane)) {
    if (c.at === undefined) throw new Error(`clip ${c.path} is on lane ${c.lane} and needs "at" (seconds)`);
    const atF = toF(c.at);
    const probe = clipEl(c, c.lane, 0);
    if (atF + probe.dur > end) { spine.push(gap(end, atF + probe.dur - end)); end = atF + probe.dur; }
    const parent = spine.find((p) => atF >= p.offset && atF < p.offset + p.dur);
    if (!parent) throw new Error(`no main-track element at ${c.at}s`);
    const local = parent.start + (atF - parent.offset);
    parent.children.push(clipEl(c, c.lane, local).xml(''));
  }

  if (end === 0) throw new Error('the timeline has no clips');
  const spineXml = spine.map((p) => p.xml(p.children.join(''))).join('\n          ');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    ${formats.join('\n    ')}
    ${assets.join('\n    ')}
  </resources>
  <library>
    <event name="${esc(spec.name)}">
      <project name="${esc(spec.name)}">
        <sequence format="r1" duration="${T(end)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
          ${spineXml}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
  return { xml, frames: end, seconds: end / fps, clips: spec.clips.length };
}
