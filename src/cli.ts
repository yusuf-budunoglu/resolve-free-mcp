#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.ts';
import { installBridge } from './install.ts';
import { createServer } from './server.ts';

const cmd = process.argv[2] ?? 'serve';

if (cmd === 'install') {
  const r = await installBridge();
  console.log(`Bridge ${r.changed ? 'installed' : 'already up to date'}: ${r.installed}`);
  console.log(`State folder: ${r.state_dir}`);
  console.log('Restart DaVinci Resolve once, open a project, then click Workspace > Scripts > resolve_free_mcp.');
} else if (cmd === 'status') {
  const b = new Bridge();
  const h = await b.hello();
  if (!h) { console.log('Bridge has never started.'); process.exit(1); }
  try {
    const a = await b.call('ping', '', 8000);
    console.log(JSON.stringify({ gen: h.gen, channel: h.channel, ...(a.result as object) }, null, 2));
  } catch (e) {
    console.log(`Bridge gen ${h.gen} not answering: ${(e as Error).message}`);
    process.exit(1);
  }
} else if (cmd === 'lua') {
  const b = new Bridge();
  console.log(JSON.stringify(await b.call('run', process.argv[3] ?? 'return 1', 60000), null, 2));
} else if (cmd === 'serve') {
  // Keep the installed bridge in step with this checkout; harmless when unchanged.
  await installBridge().catch(() => undefined);
  const server = createServer();
  await server.connect(new StdioServerTransport());
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log('usage: resolve-free-mcp [serve | install | status | lua "<code>"]');
} else {
  console.error('usage: resolve-free-mcp [serve | install | status | lua "<code>"]');
  process.exit(2);
}
