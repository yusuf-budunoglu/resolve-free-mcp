import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Word } from './transcriptcut.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/transcribe.py', import.meta.url));

export interface Transcript { language?: string; words: Word[] }

/** Runs scripts/transcribe.py with `RESOLVE_MCP_WHISPER` (default "python") as the interpreter command. Python is optional. */
export function transcribeWords(media: string, model: string, language?: string): Promise<Transcript> {
  const cmd = (process.env.RESOLVE_MCP_WHISPER || 'python').trim().split(/\s+/);
  const args = [...cmd.slice(1), SCRIPT, media, '--model', model, ...(language ? ['--language', language] : [])];
  return new Promise((resolve, reject) => {
    const p = spawn(cmd[0], args, { windowsHide: true });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => err.push(d));
    p.on('error', (e) => reject(new Error(`Could not start "${cmd[0]}" (${e.message}). Transcribing needs Python with faster-whisper (pip install faster-whisper); set RESOLVE_MCP_WHISPER to your python command, or pass \`words\` / \`transcript_json\` instead.`)));
    p.on('close', (code) => {
      const stderr = Buffer.concat(err).toString().trim();
      if (code === 3 || /No module named 'faster_whisper'/.test(stderr)) return reject(new Error('faster-whisper is not installed for that Python. Run: pip install faster-whisper (or set RESOLVE_MCP_WHISPER), or pass `words` / `transcript_json` instead.'));
      if (code !== 0) return reject(new Error(`transcribe failed (exit ${code}): ${stderr.split('\n').slice(-4).join(' | ')}`));
      try { resolve(JSON.parse(Buffer.concat(out).toString()) as Transcript); }
      catch { reject(new Error('transcribe printed something that is not JSON: ' + Buffer.concat(out).toString().slice(0, 200))); }
    });
  });
}
