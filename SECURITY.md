# Security

## Reporting a vulnerability

Report it privately through this repository's **Security** tab ("Report a vulnerability"), which opens an advisory only the maintainer can read. Please do not open a public issue for a security problem. This is a one-person project maintained in spare time; you will get an answer, but not always a fast one.

Only the latest release is supported. A fix ships as a new `.mcpb` ([latest download](https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest/download/davinci-resolve-lua-mcp.mcpb); the notes are on the Releases page); extensions installed from a file do not update on their own, so reinstall to get it.

## What counts

The README's Security section describes the design and its known limits. Reports that matter most:

- A way for a process other than the MCP server to get Lua executed inside Resolve, beyond the documented fact that anyone who can write to the state directory already can.
- A tool input that reaches a Lua chunk without passing through the escaping helper (a Lua injection).
- The server writing anywhere other than its state directory, Resolve's user Utility scripts folder, and the open project's timelines (the one dedicated `RLB_channel` timeline the bridge creates there, plus, for 0.4.0+ on a build where `loadfile` is nil, one timeline per request that the bridge imports from `next.otio` and deletes again right after reading its marker — never any bin or other project data), or opening a network listener of any kind.
- A way to make the bridge write the channel (the `RLB_channel` timeline, its marker, or `rlb_channel.otio`) while idle, or to corrupt that file.

Out of scope: `run_lua` doing what Claude was asked to do; the `RLB_channel` timeline, and the brief per-request imported timeline, appearing in the open project's timeline list (both stay empty and are never rendered or shown, and the imported one is deleted within the same request); and the last response being readable in `rlb_channel.otio` by other local accounts with access to the state directory. All documented behaviour.
