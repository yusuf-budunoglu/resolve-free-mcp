import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { otioRequest, payloadFromOtio } from './otio.ts';
import { stateDir } from './paths.ts';

export interface Hello {
  gen: number;
  channel: 'file' | 'otio';
  state: string;
  version: string;
  product: string;
  resolve_version: string;
  started: number;
  file: string;
}

export interface Answer {
  ok: boolean;
  result?: unknown;
  error?: string;
  prints?: string[];
  ms?: number;
  truncated?: boolean;
  result_bytes?: number;
}

export class BridgeError extends Error {
  code: string;
  hint: string;
  constructor(code: string, message: string, hint = '') {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

export const START_HINT =
  'Open a project in DaVinci Resolve, then click Workspace > Scripts > resolve_free_mcp. ' +
  'If the script is not in that menu, run the install_bridge tool and restart Resolve once.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function requestChunk(id: string, op: string, code: string): string {
  const codehex = Buffer.from(code, 'utf8').toString('hex');
  return `return { v = 1, id = "${id}", op = "${op}", ts = ${Math.floor(Date.now() / 1000)}, codehex = "${codehex}" }`;
}

async function readText(p: string): Promise<string | undefined> {
  try { return await fs.readFile(p, 'utf8'); } catch { return undefined; }
}

async function rm(p: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    try { await fs.unlink(p); return; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      await sleep(20);
    }
  }
}

function parsePayload(text: string, channel: 'file' | 'otio'): unknown {
  const json = channel === 'otio' ? payloadFromOtio(text) : text;
  if (json === undefined) throw new Error('no payload');
  return JSON.parse(json);
}

export class Bridge {
  readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir = stateDir()) {
    this.dir = dir;
  }

  /** The newest bridge generation that announced itself, if any. */
  async hello(): Promise<Hello | undefined> {
    let names: string[];
    try { names = await fs.readdir(this.dir); } catch { return undefined; }
    let best: { g: number; name: string } | undefined;
    for (const n of names) {
      const m = /^gen-(\d+)\.(json|otio)$/.exec(n);
      if (m && (!best || Number(m[1]) > best.g)) best = { g: Number(m[1]), name: n };
    }
    if (!best) return undefined;
    const channel = best.name.endsWith('.otio') ? 'otio' : 'file';
    const text = await readText(path.join(this.dir, best.name));
    if (!text) return undefined;
    try {
      const h = parsePayload(text, channel) as Omit<Hello, 'file' | 'channel'>;
      return { ...h, gen: best.g, channel, file: best.name };
    } catch {
      return undefined;
    }
  }

  /** Removes files of older generations (their loops then exit on their next check). */
  async pruneOlder(gen: number): Promise<void> {
    let names: string[];
    try { names = await fs.readdir(this.dir); } catch { return; }
    for (const n of names) {
      const m = /^(gen|req|resp|seq)-(\d+)[-.]/.exec(n);
      if (m && Number(m[2]) < gen) await rm(path.join(this.dir, n));
    }
  }

  private seqFile(gen: number) { return path.join(this.dir, `seq-${gen}.json`); }

  private async readSeq(gen: number): Promise<{ next: number; pending?: number; at?: number }> {
    const t = await readText(this.seqFile(gen));
    if (t) { try { return JSON.parse(t); } catch { /* rewrite below */ } }
    return { next: 1 };
  }

  private async writeSeq(gen: number, s: { next: number; pending?: number; at?: number }) {
    await fs.writeFile(this.seqFile(gen), JSON.stringify(s));
  }

  /** One request at a time: the bridge handles them in sequence anyway. */
  call(op: 'run' | 'ping' | 'stop', code = '', timeoutMs = 30000): Promise<Answer> {
    const next = this.queue.then(() => this.callNow(op, code, timeoutMs));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private respPath(h: Hello, n: number) {
    return path.join(this.dir, `resp-${h.gen}-${n}.${h.channel === 'otio' ? 'otio' : 'json'}`);
  }

  private reqPath(h: Hello, n: number) {
    return path.join(this.dir, `req-${h.gen}-${n}.${h.channel === 'otio' ? 'otio' : 'lua'}`);
  }

  private async tryRead(h: Hello, n: number): Promise<Answer | undefined> {
    const text = await readText(this.respPath(h, n));
    if (text === undefined) return undefined;
    try { return parsePayload(text, h.channel) as Answer; } catch { return undefined; }
  }

  /** Sends a ping into slot n; true if the bridge answers it within a few seconds. */
  private async probeSlot(h: Hello, n: number): Promise<boolean> {
    const req = this.reqPath(h, n);
    const chunk = requestChunk(randomUUID().replace(/-/g, ''), 'ping', '');
    await fs.writeFile(`${req}.tmp`, h.channel === 'otio' ? otioRequest(chunk) : chunk, 'utf8');
    await fs.rename(`${req}.tmp`, req);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await sleep(40);
      if (await this.tryRead(h, n)) {
        await rm(this.respPath(h, n));
        await rm(req);
        return true;
      }
    }
    await rm(req);
    return false;
  }

  /** True while a request has been sent and its answer has not arrived (e.g. held during a render). */
  async unanswered(): Promise<boolean> {
    const h = await this.hello();
    if (!h) return false;
    const seq = await this.readSeq(h.gen);
    return seq.pending !== undefined && (await this.tryRead(h, seq.pending)) === undefined;
  }

  private async callNow(op: 'run' | 'ping' | 'stop', code: string, timeoutMs: number): Promise<Answer> {
    const h = await this.hello();
    if (!h) throw new BridgeError('not_running', 'the bridge has never started', START_HINT);
    let seq = await this.readSeq(h.gen);
    if (seq.pending !== undefined) {
      // An earlier request timed out. Its answer may have landed since.
      const late = await this.tryRead(h, seq.pending);
      if (late) {
        await rm(this.reqPath(h, seq.pending));
        await rm(this.respPath(h, seq.pending));
        seq = { next: seq.pending + 1 };
        await this.writeSeq(h.gen, seq);
      } else if (await this.probeSlot(h, seq.pending + 1)) {
        // The bridge already moved past that slot: its answer was lost. Carry on after the probe.
        await rm(this.reqPath(h, seq.pending));
        seq = { next: seq.pending + 2 };
        await this.writeSeq(h.gen, seq);
      } else {
        throw new BridgeError('busy',
          `the bridge has not answered request ${seq.pending} yet (sent ${Math.round((Date.now() - (seq.at ?? 0)) / 1000)} s ago)`,
          'Resolve may be rendering or showing a dialog: dismiss it. If Resolve was restarted, click Workspace > Scripts > resolve_free_mcp again.');
      }
    }
    const n = seq.next;
    const id = randomUUID().replace(/-/g, '');
    const chunk = requestChunk(id, op, code);
    const body = h.channel === 'otio' ? otioRequest(chunk) : chunk;
    const req = this.reqPath(h, n);
    await fs.writeFile(`${req}.tmp`, body, 'utf8');
    await fs.rename(`${req}.tmp`, req);
    await this.writeSeq(h.gen, { next: n, pending: n, at: Date.now() });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(40);
      const a = await this.tryRead(h, n);
      if (a) {
        await rm(req);
        await rm(this.respPath(h, n));
        await this.writeSeq(h.gen, { next: n + 1 });
        if (op === 'stop') await rm(path.join(this.dir, h.file));
        return a;
      }
    }
    throw new BridgeError('timeout', `no answer from the bridge within ${Math.round(timeoutMs / 1000)} s`,
      `Is Resolve open with the bridge started? ${START_HINT} A modal dialog in Resolve also blocks the bridge.`);
  }

  /** Runs Lua and returns its result, throwing on a Lua error. */
  async lua<T = unknown>(code: string, timeoutMs = 30000): Promise<T> {
    const a = await this.call('run', code, timeoutMs);
    if (!a.ok) throw new BridgeError('lua_error', a.error ?? 'Lua error');
    return a.result as T;
  }
}

/** Lua string literal. */
export function luaStr(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}
