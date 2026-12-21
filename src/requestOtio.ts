// The request file's write side: `next.otio`, a minimal OTIO JSON document carrying one marker
// (RLBREQ) whose Note is hex(the Lua chunk text from formatRequest in lua.ts). Replaces writing
// that Lua text directly as `next.lua`: loadfile is nil in the Scripts-menu host on Resolve
// 21.2.2 Windows free (measured, alongside fusion:SavePrefs, see channel.ts and CLAUDE.md), so the
// bridge can no longer loadfile its own request file. It instead calls
// MediaPool:ImportTimelineFromFile on this document and reads the marker back, the same way it
// already answers through rlb_channel.otio. A hand-written document of this exact shape (not one
// Resolve itself exported) was measured to import successfully on that build.
export const REQUEST_MARKER_NAME = 'RLBREQ';

/** UTF-8 to lowercase hex; the inverse of decodeHex in channel.ts. */
export function encodeHex(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex');
}

export function buildRequestOtio(text: string): string {
  const doc = {
    OTIO_SCHEMA: 'Timeline.1',
    metadata: { Resolve_OTIO: { 'Resolve OTIO Meta Version': '1.0' } },
    name: '',
    global_start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      metadata: {},
      name: '',
      source_range: null,
      effects: [],
      markers: [
        {
          OTIO_SCHEMA: 'Marker.2',
          metadata: { Resolve_OTIO: { Keywords: [], Note: encodeHex(text) } },
          name: REQUEST_MARKER_NAME,
          color: 'BLUE',
          marked_range: {
            OTIO_SCHEMA: 'TimeRange.1',
            duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 1 },
            start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
          },
        },
      ],
      enabled: true,
      children: [
        {
          OTIO_SCHEMA: 'Track.1',
          metadata: { Resolve_OTIO: { Locked: false } },
          name: 'Video 1',
          source_range: null,
          effects: [],
          markers: [],
          enabled: true,
          children: [],
          kind: 'Video',
        },
      ],
    },
  };
  return JSON.stringify(doc);
}
