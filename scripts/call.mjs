// Calls one tool of the server from the command line, for trying things out:
//   node scripts/call.mjs                       -> list tools
//   node scripts/call.mjs resolve_status
//   node scripts/call.mjs run_lua '{"code":"return project():GetName()"}'
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const c = new Client({ name: 'call', version: '1' });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'serve'] }));
const [tool, args] = [process.argv[2], JSON.parse(process.argv[3] ?? '{}')];
if (!tool) console.log((await c.listTools()).tools.map((t) => t.name).join('\n'));
else console.log((await c.callTool({ name: tool, arguments: args }, undefined, { timeout: 600000 })).content[0].text);
await c.close();
