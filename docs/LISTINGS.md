# Listings (prepared, not submitted)

## punkpeye/awesome-mcp-servers

One line for the README of that repo. Put it in the category for video / media editing (if there is none, "Multimedia Process" or "Other Tools and Integrations"), in alphabetical order. Check the legend there for the language and OS icons.

```md
- [yusuf-budunoglu/resolve-free-mcp](https://github.com/yusuf-budunoglu/resolve-free-mcp) 📇 🏠 🪟 - Drive the free edition of DaVinci Resolve 21.1+ (no Studio needed): read projects, build timelines from a clip list, match color to a reference as a .cube LUT, render.
```

Icons: 📇 TypeScript, 🏠 local service, 🪟 Windows (the only tested OS). Confirm the icon set against the current legend before opening the PR.

## Official MCP registry

`server.json` and `mcpName` in `package.json` are ready. After the package is on npm:

```sh
mcp-publisher login github
mcp-publisher publish
```

The npm version in `server.json` must match the published version.

## Smithery

Smithery hosts remote or container servers. This server needs the local Resolve app and local files, so a hosted listing makes no sense. If they accept local (stdio) servers, add a `smithery.yaml` with `startCommand: { type: stdio, commandFunction: ... }` that runs `npx -y resolve-free-mcp serve`. Not tested. Low priority.
