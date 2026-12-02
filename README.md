# resolve-free-mcp

Let Claude (or any MCP client) drive the **free** edition of DaVinci Resolve, Windows included. It also builds timelines from a clip list (FCPXML) and matches the look of your shot to a reference frame as a `.cube` LUT.

<!-- ![demo](docs/demo.gif) -->

Tested end to end on **DaVinci Resolve 21.2.0.6 free, Windows 11**: status, project reading, FCPXML import, color match, LUT on a clip node, render.

macOS and Linux paths exist in the code (Scripts folder, LUT folder, API docs) but are **untested**. Reports and fixes are welcome.

## Why this exists

Since Resolve 21.1, external scripting and Python menu scripts are Studio-only. Lua menu scripts still run in the free edition, so most free-edition MCP servers run a Lua bridge inside Resolve that exchanges files with the server.

On 21.1.2+ (measured on 21.2, Windows) that stops working as well: the menu-script Lua has no `io`, no `loadfile`, and `SavePrefs` never reaches the disk. The bridge cannot read or write a single file.

What still works is Resolve's own timeline interchange:

- **Inbound:** the server writes the request as the note of a marker in a tiny OTIO timeline. The bridge imports it with `MediaPool:ImportTimelineFromFile`, reads the note and deletes the scratch timeline.
- **Outbound:** the bridge creates an empty scratch timeline, adds one marker whose note is the answer, runs `Timeline:Export(path, EXPORT_OTIO)` and deletes the scratch timeline.

One call takes about a second. The current timeline and Media Pool folder are restored after every exchange. If Lua does have `io` (older builds, other platforms), the bridge uses plain files instead (`file` channel).

## Tools

| Tool | What it does |
|---|---|
| `resolve_status` | Is the bridge running, which channel it uses, Resolve version, current page |
| `install_bridge` | Copies the Lua bridge into Workspace > Scripts |
| `run_lua` | Runs any Lua inside Resolve (`resolve`, `project()`, `mediapool()`, `timeline()`) and returns JSON plus `print` output |
| `api_docs` | Searches Blackmagic's shipped scripting reference |
| `project_info`, `list_timelines`, `timeline_items`, `media_pool` | Read the open project |
| `import_media`, `add_marker` | Basic changes |
| `set_clip_props` | Sets Pan, Tilt, ZoomX/ZoomY, RotationAngle, Crop*, Opacity, audio volume and other number/boolean properties on clips of a track (selected by index or all) with `TimelineItem:SetProperties`; per-clip result. Keys are validated against the documented list. Tilt negative moves the image down (measured) |
| `delete_markers` | Deletes timeline markers by color, at one frame, or all. Needs `confirm: true`, refuses otherwise |
| `delete_timeline` | Deletes a timeline by name (`MediaPool:DeleteTimelines`). Needs `confirm: true`. If it is the open timeline it switches to another one first, and refuses when there is none |
| `import_subtitles` | Imports an `.srt` into the Media Pool, then tries to append it to a subtitle track of the current timeline. See the note below |
| `build_timeline` | Clip list with in/out points → FCPXML 1.9 → imported as a timeline. Supports a main track with gaps, overlay video lanes and audio lanes (music, voice-over). Reads source timecode with ffprobe so in-points land exactly. Works without the bridge too: import the file via File > Import > Timeline |
| `cut_by_transcript` | Cuts a talking recording by its transcript: drops retakes (keeps the last take), stutters, filler words and long pauses, then builds the timeline the same way as `build_timeline`. Returns a keep/drop plan; `preview_only` skips the build |
| `color_match` | Matches a shot to a reference image or video and writes a 33³ `.cube` LUT, a before / after / reference preview PNG, and a distance score |
| `apply_lut` | Puts a LUT on a grading node of timeline clips |
| `render_start`, `render_status` | Queue and start a render, then poll it |
| `stop_bridge` | Stops the loop inside Resolve |

### Cut by transcript

For a talking-head take with mistakes. You give word timings and the tool decides what to keep:

- **Retakes:** when a run of words (3 or more by default, `min_match`) repeats the start of an earlier attempt, the earlier attempt is dropped. With three tries, the last one stays.
- **Stutters:** an immediate repeat ("I I I want") keeps only the last word. Whisper often writes a stutter as one word, so check the plan if a word looks too long.
- **Fillers:** `remove_words` such as `["um", "uh", "eee"]` are cut out.
- **Pauses:** silences longer than `max_gap` (0.28 s) are shortened to that length. Shorter ones are left alone.
- **Padding:** a cut next to a removed part keeps `pre` (0.05 s) before and `post` (0.08 s) after, so final consonants survive. Padding never runs into a neighbouring word, and pieces never overlap.

Where the words come from, in this order: `words` (list of `{word, start, end}`), `transcript_json` (a file in that shape, `{words: [...]}`, or faster-whisper's `segments`), or `transcribe: true`. The last one runs `scripts/transcribe.py` with `python` (or the command in `RESOLVE_MCP_WHISPER`, e.g. `py -3.12`) and needs `pip install faster-whisper`. Python is optional: without it the tool says so and you can pass the words yourself. `model` defaults to `small`. The transcript is saved under `~/.resolve-free-mcp/transcripts` so you can reuse it.

The answer holds the kept segments and a plan, one line per piece kept or dropped. Call it with `preview_only: true` first, read the plan, then run it again to build the timeline.

Limits: it works on text, not sound, so a retake is only found when the words repeat; a retake in different words stays. Two real repeats of the same phrase in a row ("very very good") count as a stutter; set `stutter: false` to keep them. Word times come from Whisper and can be off by a few hundredths of a second.

### Color match

All of it runs in Oklab:

1. **Lightness:** the shot's lightness distribution is mapped onto the reference's. The curve is smoothed and its slope is limited, so faces don't blow out and gradients don't band.
2. **Color:** pixels are split into lightness bands. In each band the tint moves toward the reference's and the color spread is scaled toward it (gain 0.5–1.6).
3. **Saturation ceiling:** a soft limit at the reference's own saturation, applied only to chroma the transform added.
4. **Skin protection:** skin tones keep most of their own color and brightness (`protect_skin`, default 0.7). Without it, a cold reference turns faces grey and beards orange.

The LUT is display-referred: it maps Rec.709 video as ffmpeg decodes it. For Apple Log footage pass `target_log: "apple_log"` (default `none`): the target frames are converted to Rec.709 display before matching (Apple Log inverse OETF, Rec.2020 to Rec.709 matrix, soft-clipped highlights, Rec.709 OETF), and the same conversion is composed into the cube. The LUT therefore takes Apple Log footage in and gives the matched look out, so put it on a node that sees the untouched Apple Log clip, with no color space transform before it. Other log formats still need converting to Rec.709 first.

## Setup

You need [Node.js](https://nodejs.org) 22.18 or newer, [ffmpeg](https://ffmpeg.org) on your PATH, and DaVinci Resolve 21.1 or newer, free or Studio.

Install the Lua bridge into Resolve:

```sh
npx -y resolve-free-mcp install
```

Register the server with your client. For Claude Code:

```sh
claude mcp add resolve-free -- npx -y resolve-free-mcp serve
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "resolve-free": {
      "command": "npx",
      "args": ["-y", "resolve-free-mcp", "serve"]
    }
  }
}
```

### From source

This runs the TypeScript directly, no build step.

```sh
git clone https://github.com/yusuf-budunoglu/resolve-free-mcp
cd resolve-free-mcp
npm install
node src/cli.ts install
claude mcp add resolve-free -- node /absolute/path/to/resolve-free-mcp/src/cli.ts serve
```

For Claude Desktop, use `"command": "node"` and `"args": ["C:/absolute/path/to/resolve-free-mcp/src/cli.ts", "serve"]`.

Then:

1. Restart Resolve once after the first install.
2. Open a project.
3. Click **Workspace > Scripts > resolve_free_mcp**. Do this each time you open Resolve. Clicking it again replaces the running loop.
4. Ask your client for `resolve_status`.

## Good to know

- **Studio-only features** (Magic Mask, some AI tools) open an upgrade dialog on the free edition. Any modal dialog blocks the bridge until you close it.
- **Scratch timelines:** every exchange briefly creates and deletes a timeline named `_mcp_<n>_<m>` in the Media Pool root. If Resolve crashes mid-call, one may be left behind; the bridge deletes any leftover `_mcp_<n>_<m>` timeline once when it starts (never the open one).
- **Subtitles:** Blackmagic's scripting reference documents no call that places an SRT on a subtitle track (`Timeline:ImportIntoTimeline` is AAF only). `import_subtitles` imports the file into the Media Pool, then tries `MediaPool:AppendToTimeline` onto a subtitle track and checks whether a subtitle item appeared. This path is untested against a live Resolve: if the result says `placed: false`, the SRT is in the Media Pool and has to be dragged onto the subtitle track by hand (a stray clip the attempt may have put on a normal track is removed again).
- **Renders:** Resolve refuses timeline exports while it renders, and the OTIO channel answers through an export, so during a render the bridge cannot answer anything. `render_start` therefore queues the job first (answered normally), then starts it and returns `rendering: true` without waiting; `render_status` returns the same while the render runs, with no progress figure, and the real status once it has ended. The bridge holds the start answer without touching Resolve and delivers it when the render finishes, however long that takes; the server picks it up as a late answer. Only a server restarted mid-render falls back to a plain timeout error. On the `file` channel nothing is held.
- **LUT folder:** `Graph:SetLUT` only loads LUTs from Resolve's LUT folder. `color_match` and `apply_lut` copy into `<LUT folder>/ResolveFreeMCP/`. On Windows that is under `C:\ProgramData`, which may need write access.
- **Files:** the server and bridge talk through `~/.resolve-free-mcp` (override with `RESOLVE_MCP_STATE_DIR`). Nothing goes over the network.

## Development

```sh
npm test            # unit tests (needs ffmpeg)
npm run typecheck
node scripts/call.mjs resolve_status                       # call one tool by hand
node scripts/call.mjs run_lua '{"code":"return project():GetName()"}'
```

## Credits

The idea of a Lua bridge inside free Resolve comes from earlier projects, which are worth a look: [saadk408/davinci-resolve-lua-mcp](https://github.com/saadk408/davinci-resolve-lua-mcp), [kingjamesch/davinci-resolve-mcp](https://github.com/kingjamesch/davinci-resolve-mcp) and [emircbngl/davinci-resolve-mcp-free](https://github.com/emircbngl/davinci-resolve-mcp-free). [wassermanproductions/unofficial-davinci-mcp](https://github.com/wassermanproductions/unofficial-davinci-mcp) showed that interchange files (FCPXML, LUTs) are a good fit for the free edition. The code here was written from scratch.

## License

MIT
