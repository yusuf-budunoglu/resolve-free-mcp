import os from 'node:os';
import path from 'node:path';

/** Folder the server and the bridge exchange files through. Forward slashes: Lua gets it verbatim. */
export function stateDir(): string {
  const dir = process.env.RESOLVE_MCP_STATE_DIR || path.join(os.homedir(), '.resolve-free-mcp');
  return dir.replace(/\\/g, '/');
}

/** Resolve's per-user Scripts/Utility folder (menu: Workspace > Scripts). */
export function scriptsDir(): string {
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
        'Blackmagic Design', 'DaVinci Resolve', 'Support', 'Fusion', 'Scripts', 'Utility');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'Blackmagic Design', 'DaVinci Resolve', 'Fusion', 'Scripts', 'Utility');
    default:
      return path.join(home, '.local', 'share', 'DaVinciResolve', 'Fusion', 'Scripts', 'Utility');
  }
}

/** Resolve's system LUT folder; Graph:SetLUT only loads LUTs that live under it. */
export function lutRoot(): string {
  if (process.env.RESOLVE_MCP_LUT_DIR) return process.env.RESOLVE_MCP_LUT_DIR;
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Blackmagic Design', 'DaVinci Resolve', 'Support', 'LUT');
    case 'darwin':
      return '/Library/Application Support/Blackmagic Design/DaVinci Resolve/LUT';
    default:
      return '/opt/resolve/LUT';
  }
}

/** Blackmagic's shipped scripting reference folder. */
export function apiDocsDir(): string {
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Blackmagic Design', 'DaVinci Resolve', 'Support', 'Developer', 'Scripting');
    case 'darwin':
      return '/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting';
    default:
      return '/opt/resolve/Developer/Scripting';
  }
}

export const BRIDGE_FILE = 'resolve_free_mcp.lua';
