import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_FILE, scriptsDir, stateDir } from './paths.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const bridgeSource = path.join(here, '..', 'bridge', BRIDGE_FILE);

export interface InstallResult {
  installed: string;
  state_dir: string;
  changed: boolean;
}

/** Copies the bridge into Resolve's Scripts/Utility folder with the state folder stamped in. */
export async function installBridge(): Promise<InstallResult> {
  const dir = stateDir();
  await fs.mkdir(dir, { recursive: true });
  const src = await fs.readFile(bridgeSource, 'utf8');
  const stamped = src.replace('@@STATE_DIR@@', dir);
  const target = path.join(scriptsDir(), BRIDGE_FILE);
  await fs.mkdir(path.dirname(target), { recursive: true });
  let old: string | undefined;
  try { old = await fs.readFile(target, 'utf8'); } catch { /* new install */ }
  if (old !== stamped) await fs.writeFile(target, stamped, 'utf8');
  return { installed: target, state_dir: dir, changed: old !== stamped };
}

export async function bridgeInstalled(): Promise<boolean> {
  try { await fs.access(path.join(scriptsDir(), BRIDGE_FILE)); return true; } catch { return false; }
}
