import { spawn } from 'node:child_process';

export interface MediaInfo {
  path: string;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width?: number;
  height?: number;
  fps?: number;
  fpsRational?: [number, number];
  audioChannels?: number;
  audioRate?: number;
  timecode?: string;
  isImage: boolean;
}

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.env[cmd === 'ffmpeg' ? 'FFMPEG' : 'FFPROBE'] || cmd, args, { cwd: opts.cwd, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => err.push(d));
    p.on('error', (e) => reject(new Error(`${cmd} could not start (${e.message}). Install ffmpeg and put it on PATH.`)));
    p.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} exited with ${code}: ${Buffer.concat(err).toString().trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
}

export { run as runTool };

const IMAGE_CODECS = new Set(['png', 'mjpeg', 'jpeg', 'tiff', 'bmp', 'webp', 'gif']);

export async function probe(file: string): Promise<MediaInfo> {
  const out = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  const j = JSON.parse(out.toString()) as {
    streams: Array<Record<string, any>>;
    format: Record<string, any>;
  };
  const v = j.streams.find((s) => s.codec_type === 'video' && !(s.disposition?.attached_pic));
  const a = j.streams.find((s) => s.codec_type === 'audio');
  const info: MediaInfo = {
    path: file,
    duration: Number(j.format.duration ?? v?.duration ?? a?.duration ?? 0),
    hasVideo: !!v,
    hasAudio: !!a,
    isImage: !!v && IMAGE_CODECS.has(String(v.codec_name)) && !(Number(j.format.duration) > 0.5),
  };
  if (v) {
    info.width = Number(v.width);
    info.height = Number(v.height);
    const [n, d] = String(v.r_frame_rate ?? v.avg_frame_rate ?? '0/1').split('/').map(Number);
    if (n && d) { info.fpsRational = [n, d]; info.fps = n / d; }
  }
  if (a) {
    info.audioChannels = Number(a.channels);
    info.audioRate = Number(a.sample_rate);
  }
  info.timecode = j.format.tags?.timecode ?? v?.tags?.timecode ?? j.streams.find((s) => s.tags?.timecode)?.tags?.timecode;
  return info;
}

export interface Frames {
  width: number;
  height: number;
  frames: Uint8Array[];
}

/** Up to `count` RGB24 frames spread across the clip, scaled to `width` pixels wide. */
export async function grabFrames(file: string, count = 24, width = 192): Promise<Frames> {
  const info = await probe(file);
  if (!info.hasVideo || !info.width || !info.height) throw new Error(`${file} has no picture`);
  const height = Math.max(2, Math.round((width * info.height) / info.width / 2) * 2);
  const vf = [`scale=${width}:${height}:flags=area`];
  if (!info.isImage && info.duration > 0) vf.unshift(`fps=${Math.max(0.01, count / info.duration).toFixed(5)}`);
  const buf = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', vf.join(','), '-frames:v', String(count),
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const size = width * height * 3;
  const frames: Uint8Array[] = [];
  for (let o = 0; o + size <= buf.length; o += size) frames.push(new Uint8Array(buf.buffer, buf.byteOffset + o, size));
  if (!frames.length) throw new Error(`no frames decoded from ${file}`);
  return { width, height, frames };
}
