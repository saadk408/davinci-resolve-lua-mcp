# DaVinci Resolve Lua MCP

*Control the free edition of DaVinci Resolve 21.1 from Claude through a Lua script that runs inside Resolve. macOS and Windows, no Studio licence, no network.*

[![tests](https://github.com/saadk408/davinci-resolve-lua-mcp/actions/workflows/tests.yml/badge.svg)](https://github.com/saadk408/davinci-resolve-lua-mcp/actions/workflows/tests.yml) [![Release](https://img.shields.io/github/v/release/saadk408/davinci-resolve-lua-mcp)](https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest) [![License: MIT](https://img.shields.io/github/license/saadk408/davinci-resolve-lua-mcp)](LICENSE) ![Platforms: macOS, Windows](https://img.shields.io/badge/platform-macOS_%7C_Windows-lightgrey) ![DaVinci Resolve 21.1 free edition](https://img.shields.io/badge/DaVinci_Resolve-21.1_free-blue)

![Claude Desktop describing the open project next to the same project in DaVinci Resolve 21.1 free edition](docs/images/hero-image.png)

DaVinci Resolve 21.1 moved Python scripting and the external scripting API to the Studio edition, and Blackmagic's own MCP server ships with Studio only. One door is still open on the free edition: `Workspace > Scripts` lists and runs Lua files. This project puts a small Lua script there. Launched once per Resolve session, it holds the live `resolve` object and executes Lua on behalf of an MCP server that Claude Desktop runs as an extension.

> [!NOTE]
> Nothing here unlocks Studio features: the bridge uses the free edition's own Lua scripting API. Studio 21.1 users already have Blackmagic's native MCP server.

## Features

- **15 purpose-built tools**: project overview, project and timeline lists, Media Pool clips, timeline items, markers, timeline and project switching, rendering with status polling, and a search over Blackmagic's shipped scripting reference.
- **`run_lua` for everything else**: any Lua 5.1 chunk runs inside Resolve with the live `resolve` object and returns JSON, captured `print` output and errors.
- **One `.mcpb` bundle**: install it in Claude Desktop, and the server copies its two Lua scripts into Resolve's user scripts folder on first launch.
- **No network**: the server and the script talk through a request file and a Resolve timeline exported to disk. There are no sockets, no listeners and no telemetry.
- **Fast enough to feel interactive**: about 60 ms per call, measured end to end on a Mac.

## Requirements

- macOS (Apple Silicon is the only hardware measured).
- Windows 10 or 11. Measured on Resolve Free 21.2.2.9: `fusion:SavePrefs` is nil on this build (an upstream regression, not specific to this project), so the response channel uses a dedicated timeline exported to OTIO instead; most other paths are still documented from Blackmagic's shipped README, not independently measured. [docs/windows.md](docs/windows.md) lists what is confirmed and what to check on your build.
- DaVinci Resolve **21.1 free edition** (build 21.1.0.17 is the one measured). Studio is not needed and not targeted. Blackmagic documents neither this Lua host nor its sandbox, so a point release can change what works.
- Claude Desktop. It ships the Node runtime the server needs (Node 20 or newer); nothing else is installed.
- A project open in Resolve while you use the tools.

## Install

1. Download [`davinci-resolve-lua-mcp.mcpb`](https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest/download/davinci-resolve-lua-mcp.mcpb) (the latest release; the release notes and the SHA-256 are on the [Releases page](https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest)).
2. Double-click the file, or drag it onto the Claude Desktop window. Claude Desktop shows the extension's details and five settings; keep the defaults and click **Install**.
3. In Resolve, open a project and click `Workspace > Scripts > resolve_mcp_bridge`. That script is the bridge; the extension put it there when it first started.
   - The bridge stops when Resolve quits. Click it again after every Resolve launch, before using the tools.
4. Ask Claude "Are you connected to DaVinci Resolve?".

From a terminal, either command downloads the file and opens the same dialog.

macOS:

```sh
curl -fsSLo ~/Downloads/davinci-resolve-lua-mcp.mcpb https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest/download/davinci-resolve-lua-mcp.mcpb && open ~/Downloads/davinci-resolve-lua-mcp.mcpb
```

Windows (PowerShell):

```powershell
Invoke-WebRequest -Uri https://github.com/saadk408/davinci-resolve-lua-mcp/releases/latest/download/davinci-resolve-lua-mcp.mcpb -OutFile "$env:USERPROFILE\Downloads\davinci-resolve-lua-mcp.mcpb"; Start-Process "$env:USERPROFILE\Downloads\davinci-resolve-lua-mcp.mcpb"
```

If nothing opens, install the file from Claude Desktop: Settings > Extensions > Advanced settings > Install Extension.

To update, download the new file and open it; extensions installed from a file do not update on their own. The server refreshes its two Lua scripts on its next start, so click `Workspace > Scripts > resolve_mcp_bridge` again afterwards. To build the bundle yourself, see [Development](#development).

## Start and stop the bridge

Open a project in Resolve and click `Workspace > Scripts > resolve_mcp_bridge`. Nothing appears in the Console (the free edition mutes `print` in menu scripts); the bridge loops in the background and Resolve stays responsive. In Claude Desktop, `resolve_status` then reports `alive: true` with the product, version, edition, page and open project.

<img src="docs/images/scripts-menu.png" width="600" alt="Resolve's Workspace > Scripts menu listing claude_diag and resolve_mcp_bridge">

> [!IMPORTANT]
> The bridge lives and dies with Resolve. After every Resolve launch, click `Workspace > Scripts > resolve_mcp_bridge` again before using the tools. It is never started automatically, by design: a loop started through `fusion:Execute` holds Fusion's shared script executor for the whole session, so the Scripts menu is the only supported launch.

To stop it, ask Claude to stop the bridge (`stop_bridge`), or quit Resolve. Clicking the script a second time while the bridge is running is harmless: the new one takes over and the old one exits on the first request addressed to the newer session.

## Example prompts

```text
Give me an overview of the open Resolve project.
List the clips in the root bin with their durations and frame rates.
What is on video track 1 of the current timeline?
Add a blue marker at frame 240 named "fix colour".
Delete all the red markers on this timeline.
Render the current timeline to ~/Movies/out as fix-v2 and tell me when it finishes.
Look up AppendToTimeline in the Resolve scripting docs.
Use run_lua to return the current timeline's start timecode and its item count on V1.
```

https://github.com/user-attachments/assets/febdf2b9-8e0d-4fbf-8462-0d6ecd98c829

## Tools

| Tool | What it does | Parameters | Access |
|---|---|---|---|
| `resolve_status` | Whether the bridge is running and why not, its session, the platform, the self-install outcome and, when alive, product, version, edition, page and project | none | read-only |
| `run_lua` | Runs a Lua 5.1 chunk inside Resolve with the live `resolve` object; returns its first return value as JSON plus captured prints and errors | `code`; `timeout_s` 1..300 (default from the settings) | destructive |
| `get_project_info` | Name, page, database, frame rate, resolution, timeline count, root-bin counts and the current timeline of the open project | none | read-only |
| `list_projects` | Projects in the current project-manager folder with dates and notes; marks the open one | none | read-only |
| `list_timelines` | Every timeline with unique id, frame range and track counts; marks the current one | none | read-only |
| `list_media_pool_clips` | Clips in one bin with path, duration, fps, resolution, type, frames and colour | `bin_path` (default `/`); `offset`; `limit` 1..200 (default 50) | read-only |
| `get_timeline_items` | Items on one track of the current timeline with type, frames, source frames, enabled state and file path | `track_type` video, audio or subtitle; `track_index` from 1; `offset`; `limit` 1..500 (default 100) | read-only |
| `add_marker` | Adds a marker to the current timeline and returns the stored marker | `frame` (relative to the timeline start); `color` (one of the 16 Resolve colours); `name`; `note`; `duration` in frames (default 1) | writes |
| `delete_markers` | Deletes every marker of one colour, or all markers, from the current timeline | `color` (omit for all); `confirm` must be `true` | destructive |
| `set_current_timeline` | Makes the named timeline current; an unknown name lists the known ones | `name` | writes |
| `open_project` | Loads the named project, saving the open one first by default; an unknown name lists the known projects | `name`; `save_current` (default `true`) | writes |
| `render_current_timeline` | Queues and starts a render of the current timeline and returns the job id | `preset` (optional, validated against the preset list); `output_dir` (absolute, must exist); `filename` | writes |
| `get_render_status` | Status, completion percentage and error of one render job, plus whether Resolve is rendering | `job_id` | read-only |
| `stop_bridge` | Asks the bridge to exit cleanly; relaunch it from `Workspace > Scripts` afterwards | none | writes |
| `scripting_api_docs` | Searches Blackmagic's shipped scripting reference (`.pyi` signatures, README sections, CHANGELOG) with file and line; flags deprecated and unsupported calls | `query`; `limit` 1..10 (default 5) | read-only |
| `backup_project` | Exports the open project to a timestamped `.drp` file (with stills and LUTs) in an existing output directory | `output_dir` (absolute, must exist) | writes |
| `duplicate_timeline` | Duplicates the current timeline under a new name and reports whether the duplicate became current | `new_name`; `confirm` must be `true` | writes |
| `create_timeline` | Creates a new, empty timeline and makes it current, optionally with a custom frame rate and/or resolution | `name`; `frame_rate`, `width`, `height` (all optional); `confirm` must be `true` | writes |
| `get_timeline_settings` | Frame rate, resolution (edit and output) and colour science/colour space settings for the current timeline and the project, side by side | none | read-only |
| `undo_hint` | The last `backup_project` call this session and how to restore it by hand; Resolve has no scripting undo API | none | read-only |
| `capture_frame` | Exports the current frame as a still image, optionally seeking the timeline to a timecode first | `output_path` (absolute; parent directory must exist); `timecode` (optional) | writes |
| `create_bin` | Finds or creates a Media Pool sub-bin by name; returns the existing one if it's already there | `name`; `parent_bin_path` (default `/`) | writes |
| `import_media` | Imports existing files into the Media Pool under a bin path | `file_paths` (absolute, 1..50); `bin_path` (default `/`) | writes |
| `append_clips` | Appends Media Pool clips (by unique id) to one video track of the current timeline, in order, after whatever is already there | `clips` (unique_id, optional start_frame/end_frame, 1..100); `track_index` (default 1, must exist) | writes |
| `delete_timeline_items` | Removes one or more clips from the current timeline by unique id, searched across every video, audio and subtitle track | `unique_ids` (1..200); `ripple_delete` (default `false`); `confirm` must be `true` | destructive |
| `trim_timeline_item` | Moves a timeline item's start and/or end to a new absolute timeline frame; extending past an adjacent item overwrites it | `unique_id`; `start_frame`, `end_frame` (at least one); `confirm` must be `true` | destructive |
| `set_clip_properties` | Sets Transform, Crop and Opacity/CompositeEnabled/CompositeMode/Scaling properties of a timeline item, and returns the properties before and after | `unique_id`; any of `pan`, `tilt`, `zoom_x`, `zoom_y`, `rotation_angle`, crop fields, `opacity`, `composite_mode`, `scaling`, etc. (at least one) | writes |
| `set_clip_color` | Sets or clears the colour tag of one or more timeline items, found by unique id; reports per-item changed/failed | `unique_ids` (1..200); `color` (one of the 16 clip colours, or `None` to clear) | writes |
| `set_clips_enabled` | Enables or disables one or more timeline items, found by unique id; reports per-item changed/failed | `unique_ids` (1..200); `enabled` | writes |
| `add_markers_batch` | Adds several markers to the current timeline in one call; a bad frame fails only that marker | `markers` (1..200, each `frame`, `color`, `name`, `note`, `duration`) | writes |
| `find_clip` | Searches every Media Pool bin recursively for clips by filename substring or exact Start TC | `query`; `mode` `filename` (default) or `start_tc`; `limit` 1..200 (default 50) | read-only |
| `set_timeline_format` | Changes the current timeline's frame rate and/or resolution, and returns the settings before and after | `frame_rate`, `width`, `height` (at least one); `confirm` must be `true` | writes |
| `import_timeline_file` | Imports an `.otio` or `.fcpxml` file as a new timeline, and reports which items are linked to a Media Pool clip vs. missing one | `file_path`; `timeline_name`, `import_source_clips`, `source_clips_path` (all optional); `dry_run` (no `confirm` needed) or `confirm` must be `true` | writes |
| `add_overlay` | Places a Media Pool clip on an existing video track at a given frame range, with a composite mode and opacity | `media_unique_id`, `track_index`, `start_frame`, `duration_frames`; `composite_mode` (default `Screen`), `opacity`; `confirm` must be `true` | writes |
| `set_cinematic_crop` | Narrows the current timeline to a cinematic ratio: letterbox bars (`SetOutputBlanking`), or a native crop-scaled resolution | `ratio` (`2.39`, `2.35`, `2.00` or `1.85`); `mode` (`bars` or `native`); `confirm` must be `true` | writes |
| `list_luts` | Lists LUT files found by walking Resolve's system and per-user LUT folders on disk, paginated | `query` (optional substring); `offset`; `limit` 1..200 (default 50) | read-only |
| `apply_lut` | Sets a LUT on one grading node for one or more timeline items; an empty `lut_path` clears it | `unique_ids` (1..200); `node_index`; `lut_path` (from `list_luts`, or `""` to clear) | writes |
| `apply_cdl` | Sets an ASC CDL correction (slope/offset/power per channel, plus saturation) on one grading node | `unique_ids` (1..200); `node_index`; `slope`, `offset`, `power` (each a 3-number tuple); `saturation` | writes |
| `apply_look` | Applies a saved DRX grade look to one or more timeline items | `unique_ids` (1..200); `drx_path`; `grade_mode` (`none`, `source_timecode` or `start_frames`); `apply_to_all_layers`; `keyframe_mode` | writes |
| `copy_grade` | Copies the full node graph from one reference clip onto one or more targets; one result for the whole batch | `source_unique_id`; `target_unique_ids` (1..200) | writes |
| `manage_grade_versions` | Lists, adds, loads, deletes or renames a clip's local or remote grade versions; every response includes the version list | `unique_id`; `action` (`list`, `add`, `load`, `delete`, `rename`); `version_type` (`local` or `remote`); `version_name`, `new_name` (as the action needs) | writes |
| `reset_grades` | Resets every node of one or more timeline items back to identity, with no undo call | `unique_ids` (1..200); `confirm` must be `true` | destructive |
| `add_title` | Inserts a Fusion title ("Text+" or "Scroll") at an exact timecode and sets its text, font, colour and size. This is a ripple INSERT, always on video track 1 (there is no API to target another track): any clip spanning `timecode` is split in two and everything after it is pushed later | `text`; `timecode`; `style` (`Text+` or `Scroll`); `duration_s`, `font`, `color`, `size` (optional); `confirm` must be `true` | writes |
| `add_logo` | Places a Media Pool image on an existing video track, sized and positioned by corner/margin/width percent (measured Pan/Tilt sign and Scaling=Fit render-size formula). Omitting `start_frame`/`duration_frames` spans the whole current timeline and overwrites everything already on that track | `media_unique_id`; `track_index`; `corner` (default `bottom-right`), `margin_pct`, `width_pct`, `opacity` (optional); `start_frame`, `duration_frames` (optional, both or neither); `confirm` must be `true` | writes |
| `add_lower_third` | Builds a Fusion text title on a throwaway scratch timeline, wraps it into a reusable Media Pool compound clip, then places that non-destructively on any video track (measured to composite with real alpha transparency, unlike `add_title`). Text/font/colour/size must be set before compounding; a placed lower third cannot be re-texted, only removed and rebuilt. Omitting `start_frame`/`duration_frames` spans the whole current timeline and overwrites everything already on that track | `text`; `track_index`; `style` (`Text+` or `Scroll`); `x_pct`, `y_pct` (position via the TextPlus `Center` input, measured 0=bottom/left, 100=top/right; default text justification is left-aligned, so this is the text's left anchor, not its visual centre); `opacity`, `font`, `color`, `size` (optional); `start_frame`, `duration_frames` (optional, both or neither); `confirm` must be `true` | writes |
| `add_intro_outro` | Places a Media Pool clip at the start and/or end of the current timeline. The outro is a plain append (like `add_overlay`, always after whatever is already on the track). The intro is a true ripple insert built by hand (no API ripple-inserts an arbitrary clip): every item on every video/audio/subtitle track is shifted later by the intro's own duration (measured by a reversible append-then-lift probe before anything is shifted), then the intro is moved into the opened gap with `TimelineItem:SetPosition` (measured safe for a long-distance move, unlike `SetStart`/`SetEnd`, which can silently overwrite content in between). Markers are not shifted | at least one of `intro`, `outro` (each `media_unique_id` + `track_index`); `confirm` must be `true` | writes |
| `apply_fusion_template` | Imports an external Fusion composition (`.comp`) onto one timeline item (`TimelineItem:ImportFusionComp`). Measured: it activates immediately, and a second call on the same item replaces its one existing composition rather than adding another. Whether it composites over the clip's own footage or fully replaces it depends on how the file was authored (a self-contained comp with no `MediaIn` node, like the ones `add_title`/`add_lower_third` build, replaces the render entirely) — this tool cannot tell which from the path alone | `unique_id`; `comp_path`; `confirm` must be `true` | writes |
| `add_end_card` | Builds a Fusion text title on a throwaway scratch timeline the way `add_lower_third` does, sizes it to `duration_frames` before wrapping it into a reusable Media Pool compound clip, then appends it after everything already on a video track (`MediaPool:AppendToTimeline`, no `SetStart`/`SetEnd` override afterward, so nothing existing is ever overwritten). `duration_frames` is required, unlike `add_logo`/`add_lower_third`'s optional range | `text`; `track_index`; `duration_frames`; `style` (`Text+` or `Scroll`); `x_pct`, `y_pct`, `opacity`, `font`, `color`, `size` (optional); `confirm` must be `true` | writes |
| `make_vertical_variant` | Duplicates the current timeline (`Timeline:DuplicateTimeline`, leaving the original untouched), resizes the duplicate to a vertical resolution (default 1080x1920) with `timelineInputResMismatchBehavior="scaleToCrop"`, then sets `Scaling=Crop` on every video-track item so each clip fills the new frame by a centered crop. `Timeline:SmartReframe()` (Resolve's native subject-tracking reframe) was measured to be a clean, consistent refusal on this Free-edition install (always `false`, no job ever starts, no Transform property changes), so it is never called; `DuplicateTimeline` gives every item a brand-new `unique_id`, so the returned `items` list is meant to be followed by `set_clip_properties` calls to fine-tune any clip's Pan/Tilt/Zoom | `new_name`; `width`, `height` (optional, default 1080x1920); `confirm` must be `true` | writes |

Every tool declares its access hints to the client. `delete_markers`, `delete_timeline_items`, `trim_timeline_item` and `reset_grades` refuse without `confirm: true`, and Claude is told to ask you first; `duplicate_timeline`, `create_timeline`, `set_timeline_format`, `import_timeline_file` (unless `dry_run` is true), `add_overlay`, `set_cinematic_crop`, `add_title`, `add_logo`, `add_lower_third`, `add_intro_outro`, `apply_fusion_template`, `add_end_card` and `make_vertical_variant` add or change permanent, visible content in the project and also refuse without `confirm: true`; `run_lua` takes no confirmation and is flagged destructive so the client can warn. `set_clip_color`, `set_clips_enabled`, `add_markers_batch`, `apply_lut`, `apply_cdl`, `apply_look`, `copy_grade` and `manage_grade_versions` have no `confirm` gate either, like `set_clip_properties`: every change overwrites the same slot and is reversible by applying something else. Results are JSON with a matching `structuredContent`; the paginated tools (`list_media_pool_clips`, `get_timeline_items`, `list_luts`) report `total`, `offset`, `limit` and `truncated`, and every failure names the next step instead of throwing.

Marker colours: Blue, Cyan, Green, Yellow, Red, Pink, Purple, Fuchsia, Rose, Lavender, Sky, Mint, Lemon, Sand, Cocoa, Cream.

Clip colours: Orange, Apricot, Yellow, Lime, Olive, Green, Teal, Navy, Blue, Purple, Violet, Pink, Tan, Beige, Brown, Chocolate.

Composite modes (`set_clip_properties`, `add_overlay`): Normal, Add, Subtract, Multiply, Screen, Overlay, HardLight, SoftLight, Darken, Lighten, Exclusion, Hue.

Scaling modes (`set_clip_properties`, used internally by `set_cinematic_crop`'s `native` mode): UseProject, Crop, Fit, Fill, Stretch.

Keyframe modes (`apply_look`'s `keyframe_mode`): ALL, COLOR, SIZING.

<details>
<summary>Writing Lua for <code>run_lua</code></summary>

The chunk runs inside Resolve's Scripts-menu Lua state (LuaJIT, Lua 5.1) with the globals `resolve` and `fusion`. Conventions, as the server also tells Claude:

- Call methods with a colon (`project:GetName()`) and read constants with a dot (`resolve.EXPORT_AAF`).
- API lists are 1-based tables: use `#list` and `for i = 1, #list`, never `pairs`. Dicts are keyed tables; `GetMarkers()` is keyed by frame number.
- Page names for `OpenPage` are lowercase (`"edit"`, `"color"`, `"deliver"`).
- `return` a value to get it back as JSON. Only the first return value is sent. `print` output is invisible in Resolve but comes back in `prints` (capped at 200 lines / 16 KB).
- Look the method up with `scripting_api_docs` first, and avoid the deprecated forms Blackmagic's shipped examples still use: `GetSetting`/`SetSetting` (use `GetSettings()`/`SetSettings({})`), `GetItemsInTrack` (use `GetItemListInTrack`), index-based render-job calls (ids are strings) and single-argument `GetClipProperty`.
- `io`, `os.execute`, `os.remove`, `require`, `package`, `ffi` and `debug` do not exist in this state; errors carry the message only, without a traceback.

```lua
local project = resolve:GetProjectManager():GetCurrentProject()
local timeline = project:GetCurrentTimeline()
local items = timeline:GetItemListInTrack("video", 1)
local out = {}
for i = 1, #items do
  out[i] = { name = items[i]:GetName(), first = items[i]:GetStart(), last = items[i]:GetEnd() }
end
return { timeline = timeline:GetName(), start_timecode = timeline:GetStartTimecode(), items = out }
```

</details>

> [!WARNING]
> The bridge handles one request at a time and cannot answer Resolve's modal dialogs. Long synchronous API calls (`RenderWithQuickExport`, `TranscribeAudio`, `Export`, `ArchiveProject`, `LoadProject` on an unsaved project when live save is off) block it until they finish. Start renders with `render_current_timeline` and poll `get_render_status` instead of waiting inside `run_lua`.

## Settings

Claude Desktop shows these four settings when you install the extension. Keep the defaults for a standard Resolve installation. An empty folder field means the platform default from the [Paths](#paths) table.

<img src="docs/images/claude-extension-settings.png" width="700" alt="The extension's settings page in Claude Desktop with the four settings">

| Setting | Default | What it does |
|---|---|---|
| Resolve user scripts folder | platform default | Where the two Lua scripts are copied so they appear under `Workspace > Scripts`. The only Resolve folder ever written, and never created: launch Resolve once so it exists. |
| Install the bridge scripts automatically | on | Copy (and update) `resolve_mcp_bridge.lua` and `claude_diag.lua` into the scripts folder when the server starts. Off means you copy them by hand. |
| State directory | platform default | Where the request file, the lock, the response channel file and the server log live. On Windows prefer an ASCII-only path. |
| Default tool timeout (seconds) | 30 | How long a tool waits for the bridge before giving up, 1 to 300. `run_lua` can override it per call. |

### Paths

| | macOS | Windows |
|---|---|---|
| Scripts folder (written) | `~/Library/Application Support/Blackmagic Design/DaVinci Resolve/Fusion/Scripts/Utility` | `%APPDATA%\Blackmagic Design\DaVinci Resolve\Support\Fusion\Scripts\Utility` |
| State directory (written) | `~/.davinci-resolve-lua-mcp` | `%USERPROFILE%\.davinci-resolve-lua-mcp` |
| Scripting docs (read) | `/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting` | `%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\Developer\Scripting` |
| Claude Desktop logs and extensions | `~/Library/Logs/Claude/`, `~/Library/Application Support/Claude/Claude Extensions/` | `%APPDATA%\Claude\logs\`, `%APPDATA%\Claude\Claude Extensions\` |

The Windows paths are documented, not measured, except the state directory and the response channel inside it, which a Windows contributor has measured working (see [docs/windows.md](docs/windows.md)). A Microsoft Store install of Claude Desktop keeps its folders under `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude\` instead.

<details>
<summary>Environment variables (for the developer loop and tests)</summary>

The settings map onto `RLB_SCRIPTS_DIR`, `RLB_AUTO_INSTALL`, `RLB_STATE_DIR` and `RLB_DEFAULT_TIMEOUT_S`; the rest have no setting. A bad value falls back to its default and shows up in `resolve_status` under `config_problems`; the server never refuses to start over configuration.

| Variable | Default | Meaning |
|---|---|---|
| `RLB_SCRIPTS_DIR` | the scripts folder | Where the two Lua files go. |
| `RLB_AUTO_INSTALL` | `true` | Self-install the two Lua files on start. |
| `RLB_STATE_DIR` | the state directory | Holds `next.otio`, `next.otio.tmp`, `lock`, `rlb_channel.otio` (the response/session channel) and `server.log`. `~` and `${HOME}` are expanded; on Windows the server spells the path with forward slashes. |
| `RLB_DEFAULT_TIMEOUT_S` | `30` | 1..300 seconds. |
| `RLB_MAX_RESPONSE_KB` | `64` | Cap on a response's JSON, 1..192 KB. |
| `RLB_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `RLB_DOCS_DIR` | the scripting docs | Blackmagic's shipped reference, read by `scripting_api_docs`. Never written. |

</details>

## Troubleshooting

- **The bridge is missing from `Workspace > Scripts`.** Ask Claude for `resolve_status` and read `bridge_script.outcome`:
  - `installed`, `updated` or `up_to_date`: the file is in the scripts folder. Reopen the menu; Resolve lists a new file without a restart.
  - `skipped_auto_install_off`: the setting is off. Copy `bridge/resolve_mcp_bridge.lua` and `scripts/claude_diag.lua` there yourself.
  - `scripts_dir_missing`: the folder does not exist. Launch Resolve once so it creates it, or fix the scripts-folder setting; the server never creates Resolve folders.
  - `permission_denied` or `error`: the operating-system message says why.
- **`config_problems` names the state directory.** The path cannot be embedded in the bridge: it contains `]==]`, a double quote or a newline, starts with `@@`, or contains a backslash on macOS (Windows rewrites backslashes as forward slashes). Auto-install stays off until you change the State directory setting.
- **I copied the script into `Scripts/Deliver`.** Resolve also offers that folder's scripts as selectable render start/end scripts in the Deliver page, which is not where the bridge belongs. Delete the copy and keep the script in `Scripts/Utility` only.
- **`rlb_channel.otio` is not updating.** The bridge writes the channel only when it answers a request, so first check that it is running (`resolve_status`); `channel_file` in the answer is always the path, whether or not the file exists yet. A save that fails while Resolve is busy is attempted up to five times, and a failed start save is retried once a second until it lands.
- **`resolve_status` says `never_started`.** This is the normal state before the bridge's first successful save, not an error: the channel file does not exist yet, or exists with no session recorded. Launch (or relaunch) `Workspace > Scripts > resolve_mcp_bridge` and ask again.
- **A request is stuck, or a tool times out.** The bridge is busy on a long synchronous call or a modal dialog it cannot answer: wait for Resolve to finish, then retry. Requests older than 120 s are refused by the bridge and the server removes `next.otio` after a timeout, so nothing needs clearing by hand. For slow calls, raise the default timeout (up to 300 s) or pass `timeout_s` to `run_lua`.
- **`resolve_status` says `lock_held`.** Another server kept the request slot for longer than the timeout: a second Claude Desktop entry, `make smoke`, or a dev-register loop. Stop it, or change the State directory setting. Remove the `lock` file in the state directory by hand only if the pid it names is not a server.
- **On Windows, a tool answers with `EBUSY` or `EPERM` on `next.otio`.** Windows refuses to delete or replace a file another process holds open; the server retries for about a second. A persistent error means something keeps the file open, usually an antivirus scanner: exclude the state directory from real-time scanning.
- **On Windows, `resolve_status` says `state_dir_ascii: false`.** Resolve's Lua may not open a path with non-ASCII characters, and every request would then time out. Set the state directory to an ASCII-only path such as `C:\rlb`.
- **Resolve was restarted mid-session.** `resolve_status` says `resolve_gone` (the recorded pid is dead) or `no_reply`. The session record survives the restart on purpose, and there is no heartbeat, so nothing restarts the bridge for you: click `Workspace > Scripts > resolve_mcp_bridge` again.
- **The response says `truncated: true`.** The JSON exceeded the cap (64 KB by default). For `run_lua`, `result_preview` holds the start of it; a purpose-built tool over the cap answers with an error that names the cap and asks for a smaller `limit` or a different `offset`. Use `offset` and `limit` on the list tools, or return less from your Lua.
- **Reinstalling shows no dialog.** Remove the extension under Settings > Extensions, then open the `.mcpb` again; Claude Desktop relaunches the server at once.
- **A tool answers `bad_response`.** The installed script and the server disagree on the protocol, usually after an upgrade of one but not the other. Restart Claude Desktop so the server reinstalls the script, then relaunch it from the Scripts menu.
- **Where the logs are.** The server's own log is `server.log` in the state directory (truncated at 5 MB; the path is also in `resolve_status`). Claude Desktop keeps the server's stderr as `mcp-server-DaVinci Resolve Lua MCP.log` in its logs folder, which records the connection, not the chat's tool calls; the installed extension is `local.mcpb.saad-khan.davinci-resolve-lua-mcp` in its extensions folder (both in [Paths](#paths)).

<details>
<summary>Prove that a call ran</summary>

The last answer is in `rlb_channel.otio` (in the state directory), hex-encoded inside the `RLBSIG` marker's `Note` field. On macOS or Windows alike, same `state_dir`:

```sh
STATE=~/.davinci-resolve-lua-mcp   # or your configured state directory
python3 -c "
import json, sys
doc = json.load(open('$STATE/rlb_channel.otio'))
note = next(m['metadata']['Resolve_OTIO']['Note'] for m in doc['tracks']['markers'] if m['name'] == 'RLBSIG')
print(bytes.fromhex(note).decode('utf-8'))
"
```

On Windows (PowerShell):

```powershell
$otio = Get-Content -Raw -LiteralPath "$env:USERPROFILE\.davinci-resolve-lua-mcp\rlb_channel.otio" | ConvertFrom-Json
$note = ($otio.tracks.markers | Where-Object { $_.name -eq 'RLBSIG' }).metadata.Resolve_OTIO.Note
$bytes = [byte[]]::new($note.Length / 2); for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($note.Substring(2 * $i, 2), 16) }
[Text.Encoding]::UTF8.GetString($bytes)
```

</details>

## Security

> [!WARNING]
> Anything that can write one file on this machine can run Lua inside Resolve with your privileges. Read a `run_lua` chunk before you approve it.

- The state directory is that boundary. macOS creates it with mode 0700; Windows gives it your profile folder's permissions (the server sets none of its own).
- The last response persists hex-encoded in `rlb_channel.otio`, inside the state directory, until the next one overwrites it, so it inherits the state directory's own permissions rather than being world-readable. A clean stop marks the session record `stopped` and replaces the last answer with the stop acknowledgement.
- The bridge also keeps one dedicated, always-empty timeline (`RLB_channel`) in whichever Resolve project is open when it starts, purely as the thing it exports to produce that file; it never populates, renders or switches to it.
- The extension runs with your user's privileges, inside Claude Desktop's process model, with no sandbox of its own. It writes only its state directory, the two Lua files in Resolve's user scripts folder, and that one timeline inside the open project.
- No network: the server opens no sockets and makes no requests. Files in, a timeline export out.

## Privacy Policy

The extension runs entirely on your machine and sends nothing anywhere. The full policy is [PRIVACY.md](https://github.com/saadk408/davinci-resolve-lua-mcp/blob/main/PRIVACY.md); in short:

- **Collection.** It processes what Claude sends it (Lua code, marker text, names, paths) and what Resolve answers (project, timeline, clip and marker metadata, media paths). No accounts, no credentials, no telemetry, analytics or crash reporting.
- **Use and storage.** That data lives only in the request file (one call, then deleted), the last answer in `rlb_channel.otio`, the server log (ids, timings, paths and error messages; never Lua code, arguments or results) and Claude Desktop's copy of that log.
- **Third-party sharing.** None by the extension. Claude Desktop sends tool inputs and results to Anthropic as part of your conversation, under Anthropic's privacy policy; GitHub serves the download.
- **Retention.** Until the next call or bridge launch overwrites the answer, until the log passes 5 MB, and otherwise until you delete the files as described under [Uninstall](#uninstall).
- **Contact.** Questions: [open an issue](https://github.com/saadk408/davinci-resolve-lua-mcp/issues). Security problems: the repository's Security tab, as [SECURITY.md](https://github.com/saadk408/davinci-resolve-lua-mcp/blob/main/SECURITY.md) describes.

## Uninstall

1. Remove "DaVinci Resolve Lua MCP" under Settings > Extensions in Claude Desktop.
2. Delete `resolve_mcp_bridge.lua` and `claude_diag.lua` from the scripts folder (see [Paths](#paths)); from a checkout on a Mac, `make uninstall-bridge` removes exactly those two files.
3. Delete the state directory.

The `RLB_channel` timeline the bridge created stays in whichever project it was in; delete it from the Media Pool if you want that project pristine (a clean stop does not remove it, only answers `stopped` through it).

## Development

Prerequisites:

- Node 20 or newer and npm (the Makefile sources `~/.nvm/nvm.sh`).
- A DaVinci Resolve installation: the Lua tests run under its bundled `fuscript` at `/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fuscript`.
- Optionally `lua-language-server`, for `make lint-lua`.
- The Makefile is macOS-only. On Windows, run the same gates from Git Bash as [docs/windows.md](docs/windows.md#developing-on-windows) lists; the `fuscript` tests and `make smoke` have no Windows equivalent.

```sh
git clone https://github.com/saadk408/davinci-resolve-lua-mcp.git
cd davinci-resolve-lua-mcp
npm install
make test      # Lua checks under fuscript + the Node suite
make bundle    # dist/davinci-resolve-lua-mcp.mcpb, validated and probed
make install   # make bundle, then open the .mcpb so Claude Desktop shows its dialog
```

| Target | What it does |
|---|---|
| `make test` | Grep gates, then the Lua checks under `fuscript` and the Node tests (`node --test` through `tsx`). Every fixture is a temp dir; nothing under `~/Library` is touched. |
| `make build` | `tsc --noEmit`, then esbuild `src/index.ts` into `server/index.js` (CommonJS, Node 20 target). |
| `make bundle` | Build, then `npm run bundle`: `mcpb validate`, `mcpb pack` into `dist/`, `mcpb info`, then the bundle gate `tests/check_bundle.mjs` (exact file list, size under 2 MB, unpack, and a stdio `tools/list` + `resolve_status` probe of the unpacked copy under temp dirs with the self-install off). |
| `make install` | Bundle, then `open` the `.mcpb`. The install click is yours. |
| `make sign` | Optional self-signed `mcpb sign` plus `mcpb verify`; `cert.pem` and `key.pem` stay out of git and the bundle. |
| `make dev-register` / `make dev-unregister` | Add or remove a `davinci-resolve-lua-mcp-dev` entry in `~/Library/Application Support/Claude/claude_desktop_config.json` that runs `server/index.js` from this checkout with the current Node. The file is backed up first, other keys are kept, mode 0600 is preserved. `scripts/dev-register.mjs` takes `--config`, `--name`, `--server` (another checkout's `server/index.js`, for example a git worktree's), `--env` (a `KEY=VALUE` file whose `RLB_*` lines become the entry's environment; default `.env`), `--dry-run` and `--remove`. |
| `make smoke SMOKE_PROJECT="<name>"` | Build, then drive the real tools against the live bridge exactly as Claude Desktop does: status, latency, prints and errors, project and timeline listings, a scratch timeline with markers, pagination, truncation, a render and its cleanup. `SMOKE_FLAGS=--no-render` skips the render. Output goes to `.out/smoke.log`. |
| `make stop` | Ask the running bridge to exit (`stop_bridge`); relaunch it from the Scripts menu afterwards. |
| `make uninstall-bridge` | Remove exactly `resolve_mcp_bridge.lua` and `claude_diag.lua` from the scripts folder (`RLB_SCRIPTS_DIR` overrides the default). |
| `make lint-lua` | Check that the generated API types match the installed `.pyi`, then run `lua-language-server --check` over the workspace, failing on any diagnostic under `bridge/` or `tests/`. |
| `make inspect` | Build, then `tools/list` through the MCP Inspector CLI. The Inspector runs the server with the production paths, so this performs the real self-install. |
| `make gen-types`, `make clean` | Regenerate `types/resolve_host.d.lua` from the shipped `.pyi`; remove `server/`, `dist/` and `.out/`. |

The developer loop: `make dev-register` once, then `make build` and restart Claude Desktop after each change, with no repack. The dev entry and the installed extension can run side by side: the request-slot lock is taken per request and released at once, so an idle server never blocks the other. They answer to the same tool names, though, so disable one in Claude Desktop while testing the other. [CONTRIBUTING.md](CONTRIBUTING.md) has the branch and release flow.

Releases: pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`, which runs the Node gates and `make bundle` on the tagged commit, attests the bundle's build provenance, then publishes an immutable GitHub Release with the bundle attached and its SHA-256 in the notes; an annotated tag's message becomes the notes' introduction. A second job publishes the release to the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.saadk408/davinci-resolve-lua-mcp`, with the hash of the file the release serves. Verify a downloaded bundle with `gh attestation verify davinci-resolve-lua-mcp.mcpb -R saadk408/davinci-resolve-lua-mcp`. The tests workflow also runs the Node gates and the bundle gate on a Windows runner.

> [!NOTE]
> `make smoke` creates and deletes a timeline named `bridge-smoke`, adds and deletes markers on it, and sets the project's render target directory and file name. `SMOKE_PROJECT` must be the name of the project that is open in Resolve, and it should be a scratch project, never a real edit. The run refuses to proceed when the names differ.

Layout:

- `bridge/resolve_mcp_bridge.lua`: the in-Resolve loop, one dependency-free file under 630 lines.
- `src/`: the TypeScript server. `server.ts` holds the 49 tools (`serverColor.ts` the Phase 5 color-grading ones, `serverTitles.ts` the Phase 6 Fusion-title/logo/lower-third ones, `serverBookends.ts` the Phase 6 intro/outro one, `serverFusionTemplate.ts` the Phase 6 external-Fusion-comp-import one, `serverEndCard.ts` the Phase 6 end-card one, `serverSupport.ts` the result/schema helpers they share), `lua.ts` every Lua snippet and the one string-escaping helper (`lua/color.ts` the Phase 5 snippets, `lua/titles.ts` the Phase 6 text-title snippets, `lua/logo.ts` the Phase 6 image-placement snippet, split out of `lua/titles.ts` once it grew past its own line cap, `lua/bookends.ts` the Phase 6 intro/outro ripple-shift snippet, `lua/fusionTemplate.ts` the Phase 6 external-Fusion-comp-import snippet, `lua/endCard.ts` the Phase 6 end-card snippet, `lua/reframe.ts` the Phase 4 `make_vertical_variant` snippet), `protocol.ts` the request slot and lock, `channel.ts` the `rlb_channel.otio` reader, `bridgeInstall.ts` the self-install.
- `scripts/claude_diag.lua`: the sandbox diagnostic, also shipped in the bundle.
- `tests/`: the Node suite; `tests/lua/`: the `fuscript` checks.
- `docs/`: the Windows measurement checklist (`windows.md`) and the README's screenshots (`images/`).

## Acknowledgments

This project builds on the work of:

- [AutoSubs](https://github.com/tmoroney/auto-subs) - Lua bridge over Fusion preferences on free 21.1, the channel this project adopted
- [samuelgursky/davinci-resolve-mcp](https://github.com/samuelgursky/davinci-resolve-mcp) - MCP server for DaVinci Resolve Studio through the Python scripting API

DaVinci Resolve is a trademark of Blackmagic Design Pty Ltd. This project is not affiliated with or endorsed by Blackmagic Design.
