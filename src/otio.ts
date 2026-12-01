// The OTIO side of the channel: a request document whose only marker carries the request as its
// note, and note extraction from the documents Resolve exports. The document shape below is what
// Resolve 21.2 imports (measured); Resolve keeps marker notes under metadata.Resolve_OTIO.Note.

const rt = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: rt(start), duration: rt(duration) });

export function otioRequest(note: string): string {
  return JSON.stringify({
    OTIO_SCHEMA: 'Timeline.1',
    name: 'mcp_request',
    metadata: {},
    global_start_time: rt(86400),
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: '',
      metadata: {},
      source_range: null,
      effects: [],
      enabled: true,
      markers: [{
        OTIO_SCHEMA: 'Marker.2',
        name: 'MCPReq',
        color: 'BLUE',
        metadata: { Resolve_OTIO: { Keywords: [], Note: note } },
        marked_range: range(86400, 1),
      }],
      children: [{
        OTIO_SCHEMA: 'Track.1',
        name: 'Video 1',
        kind: 'Video',
        metadata: {},
        source_range: null,
        effects: [],
        enabled: true,
        markers: [],
        children: [{ OTIO_SCHEMA: 'Gap.1', name: '', metadata: {}, source_range: range(0, 24), effects: [], markers: [], enabled: true }],
      }],
    },
  });
}

/** All marker notes in an OTIO document. Throws on invalid JSON (e.g. a file still being written). */
export function otioNotes(text: string): string[] {
  const notes: string[] = [];
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) { for (const v of o) walk(v); return; }
    if (o === null || typeof o !== 'object') return;
    const rec = o as Record<string, unknown>;
    if (typeof rec.OTIO_SCHEMA === 'string' && rec.OTIO_SCHEMA.startsWith('Marker')) {
      const note = ((rec.metadata as Record<string, unknown> | undefined)?.Resolve_OTIO as Record<string, unknown> | undefined)?.Note;
      if (typeof note === 'string') notes.push(note);
    }
    for (const v of Object.values(rec)) walk(v);
  };
  walk(JSON.parse(text));
  return notes;
}

/** The JSON payload the bridge put in a note as "MCP1 <hex>", or undefined. */
export function payloadFromOtio(text: string): string | undefined {
  for (const n of otioNotes(text)) {
    const m = /^MCP1 ([0-9a-f]*)$/.exec(n.trim());
    if (m) return Buffer.from(m[1] ?? '', 'hex').toString('utf8');
  }
  return undefined;
}
