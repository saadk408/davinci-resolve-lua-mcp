// Everything that turns tool inputs into Lua source: the one string-escaping helper, the request
// file template, and the Lua snippet behind each purpose-built tool. Tool inputs are untrusted
// even though Claude sends them, so every embedded value passes through luaString()/luaInt().
//
// API calls below use the signatures in DaVinciResolveScript.pyi, Blackmagic's shipped
// reference; lists are iterated with `for i = 1, #list`, dicts are read by
// key, every boolean the API returns is checked, and expected failures are returned as
// `{ ok = false, error = "..." }` so the server can turn them into an isError result.
//
// The Phase 5 color-grading snippets live in ./lua/color.ts, split out to keep this file under
// its self-imposed line cap (CLAUDE.md); re-exported here so every other caller still imports
// everything Lua-related from this one file.
export {
  applyCdlSnippet,
  applyLookSnippet,
  applyLutSnippet,
  copyGradeSnippet,
  type GradeVersionAction,
  manageGradeVersionsSnippet,
  resetGradesSnippet,
} from './lua/color.js';
import {
  applyCdlSnippet,
  applyLookSnippet,
  applyLutSnippet,
  copyGradeSnippet,
  manageGradeVersionsSnippet,
  resetGradesSnippet,
} from './lua/color.js';
// Phase 6 (Fusion titles, lower thirds): same split-by-domain pattern, from the start this time.
export { addLowerThirdSnippet, addTitleSnippet } from './lua/titles.js';
import { addLowerThirdSnippet, addTitleSnippet } from './lua/titles.js';
// add_logo was split into its own file once add_lower_third pushed lua/titles.ts over its cap.
export { addLogoSnippet, type LogoCorner } from './lua/logo.js';
import { addLogoSnippet } from './lua/logo.js';
// add_intro_outro is a new domain from the start: whole-timeline ripple-shifting, unrelated to titles/logo.
export { addIntroOutroSnippet, type BookendPlacement } from './lua/bookends.js';
import { addIntroOutroSnippet } from './lua/bookends.js';
// apply_fusion_template is a new domain from the start: generic external Fusion comp import.
export { applyFusionTemplateSnippet } from './lua/fusionTemplate.js';
import { applyFusionTemplateSnippet } from './lua/fusionTemplate.js';
// add_end_card is a new domain from the start: it reuses add_lower_third's title/compound mechanism
// but places with a plain append rather than the start_frame/duration_frames range dance.
export { addEndCardSnippet } from './lua/endCard.js';
import { addEndCardSnippet } from './lua/endCard.js';
// make_vertical_variant is a new domain from the start: it duplicates+resizes a timeline, unrelated
// to any Phase 6 title/overlay mechanism.
export { makeVerticalVariantSnippet } from './lua/reframe.js';
import { makeVerticalVariantSnippet } from './lua/reframe.js';

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const SESSION_RE = /^(\*|[A-Za-z0-9-]{1,64})$/;

export type RequestOp = 'run' | 'ping' | 'stop';
export const REQUEST_OPS: readonly RequestOp[] = ['run', 'ping', 'stop'];

export const MARKER_COLORS = [
  'Blue', 'Cyan', 'Green', 'Yellow', 'Red', 'Pink', 'Purple', 'Fuchsia',
  'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream',
] as const; // DaVinciResolveScript.pyi line 7, MarkerColor
export type MarkerColor = (typeof MARKER_COLORS)[number];

export const TRACK_TYPES = ['video', 'audio', 'subtitle'] as const; // .pyi line 9, TrackType
export type TrackType = (typeof TRACK_TYPES)[number];

export const CLIP_COLORS = [
  'Orange', 'Apricot', 'Yellow', 'Lime', 'Olive', 'Green', 'Teal', 'Navy',
  'Blue', 'Purple', 'Violet', 'Pink', 'Tan', 'Beige', 'Brown', 'Chocolate',
] as const; // DaVinciResolveScript.pyi line 5, ClipColor
export type ClipColor = (typeof CLIP_COLORS)[number];

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A double-quoted Lua 5.1 string literal for `s`. Backslash, quote, CR, LF and TAB get their
 * mnemonic escapes; every other C0 control byte and DEL become `\ddd` (three decimal digits, the
 * only numeric escape Lua 5.1 has); non-ASCII passes through and the request file is written as
 * UTF-8. A lone surrogate is replaced by U+FFFD before encoding.
 */
export function luaString(s: string): string {
  let out = '"';
  const clean = s.replace(LONE_SURROGATE, '�');
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString().padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

export function luaInt(n: number): string {
  if (!Number.isInteger(n)) throw new Error(`luaInt: not an integer: ${String(n)}`);
  return n.toString();
}

export function luaBool(b: boolean): string {
  return b ? 'true' : 'false';
}

/** A Lua numeric literal for a finite number (integer or decimal, e.g. a frame rate like 23.976). */
export function luaNumber(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`luaNumber: not finite: ${String(n)}`);
  return String(n);
}

/** `{ "a", "b" }` for a list of strings (each through luaString). */
export function luaStringList(items: readonly string[]): string {
  return `{ ${items.map(luaString).join(', ')} }`;
}

/** The smallest long-bracket level (>= 2) whose closing sequence does not occur in `code`. */
export function longBracketLevel(code: string): number {
  let level = 2;
  while (code.includes(`]${'='.repeat(level)}]`)) level += 1;
  return level;
}

/**
 * `[==[\n<code>]==]` with a level `code` cannot close. Lua drops the first newline after the
 * opening bracket, so the emitted newline protects a leading newline in the code itself. Lua also
 * normalises CR/LF pairs inside long strings to LF, which never changes the meaning of Lua code.
 */
export function luaLongBracket(code: string): string {
  const eq = '='.repeat(longBracketLevel(code));
  return `[${eq}[\n${code}]${eq}]`;
}

export interface RequestFields {
  id: string;
  session: string;
  op: RequestOp;
  /** Unix seconds when written. */
  ts: number;
  /** Response cap in KB of JSON, 1..192. */
  maxKb: number;
  code?: string | undefined;
}

/** The Lua chunk text hex-encoded into `next.otio`'s marker (protocol v1). Throws on a field the bridge would reject. */
export function formatRequest(f: RequestFields): string {
  if (!ID_RE.test(f.id)) throw new Error(`request id must match ${ID_RE}: ${JSON.stringify(f.id)}`);
  if (!SESSION_RE.test(f.session)) throw new Error(`session must match ${SESSION_RE}: ${JSON.stringify(f.session)}`);
  if (!REQUEST_OPS.includes(f.op)) throw new Error(`unknown op ${String(f.op)}`);
  if (!Number.isInteger(f.ts) || f.ts < 0) throw new Error(`ts must be a non-negative integer: ${String(f.ts)}`);
  if (!Number.isInteger(f.maxKb) || f.maxKb < 1 || f.maxKb > 192) throw new Error(`max_kb must be 1..192: ${String(f.maxKb)}`);
  if (f.op === 'run' && typeof f.code !== 'string') throw new Error('op "run" needs code');
  if (f.op !== 'run' && f.code !== undefined) throw new Error(`op ${JSON.stringify(f.op)} takes no code`);
  const lines = [
    'return {',
    '  v = 1,',
    `  id = ${luaString(f.id)},`,
    `  session = ${luaString(f.session)},`,
    `  op = ${luaString(f.op)},`,
    `  ts = ${luaInt(f.ts)},`,
    `  max_kb = ${luaInt(f.maxKb)},`,
  ];
  if (f.op === 'run') lines.push(`  code = ${luaLongBracket(f.code as string)},`);
  lines.push('}', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Lua snippets behind the purpose-built tools. Each returns a table with `ok`.

export const PRELUDE = `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local project = pm:GetCurrentProject()
if not project then return { ok = false, error = "no project is open in Resolve: open one in Resolve or call open_project" } end
local function n(x) return tonumber(x) end
`;

export const NEED_TIMELINE = `local tl = project:GetCurrentTimeline()
if not tl then return { ok = false, error = "no current timeline: open one in Resolve or call set_current_timeline" } end
`;

/**
 * Walks `segments` (a Lua list of bin names already in scope) from the root folder, leaving
 * `folder` and `bin_path` set, or returning an early `{ ok = false, ... }` if a segment is
 * missing. Requires `local mp = project:GetMediaPool()` set beforehand.
 */
const BIN_WALK = `local folder = mp and mp:GetRootFolder()
if not folder then return { ok = false, error = "GetRootFolder returned nil" } end
local bin_path = ""
for s = 1, #segments do
  local subs = folder:GetSubFolderList() or {}
  local found, names = nil, {}
  for i = 1, #subs do
    local nm = subs[i]:GetName()
    names[#names + 1] = nm
    if nm == segments[s] and not found then found = subs[i] end
  end
  if not found then
    return { ok = false, error = "bin not found: " .. bin_path .. "/" .. segments[s], resolved_path = (bin_path == "" and "/" or bin_path),
      available_bins = names }
  end
  folder = found
  bin_path = bin_path .. "/" .. segments[s]
end
`;

/** `{ { unique_id = "x", start_frame = 10, end_frame = 59 }, ... }` for append_clips. */
function luaClipSpecList(clips: readonly { uniqueId: string; startFrame?: number; endFrame?: number }[]): string {
  const items = clips.map((c) => {
    const parts = [`unique_id = ${luaString(c.uniqueId)}`];
    if (c.startFrame !== undefined) parts.push(`start_frame = ${luaNumber(c.startFrame)}`);
    if (c.endFrame !== undefined) parts.push(`end_frame = ${luaNumber(c.endFrame)}`);
    return `{ ${parts.join(', ')} }`;
  });
  return `{ ${items.join(', ')} }`;
}

/** resolve_status: product, version, edition, page and project name; no project required. */
export function statusSnippet(): string {
  return `local r = { ok = true, product = resolve:GetProductName(), version = resolve:GetVersionString(),
  is_studio = resolve:IsStudio(), current_page = resolve:GetCurrentPage() }
local pm = resolve:GetProjectManager()
local project = pm and pm:GetCurrentProject()
if project then r.project = project:GetName() end
return r
`;
}

export function projectInfoSnippet(): string {
  return `${PRELUDE}local s = project:GetSettings() or {}
local mp = project:GetMediaPool()
local root = mp and mp:GetRootFolder()
local cur = mp and mp:GetCurrentFolder()
local db = pm:GetCurrentDatabase() or {}
local r = {
  ok = true,
  name = project:GetName(),
  unique_id = project:GetUniqueId(),
  current_page = resolve:GetCurrentPage(),
  database = { DbType = db.DbType, DbName = db.DbName },
  current_folder = cur and cur:GetName() or nil,
  frame_rate = n(s.timelineFrameRate),
  width = n(s.timelineResolutionWidth),
  height = n(s.timelineResolutionHeight),
  timeline_count = project:GetTimelineCount() or 0,
  root_bin = {
    clips = root and #(root:GetClipList() or {}) or 0,
    sub_bins = root and #(root:GetSubFolderList() or {}) or 0,
  },
}
local tl = project:GetCurrentTimeline()
if tl then
  r.current_timeline = { name = tl:GetName(), unique_id = tl:GetUniqueId(), start_timecode = tl:GetStartTimecode(),
    start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame() }
end
return r
`;
}

export function listProjectsSnippet(): string {
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local names = pm:GetProjectListInCurrentFolder() or {}
local attrs = pm:GetProjectAttributesInCurrentFolder() or {}
local current = pm:GetCurrentProject()
local current_name = current and current:GetName() or nil
local projects = {}
for i = 1, #names do
  local a = attrs[names[i]] or {}
  projects[#projects + 1] = { name = names[i], last_modified = a.lastModifiedDate, created = a.creationDate,
    notes = a.notes, collaboration = a.liveCollaborationMode, is_current = (names[i] == current_name) }
end
return { ok = true, folder = pm:GetCurrentFolder(), current = current_name, projects = projects }
`;
}

export function listTimelinesSnippet(): string {
  return `${PRELUDE}local count = project:GetTimelineCount() or 0
local cur = project:GetCurrentTimeline()
local cur_id = cur and cur:GetUniqueId() or nil
local timelines = {}
for i = 1, count do
  local tl = project:GetTimelineByIndex(i)
  if tl then
    local id = tl:GetUniqueId()
    timelines[#timelines + 1] = { index = i, name = tl:GetName(), unique_id = id,
      start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame(),
      video_tracks = tl:GetTrackCount("video"), audio_tracks = tl:GetTrackCount("audio"),
      subtitle_tracks = tl:GetTrackCount("subtitle"), is_current = (id == cur_id) }
  end
end
return { ok = true, current_unique_id = cur_id, timeline_count = count, timelines = timelines }
`;
}

export function listClipsSnippet(segments: readonly string[], offset: number, limit: number): string {
  return `${PRELUDE}local mp = project:GetMediaPool()
local folder = mp and mp:GetRootFolder()
if not folder then return { ok = false, error = "GetRootFolder returned nil" } end
local segments = ${luaStringList(segments)}
local bin_path = ""
for s = 1, #segments do
  local subs = folder:GetSubFolderList() or {}
  local found, names = nil, {}
  for i = 1, #subs do
    local nm = subs[i]:GetName()
    names[#names + 1] = nm
    if nm == segments[s] and not found then found = subs[i] end
  end
  if not found then
    return { ok = false, error = "bin not found: " .. bin_path .. "/" .. segments[s], resolved_path = (bin_path == "" and "/" or bin_path),
      available_bins = names }
  end
  folder = found
  bin_path = bin_path .. "/" .. segments[s]
end
local clips = folder:GetClipList() or {}
local total = #clips
local offset, limit = ${luaInt(offset)}, ${luaInt(limit)}
local out = {}
for i = offset + 1, math.min(total, offset + limit) do
  local c = clips[i]
  local p = c:GetClipProperty() or {}
  out[#out + 1] = { name = p["Clip Name"] or c:GetName(), unique_id = c:GetUniqueId(), file_path = p["File Path"],
    duration = p["Duration"], fps = n(p["FPS"]), resolution = p["Resolution"], type = p["Type"],
    frames = n(p["Frames"]), clip_color = p["Clip Color"] }
end
return { ok = true, bin_path = (bin_path == "" and "/" or bin_path), bin_unique_id = folder:GetUniqueId(),
  total = total, offset = offset, limit = limit, truncated = (offset + #out) < total, clips = out }
`;
}

export function timelineItemsSnippet(trackType: TrackType, index: number, offset: number, limit: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local track_type, index = ${luaString(trackType)}, ${luaInt(index)}
local track_count = tl:GetTrackCount(track_type) or 0
if index > track_count then
  return { ok = false, error = "track " .. track_type .. " " .. index .. " does not exist: the timeline has " .. track_count .. " " .. track_type .. " track(s)",
    track_count = track_count }
end
local items = tl:GetItemListInTrack(track_type, index) or {}
local total = #items
local offset, limit = ${luaInt(offset)}, ${luaInt(limit)}
local out = {}
for i = offset + 1, math.min(total, offset + limit) do
  local it = items[i]
  local rec = { name = it:GetName(), unique_id = it:GetUniqueId(), type = it:GetType(), start = it:GetStart(),
    ["end"] = it:GetEnd(), duration = it:GetDuration(), source_start_frame = it:GetSourceStartFrame(),
    source_end_frame = it:GetSourceEndFrame(), enabled = it:GetClipEnabled() }
  local okm, mpi = pcall(function() return it:GetMediaPoolItem() end)
  if okm and mpi then
    local p = mpi:GetClipProperty() or {}
    rec.file_path = p["File Path"]
    rec.media_pool_item_id = mpi:GetUniqueId()
  end
  out[#out + 1] = rec
end
return { ok = true, timeline = tl:GetName(), timeline_unique_id = tl:GetUniqueId(), track_type = track_type,
  track_index = index, track_name = tl:GetTrackName(track_type, index), track_count = track_count, total = total,
  offset = offset, limit = limit, truncated = (offset + #out) < total, items = out }
`;
}

export function addMarkerSnippet(frame: number, color: MarkerColor, name: string, note: string, duration: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local frame = ${luaInt(frame)}
local ok = tl:AddMarker(frame, ${luaString(color)}, ${luaString(name)}, ${luaString(note)}, ${luaInt(duration)})
if not ok then
  return { ok = false, error = "AddMarker returned false: the frame is occupied by another marker or lies outside the timeline (frames are relative to the timeline start)",
    frame = frame }
end
local markers = tl:GetMarkers() or {}
return { ok = true, timeline = tl:GetName(), timeline_unique_id = tl:GetUniqueId(), frame = frame, marker = markers[frame] }
`;
}

export function deleteMarkersSnippet(color: MarkerColor | 'All'): string {
  return `${PRELUDE}${NEED_TIMELINE}local color = ${luaString(color)}
local function count_markers()
  local t = tl:GetMarkers() or {}
  local total, matching = 0, 0
  for _, m in pairs(t) do
    if type(m) == "table" then
      total = total + 1
      if color == "All" or m.color == color then matching = matching + 1 end
    end
  end
  return total, matching
end
local before_total, matching = count_markers()
local ok = tl:DeleteMarkersByColor(color)
if not ok then return { ok = false, error = "DeleteMarkersByColor returned false", color = color, matching = matching } end
local after_total = count_markers()
return { ok = true, timeline = tl:GetName(), color = color, deleted = before_total - after_total, remaining = after_total }
`;
}

export function setCurrentTimelineSnippet(name: string): string {
  return `${PRELUDE}local name = ${luaString(name)}
local count = project:GetTimelineCount() or 0
local known = {}
for i = 1, count do
  local tl = project:GetTimelineByIndex(i)
  if tl then
    local nm = tl:GetName()
    known[#known + 1] = nm
    if nm == name then
      if not project:SetCurrentTimeline(tl) then return { ok = false, error = "SetCurrentTimeline returned false for " .. nm } end
      return { ok = true, name = nm, unique_id = tl:GetUniqueId(), index = i }
    end
  end
end
return { ok = false, error = "unknown timeline: " .. name, known_timelines = known }
`;
}

export function openProjectSnippet(name: string, saveCurrent: boolean): string {
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local name = ${luaString(name)}
local names = pm:GetProjectListInCurrentFolder() or {}
local found = false
for i = 1, #names do if names[i] == name then found = true end end
if not found then return { ok = false, error = "unknown project: " .. name, folder = pm:GetCurrentFolder(), known_projects = names } end
local current = pm:GetCurrentProject()
local previous = current and current:GetName() or nil
if previous == name then
  return { ok = true, name = previous, unique_id = current:GetUniqueId(), already_open = true, saved_previous = false }
end
local saved = false
if current and ${luaBool(saveCurrent)} then
  if not pm:SaveProject() then
    return { ok = false, error = "SaveProject returned false: save the current project in Resolve, or call again with save_current=false" }
  end
  saved = true
end
local p = pm:LoadProject(name)
if not p then return { ok = false, error = "LoadProject returned nil for " .. name, previous = previous, saved_previous = saved } end
return { ok = true, name = p:GetName(), unique_id = p:GetUniqueId(), previous = previous, saved_previous = saved, already_open = false }
`;
}

export function renderSnippet(preset: string | undefined, outputDir: string, filename: string): string {
  const presetBlock = preset === undefined ? '' : `local preset = ${luaString(preset)}
local presets = project:GetRenderPresetList() or {}
local found = false
for i = 1, #presets do if presets[i] == preset then found = true end end
if not found then return { ok = false, error = "unknown render preset: " .. preset, presets = presets } end
if not project:LoadRenderPreset(preset) then return { ok = false, error = "LoadRenderPreset returned false for " .. preset } end
`;
  return `${PRELUDE}${NEED_TIMELINE}${presetBlock}if not project:SetRenderSettings({ TargetDir = ${luaString(outputDir)}, CustomName = ${luaString(filename)} }) then
  return { ok = false, error = "SetRenderSettings returned false: Resolve rejected TargetDir or CustomName" }
end
local job_id = project:AddRenderJob()
if type(job_id) ~= "string" or #job_id == 0 then
  return { ok = false, error = "AddRenderJob returned no job id: check that the Deliver page has a valid render setup for this timeline" }
end
if not project:StartRendering({ job_id }, false) then
  return { ok = false, error = "StartRendering returned false; the job stays queued", job_id = job_id }
end
local jobs = project:GetRenderJobList() or {}
local job = nil
for i = 1, #jobs do if jobs[i].JobId == job_id then job = jobs[i] end end
return { ok = true, timeline = tl:GetName(), job_id = job_id, job = job,
  format_codec = project:GetCurrentRenderFormatAndCodec(), rendering_in_progress = project:IsRenderingInProgress() }
`;
}

export function renderStatusSnippet(jobId: string): string {
  return `${PRELUDE}local job_id = ${luaString(jobId)}
local st = project:GetRenderJobStatus(job_id)
if type(st) ~= "table" or st.JobStatus == nil then
  local jobs = project:GetRenderJobList() or {}
  local ids = {}
  for i = 1, #jobs do ids[#ids + 1] = jobs[i].JobId end
  return { ok = false, error = "unknown render job: " .. job_id, known_job_ids = ids }
end
return { ok = true, job_id = job_id, status = st, rendering_in_progress = project:IsRenderingInProgress() }
`;
}

/** backup_project: ProjectManager:ExportProject to a timestamped .drp under outputDir. */
export function backupProjectSnippet(outputDir: string): string {
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local project = pm:GetCurrentProject()
if not project then return { ok = false, error = "no project is open in Resolve: open one in Resolve or call open_project" } end
local name = project:GetName()
local safe_name = (name:gsub("[^%w%-%._ ]", "_"))
local stamp = os.date("!%Y%m%dT%H%M%SZ")
local file_path = ${luaString(outputDir)} .. "/" .. safe_name .. "_" .. stamp .. ".drp"
local saved = pm:ExportProject(name, file_path, true)
if not saved then
  return { ok = false, error = "ExportProject returned false for " .. file_path .. ": check the output directory is writable", project = name, file_path = file_path }
end
return { ok = true, project = name, file_path = file_path, with_stills_and_luts = true }
`;
}

/** duplicate_timeline: Timeline:DuplicateTimeline under a new name. */
export function duplicateTimelineSnippet(newName: string): string {
  return `${PRELUDE}${NEED_TIMELINE}local new_name = ${luaString(newName)}
local source_name = tl:GetName()
local dup = tl:DuplicateTimeline(new_name)
if not dup then
  return { ok = false, error = "DuplicateTimeline returned nil: the name may already be used by another timeline, be empty, or contain invalid characters",
    source = source_name, requested_name = new_name }
end
local cur = project:GetCurrentTimeline()
local became_current = (cur ~= nil) and (cur:GetUniqueId() == dup:GetUniqueId())
return { ok = true, source = source_name, name = dup:GetName(), unique_id = dup:GetUniqueId(), became_current = became_current }
`;
}

export interface ImportTimelineFileOptions {
  timelineName?: string | undefined;
  importSourceClips: boolean;
  sourceClipsPath?: string | undefined;
}

/**
 * import_timeline_file: MediaPool:ImportTimelineFromFile (measured working on a minimal, hand-
 * written .otio in docs/api-inventory.md Q2/CLAUDE.md "What this is"; richness beyond a marker-only
 * document is not measured here). setProjectSettings is always false so a foreign file never
 * silently changes the open project's settings (use set_timeline_format for that, deliberately).
 * Walks every track afterward to report which items have a linked MediaPoolItem vs. which do not
 * (GetMediaPoolItem(), called through pcall since it can throw on some item types). dry_run deletes
 * the imported timeline again (MediaPool:DeleteTimelines) and restores the previously current
 * timeline before returning, so nothing persists; otherwise the import is left in place, current.
 */
export function importTimelineFileSnippet(filePath: string, options: ImportTimelineFileOptions, dryRun: boolean): string {
  const fields: string[] = [];
  if (options.timelineName !== undefined) fields.push(`timelineName = ${luaString(options.timelineName)}`);
  fields.push(`importSourceClips = ${luaBool(options.importSourceClips)}`);
  fields.push('setProjectSettings = false');
  if (options.sourceClipsPath !== undefined) fields.push(`sourceClipsPath = ${luaString(options.sourceClipsPath)}`);
  return `${PRELUDE}local mp = project:GetMediaPool()
if not mp then return { ok = false, error = "GetMediaPool returned nil" } end
local file_path = ${luaString(filePath)}
local prev_tl = project:GetCurrentTimeline()
local tl = mp:ImportTimelineFromFile(file_path, { ${fields.join(', ')} })
if not tl then
  return { ok = false, error = "ImportTimelineFromFile returned nil: the file may not exist, be unreadable, or be an unsupported/invalid OTIO or FCPXML document", file_path = file_path }
end
local cur = project:GetCurrentTimeline()
local became_current = (cur ~= nil) and (cur:GetUniqueId() == tl:GetUniqueId())
local track_types = { "video", "audio", "subtitle" }
local linked, missing = {}, {}
for t = 1, #track_types do
  local tt = track_types[t]
  local track_count = tl:GetTrackCount(tt) or 0
  for idx = 1, track_count do
    local items = tl:GetItemListInTrack(tt, idx) or {}
    for i = 1, #items do
      local okm, mpi = pcall(function() return items[i]:GetMediaPoolItem() end)
      local name = items[i]:GetName()
      if okm and mpi then linked[#linked + 1] = name else missing[#missing + 1] = name end
    end
  end
end
local name, unique_id = tl:GetName(), tl:GetUniqueId()
local dry_run = ${luaBool(dryRun)}
if dry_run then
  mp:DeleteTimelines({ tl })
  if prev_tl then project:SetCurrentTimeline(prev_tl) end
  unique_id = nil
  became_current = false
end
return { ok = true, dry_run = dry_run, name = name, unique_id = unique_id,
  became_current = became_current, file_path = file_path,
  linked_count = #linked, missing_count = #missing, linked = linked, missing = missing }
`;
}

export interface TimelineCustomSettings {
  frameRate?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

/** create_timeline: MediaPool:CreateEmptyTimeline, then an optional TimelineSettings override. */
export function createTimelineSnippet(name: string, settings: TimelineCustomSettings): string {
  const fields: string[] = [];
  if (settings.frameRate !== undefined) fields.push(`timelineFrameRate = ${luaNumber(settings.frameRate)}`);
  if (settings.width !== undefined) fields.push(`timelineResolutionWidth = ${luaString(String(settings.width))}`);
  if (settings.height !== undefined) fields.push(`timelineResolutionHeight = ${luaString(String(settings.height))}`);
  const settingsBlock =
    fields.length === 0
      ? ''
      : `local applied = tl:SetSettings({ useCustomSettings = "1", ${fields.join(', ')} })
settings_applied = applied
if not applied then settings_error = "SetSettings returned false: the project may reject this frame rate or resolution" end
`;
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local project = pm:GetCurrentProject()
if not project then return { ok = false, error = "no project is open in Resolve: open one in Resolve or call open_project" } end
local mp = project:GetMediaPool()
if not mp then return { ok = false, error = "GetMediaPool returned nil" } end
local name = ${luaString(name)}
local tl = mp:CreateEmptyTimeline(name)
if not tl then
  return { ok = false, error = "CreateEmptyTimeline returned nil: the name may be empty, already used by another timeline, or contain invalid characters",
    requested_name = name }
end
local settings_applied, settings_error = nil, nil
${settingsBlock}local cur = project:GetCurrentTimeline()
local became_current = (cur ~= nil) and (cur:GetUniqueId() == tl:GetUniqueId())
return { ok = true, name = tl:GetName(), unique_id = tl:GetUniqueId(), became_current = became_current,
  settings_applied = settings_applied, settings_error = settings_error }
`;
}

const TIMELINE_SETTINGS_KEYS = [
  'timelineFrameRate', 'timelineResolutionWidth', 'timelineResolutionHeight',
  'timelineOutputResolutionWidth', 'timelineOutputResolutionHeight', 'timelinePlaybackFrameRate',
  'useCustomSettings', 'colorScienceMode', 'colorSpaceTimeline', 'colorSpaceTimelineGamma',
  'colorSpaceOutput', 'colorSpaceOutputGamma',
] as const; // DaVinciResolveScript.pyi: ProjectSettings (line 656) and TimelineSettings (line 1455)

/** get_timeline_settings: the project's and the current timeline's settings, side by side, for the keys that matter for montage (fps, resolution, colour). */
export function timelineSettingsSnippet(): string {
  return `${PRELUDE}${NEED_TIMELINE}local ps = project:GetSettings() or {}
local ts = tl:GetSettings() or {}
local keys = ${luaStringList(TIMELINE_SETTINGS_KEYS)}
local function pick(t)
  local out = {}
  for i = 1, #keys do
    local k = keys[i]
    if t[k] ~= nil then out[k] = t[k] end
  end
  return out
end
return { ok = true, timeline = tl:GetName(), timeline_unique_id = tl:GetUniqueId(),
  project_settings = pick(ps), timeline_settings = pick(ts) }
`;
}

/**
 * set_timeline_format: Timeline:SetSettings({ useCustomSettings = "1", ... }) on the current
 * timeline (the same call create_timeline makes at creation time, reused here to change an
 * existing one); returns the timeline's settings before and after. Measured in create_timeline's
 * own probe: Resolve can refuse a frame rate/resolution it does not accept for the project
 * (SetSettings returns false, not an exception), so the caller must check settings_applied.
 */
export function setTimelineFormatSnippet(settings: TimelineCustomSettings): string {
  const fields: string[] = [];
  if (settings.frameRate !== undefined) fields.push(`timelineFrameRate = ${luaNumber(settings.frameRate)}`);
  if (settings.width !== undefined) fields.push(`timelineResolutionWidth = ${luaString(String(settings.width))}`);
  if (settings.height !== undefined) fields.push(`timelineResolutionHeight = ${luaString(String(settings.height))}`);
  return `${PRELUDE}${NEED_TIMELINE}local keys = ${luaStringList(TIMELINE_SETTINGS_KEYS)}
local function pick(t)
  local out = {}
  for i = 1, #keys do
    local k = keys[i]
    if t[k] ~= nil then out[k] = t[k] end
  end
  return out
end
local before = pick(tl:GetSettings() or {})
local applied = tl:SetSettings({ useCustomSettings = "1", ${fields.join(', ')} })
if not applied then
  return { ok = false, error = "SetSettings returned false: the project may reject this frame rate or resolution", timeline = tl:GetName(), before = before }
end
local after = pick(tl:GetSettings() or {})
return { ok = true, timeline = tl:GetName(), before = before, after = after }
`;
}

/**
 * capture_frame: exports the current frame as a still image (Project:ExportCurrentFrameAsStill,
 * measured working on .png in docs/api-inventory.md Q1), optionally seeking the current timeline
 * to a given timecode first (Timeline:SetCurrentTimecode). Lets Claude look at a point on the
 * timeline instead of only reading its structure.
 */
export function captureFrameSnippet(outputPath: string, timecode: string | undefined): string {
  const seekBlock =
    timecode !== undefined
      ? `local applied = tl:SetCurrentTimecode(${luaString(timecode)})
if not applied then return { ok = false, error = "SetCurrentTimecode returned false: the timecode is outside the timeline or not in its format (frame rate, drop-frame)" } end
r.seek_applied = true
`
      : '';
  return `${PRELUDE}${NEED_TIMELINE}local r = { ok = true, timeline = tl:GetName() }
${seekBlock}r.timecode = tl:GetCurrentTimecode()
local wrote = project:ExportCurrentFrameAsStill(${luaString(outputPath)})
if not wrote then return { ok = false, error = "ExportCurrentFrameAsStill returned false: try a .png path (the only extension measured working) in a writable, existing directory" } end
r.file_path = ${luaString(outputPath)}
return r
`;
}

/**
 * create_bin: finds or creates a sub-bin under a bin path (MediaPool:AddSubFolder). Idempotent by
 * name: an existing sub-bin with the same name under the same parent is returned, not duplicated
 * (CLAUDE.md notes AddSubFolder itself allows duplicate names and makes the new one current).
 */
export function createBinSnippet(name: string, segments: readonly string[]): string {
  return `${PRELUDE}local mp = project:GetMediaPool()
local segments = ${luaStringList(segments)}
${BIN_WALK}local prev_folder = mp:GetCurrentFolder()
local name = ${luaString(name)}
local existing, subs = nil, folder:GetSubFolderList() or {}
for i = 1, #subs do
  if subs[i]:GetName() == name then existing = subs[i]; break end
end
local bin, created
if existing then
  bin, created = existing, false
else
  bin = mp:AddSubFolder(folder, name)
  created = bin ~= nil
end
if not bin then return { ok = false, error = "AddSubFolder returned nil for " .. name } end
if prev_folder then mp:SetCurrentFolder(prev_folder) end
return { ok = true, name = bin:GetName(), parent_bin_path = (bin_path == "" and "/" or bin_path),
  bin_path = (bin_path == "" and "/" or bin_path) .. "/" .. bin:GetName(), unique_id = bin:GetUniqueId(), created = created }
`;
}

export type FindClipMode = 'filename' | 'start_tc';

/**
 * find_clip: recursively walks every Media Pool bin from the root (MediaPoolItem:GetClipProperty),
 * matching either a case-insensitive, plain-text substring of File Name/Clip Name ("filename") or
 * an exact Start TC string ("start_tc", e.g. "01:00:00:00"). There is no bulk/recursive clip search
 * in the .pyi, so this walks GetSubFolderList() itself rather than requiring the caller to page
 * through list_media_pool_clips one bin at a time.
 */
export function findClipSnippet(query: string, mode: FindClipMode, limit: number): string {
  const matchExpr =
    mode === 'filename'
      ? `local fname = string.lower(p["File Name"] or p["Clip Name"] or c:GetName() or "")
    if string.find(fname, query, 1, true) then matched = true end`
      : `if p["Start TC"] == query_raw then matched = true end`;
  return `${PRELUDE}local mp = project:GetMediaPool()
local root = mp and mp:GetRootFolder()
if not root then return { ok = false, error = "GetRootFolder returned nil" } end
local query_raw = ${luaString(query)}
local query = string.lower(query_raw)
local matches = {}
local function walk(folder, bin_path)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    local c = clips[i]
    local p = c:GetClipProperty() or {}
    local matched = false
    ${matchExpr}
    if matched then
      matches[#matches + 1] = { name = p["Clip Name"] or c:GetName(), unique_id = c:GetUniqueId(),
        file_path = p["File Path"], file_name = p["File Name"], start_tc = p["Start TC"],
        duration = p["Duration"], fps = n(p["FPS"]), resolution = p["Resolution"], type = p["Type"],
        frames = n(p["Frames"]), clip_color = p["Clip Color"], bin_path = bin_path }
    end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    walk(subs[i], bin_path .. "/" .. subs[i]:GetName())
  end
end
walk(root, "")
local total = #matches
local limit = ${luaInt(limit)}
local out = {}
for i = 1, math.min(total, limit) do out[i] = matches[i] end
return { ok = true, query = query_raw, mode = ${luaString(mode)}, total = total, limit = limit, truncated = total > limit, clips = out }
`;
}

/**
 * import_media: MediaPool:ImportMedia into a bin path. Measured live (docs/api-inventory.md,
 * Phase 4): this build returns nil for the .pyi's documented ImportClipInfo dict form
 * ({ FilePath = path }) and only works with a plain list of path strings, so that is what this
 * sends; ImportClipInfo (and its StartIndex/EndIndex for image sequences) is unusable here.
 */
export function importMediaSnippet(filePaths: readonly string[], segments: readonly string[]): string {
  return `${PRELUDE}local mp = project:GetMediaPool()
local segments = ${luaStringList(segments)}
${BIN_WALK}local prev_folder = mp:GetCurrentFolder()
mp:SetCurrentFolder(folder)
local paths = ${luaStringList(filePaths)}
local items = mp:ImportMedia(paths) or {}
if prev_folder then mp:SetCurrentFolder(prev_folder) end
local out = {}
for i = 1, #items do
  local p = items[i]:GetClipProperty() or {}
  out[#out + 1] = { name = p["Clip Name"] or items[i]:GetName(), unique_id = items[i]:GetUniqueId(), file_path = p["File Path"],
    type = p["Type"], fps = n(p["FPS"]), resolution = p["Resolution"] }
end
return { ok = true, bin_path = (bin_path == "" and "/" or bin_path), requested = #paths, imported_count = #out, imported = out }
`;
}

/**
 * append_clips: MediaPool:AppendToTimeline onto one existing video track of the current timeline,
 * by MediaPoolItem unique_id (searched recursively, since a clip can be filed in any bin).
 * Measured live (docs/api-inventory.md, Phase 4): startFrame/endFrame are honoured exactly
 * (GetLeftOffset/GetRightOffset/GetDuration match the requested source range), but recordFrame
 * gave inconsistent results across otherwise-identical calls, so it is never sent: every clip is
 * appended after whatever is already on the target track, which is what "append" means here.
 */
export function appendClipsSnippet(clips: readonly { uniqueId: string; startFrame?: number; endFrame?: number }[], trackIndex: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local track_index = ${luaInt(trackIndex)}
local track_count = tl:GetTrackCount("video") or 0
if track_index > track_count then
  return { ok = false, error = "video track " .. track_index .. " does not exist: the timeline has " .. track_count .. " video track(s)",
    track_count = track_count }
end
local mp = project:GetMediaPool()
local wanted = ${luaClipSpecList(clips)}
local function find_item(folder, id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_item(subs[i], id)
    if found then return found end
  end
  return nil
end
local clip_infos, missing = {}, {}
for i = 1, #wanted do
  local w = wanted[i]
  local item = find_item(mp:GetRootFolder(), w.unique_id)
  if not item then
    missing[#missing + 1] = w.unique_id
  else
    local info = { mediaPoolItem = item, trackIndex = track_index }
    if w.start_frame ~= nil then info.startFrame = w.start_frame end
    if w.end_frame ~= nil then info.endFrame = w.end_frame end
    clip_infos[#clip_infos + 1] = info
  end
end
if #missing > 0 then
  return { ok = false, error = "media pool item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local added = mp:AppendToTimeline(clip_infos) or {}
if #added == 0 then
  return { ok = false, error = "AppendToTimeline returned no items: check that every clip supports video and that start_frame/end_frame are within its source range" }
end
local out = {}
for i = 1, #added do
  out[#out + 1] = { name = added[i]:GetName(), start = added[i]:GetStart(), ["end"] = added[i]:GetEnd(), duration = added[i]:GetDuration() }
end
return { ok = true, timeline = tl:GetName(), track_index = track_index, requested = #clip_infos, appended = #out, items = out }
`;
}

/**
 * A closure, `find_timeline_item(id)`, that searches every track of every type (video, audio,
 * subtitle) of the current timeline for a TimelineItem by unique_id. Requires `tl` in scope
 * (NEED_TIMELINE).
 */
export const FIND_TIMELINE_ITEM = `local function find_timeline_item(id)
  local track_types = { "video", "audio", "subtitle" }
  for t = 1, #track_types do
    local tt = track_types[t]
    local track_count = tl:GetTrackCount(tt) or 0
    for idx = 1, track_count do
      local items = tl:GetItemListInTrack(tt, idx) or {}
      for i = 1, #items do
        if items[i]:GetUniqueId() == id then return items[i] end
      end
    end
  end
  return nil
end
`;

/**
 * trim_timeline_item: TimelineItem:SetStart/SetEnd to a new absolute timeline frame. Measured
 * live (docs/api-inventory.md, Phase 4): works the same way on a generator item and a
 * media-backed one (Resolve recomputes GetLeftOffset/GetRightOffset for the latter); an invalid
 * request (e.g. a start past the current end) returns false and changes nothing, never throws.
 * Per the .pyi, extending past an adjacent item on the same track overwrites it.
 */
export function trimTimelineItemSnippet(uniqueId: string, startFrame: number | undefined, endFrame: number | undefined): string {
  const setStart =
    startFrame === undefined
      ? ''
      : `if not item:SetStart(${luaNumber(startFrame)}) then
  return { ok = false, error = "SetStart returned false: the requested start frame is invalid for this item (e.g. past its current end)",
    unique_id = wanted_id, before = before, start = item:GetStart(), ["end"] = item:GetEnd() }
end
`;
  const setEnd =
    endFrame === undefined
      ? ''
      : `if not item:SetEnd(${luaNumber(endFrame)}) then
  return { ok = false, error = "SetEnd returned false: the requested end frame is invalid for this item (e.g. before its current start)",
    unique_id = wanted_id, before = before, start = item:GetStart(), ["end"] = item:GetEnd() }
end
`;
  return `${PRELUDE}${NEED_TIMELINE}local wanted_id = ${luaString(uniqueId)}
${FIND_TIMELINE_ITEM}local item = find_timeline_item(wanted_id)
if not item then return { ok = false, error = "timeline item not found by unique_id: " .. wanted_id } end
local before = { start = item:GetStart(), ["end"] = item:GetEnd(), duration = item:GetDuration() }
${setStart}${setEnd}return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, name = item:GetName(),
  before = before, start = item:GetStart(), ["end"] = item:GetEnd(), duration = item:GetDuration() }
`;
}

/**
 * resolve.COMPOSITE_* globals (.pyi line 1909+ declares the names only, as a bare float-typed
 * TypeAlias with no values). Measured live (docs/api-inventory.md, Phase 4) by reading every
 * global the .pyi lists: 12 of the 32 resolved to a number on this build, the rest (e.g.
 * COMPOSITE_COLOR_DODGE, COMPOSITE_SATURATE) returned nil. Only the ones a caller is likely to
 * want are exposed here; add more by re-running the same probe if a future tool needs one.
 */
export const COMPOSITE_MODES = {
  Normal: 0, Add: 1, Subtract: 2, Multiply: 4, Screen: 5, Overlay: 6,
  HardLight: 7, SoftLight: 8, Darken: 9, Lighten: 10, Exclusion: 13, Hue: 14,
} as const;
export type CompositeModeName = keyof typeof COMPOSITE_MODES;

/**
 * resolve.SCALE_* globals (.pyi line 78, TimelineItemProperties.Scaling). Measured live
 * (docs/api-inventory.md, Phase 4): all five resolve, unlike COMPOSITE_*. SCALE_CROP fills the
 * frame and crops overflow (used by set_cinematic_crop's native mode so a narrowed timeline does
 * not letterbox each clip); SCALE_FIT letterboxes/pillarboxes, SCALE_FILL and SCALE_STRETCH distort
 * to fill, SCALE_USE_PROJECT defers to the project default.
 */
export const SCALE_MODES = { UseProject: 0, Crop: 1, Fit: 2, Fill: 3, Stretch: 4 } as const;
export type ScalingModeName = keyof typeof SCALE_MODES;

/** resolve.KEYFRAME_MODE_* globals (.pyi line 12-13). Measured live (docs/api-inventory.md, Phase 5): all three resolve. Used by apply_look's keyframe_mode. */
export const KEYFRAME_MODES = { ALL: 0, COLOR: 1, SIZING: 2 } as const;
export type KeyframeModeName = keyof typeof KEYFRAME_MODES;

/**
 * set_clip_properties input, in the TS-side camelCase this file uses internally (the tool's own
 * input is snake_case; server.ts maps one to the other). Limited to the subset of
 * TimelineItemProperties (.pyi line 1348) measured live (docs/api-inventory.md, Phase 4): Transform,
 * Crop, Opacity/CompositeEnabled/CompositeMode/Scaling on a media-backed item. The Audio, Pitch/Yaw,
 * LensCorrection, Retime and DynamicZoom properties are either unmeasured or (for Audio) did not
 * apply to the video-track item tested, so none of those are exposed here.
 */
export interface ClipPropertyInput {
  transformEnabled?: boolean;
  pan?: number;
  tilt?: number;
  zoomX?: number;
  zoomY?: number;
  zoomGang?: boolean;
  rotationAngle?: number;
  anchorPointX?: number;
  anchorPointY?: number;
  flipX?: boolean;
  flipY?: boolean;
  croppingEnabled?: boolean;
  cropLeft?: number;
  cropRight?: number;
  cropTop?: number;
  cropBottom?: number;
  cropSoftness?: number;
  cropRetain?: boolean;
  compositeEnabled?: boolean;
  compositeMode?: number;
  opacity?: number;
  scaling?: number;
}

/** ClipPropertyInput key -> the TimelineItemProperties key Resolve expects. */
const CLIP_PROPERTY_KEYS: Record<keyof ClipPropertyInput, string> = {
  transformEnabled: 'TransformEnabled',
  pan: 'Pan',
  tilt: 'Tilt',
  zoomX: 'ZoomX',
  zoomY: 'ZoomY',
  zoomGang: 'ZoomGang',
  rotationAngle: 'RotationAngle',
  anchorPointX: 'AnchorPointX',
  anchorPointY: 'AnchorPointY',
  flipX: 'FlipX',
  flipY: 'FlipY',
  croppingEnabled: 'CroppingEnabled',
  cropLeft: 'CropLeft',
  cropRight: 'CropRight',
  cropTop: 'CropTop',
  cropBottom: 'CropBottom',
  cropSoftness: 'CropSoftness',
  cropRetain: 'CropRetain',
  compositeEnabled: 'CompositeEnabled',
  compositeMode: 'CompositeMode',
  opacity: 'Opacity',
  scaling: 'Scaling',
};

/** `{ ZoomX = 50.0, CroppingEnabled = true, ... }` for every defined key of `properties`. */
function luaClipPropertiesTable(properties: ClipPropertyInput): string {
  const parts: string[] = [];
  for (const key of Object.keys(CLIP_PROPERTY_KEYS) as (keyof ClipPropertyInput)[]) {
    const value = properties[key];
    if (value === undefined) continue;
    parts.push(`${CLIP_PROPERTY_KEYS[key]} = ${typeof value === 'boolean' ? luaBool(value) : luaNumber(value)}`);
  }
  return `{ ${parts.join(', ')} }`;
}

/**
 * set_clip_properties: TimelineItem:SetProperties/GetProperties, found by unique_id across every
 * track. Measured live (docs/api-inventory.md, Phase 4): works on a media-backed item but not on a
 * generator item (GetProperties() returned {} and SetProperties returned false there); Resolve
 * clamps an out-of-range numeric value silently (ZoomX 500 became 100) rather than refusing;
 * SetProperties returns false (never throws) for an unsupported or unrecognised key, e.g. Audio*
 * keys on a video-only item.
 */
export function setClipPropertiesSnippet(uniqueId: string, properties: ClipPropertyInput): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted_id = ${luaString(uniqueId)}
${FIND_TIMELINE_ITEM}local item = find_timeline_item(wanted_id)
if not item then return { ok = false, error = "timeline item not found by unique_id: " .. wanted_id } end
local before = item:GetProperties() or {}
local requested = ${luaClipPropertiesTable(properties)}
if not item:SetProperties(requested) then
  return { ok = false, error = "SetProperties returned false: the item may not support one of the requested properties (e.g. a generator item has no Transform/Crop properties on this build)",
    unique_id = wanted_id, before = before }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, name = item:GetName(), before = before, after = item:GetProperties() or {} }
`;
}

/**
 * add_overlay: MediaPool:AppendToTimeline onto a video track that must already exist (never
 * AddTrack, unmeasured so far), then TimelineItem:SetStart/SetEnd to move the new item to the
 * requested range (AppendToTimeline's recordFrame is not used here either, for the same
 * inconsistent-results reason documented on append_clips) and SetProperties for
 * CompositeEnabled/CompositeMode/Opacity. SetStart/SetEnd order depends on whether the move is
 * forward or backward relative to where the item landed, so each bound is only ever asked to grow
 * past the item's current OTHER bound, never its own just-set value (see docs/api-inventory.md,
 * Phase 4, for why either order can otherwise return false).
 */
export function addOverlaySnippet(
  mediaUniqueId: string,
  trackIndex: number,
  startFrame: number,
  durationFrames: number,
  compositeMode: number,
  opacity: number,
): string {
  return `${PRELUDE}${NEED_TIMELINE}local track_index = ${luaInt(trackIndex)}
local track_count = tl:GetTrackCount("video") or 0
if track_index > track_count then
  return { ok = false, error = "video track " .. track_index .. " does not exist: the timeline has " .. track_count .. " video track(s); add one in Resolve first",
    track_count = track_count }
end
local mp = project:GetMediaPool()
local wanted_id = ${luaString(mediaUniqueId)}
local function find_item(folder, id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_item(subs[i], id)
    if found then return found end
  end
  return nil
end
local media_item = find_item(mp:GetRootFolder(), wanted_id)
if not media_item then return { ok = false, error = "media pool item not found by unique_id: " .. wanted_id } end
local added = mp:AppendToTimeline({ { mediaPoolItem = media_item, trackIndex = track_index } }) or {}
if #added == 0 then
  return { ok = false, error = "AppendToTimeline returned no items: check that the media pool item supports video" }
end
local item = added[1]
local new_start, new_end = ${luaNumber(startFrame)}, ${luaNumber(startFrame + durationFrames)}
local cur_end = item:GetEnd()
local function move_fail(call, detail)
  return { ok = false, error = call .. " returned false: " .. detail, unique_id = item:GetUniqueId(),
    landed_at = { start = item:GetStart(), ["end"] = item:GetEnd() } }
end
if new_start >= cur_end then
  if not item:SetEnd(new_end) then return move_fail("SetEnd", "the requested range is invalid") end
  if not item:SetStart(new_start) then return move_fail("SetStart", "the requested range is invalid") end
else
  if not item:SetStart(new_start) then return move_fail("SetStart", "the requested range is invalid") end
  if not item:SetEnd(new_end) then return move_fail("SetEnd", "the requested range is invalid") end
end
local requested = ${luaClipPropertiesTable({ compositeEnabled: true, compositeMode, opacity })}
if not item:SetProperties(requested) then
  return { ok = false, error = "SetProperties returned false after placement", unique_id = item:GetUniqueId(),
    start = item:GetStart(), ["end"] = item:GetEnd() }
end
return { ok = true, timeline = tl:GetName(), track_index = track_index, unique_id = item:GetUniqueId(), name = item:GetName(),
  start = item:GetStart(), ["end"] = item:GetEnd(), duration = item:GetDuration(), properties = item:GetProperties() or {} }
`;
}

/**
 * set_cinematic_crop: narrows the current timeline to a cinematic ratio, computing the target
 * height from its own measured width (rounded to the nearest even number, ties rounding up, since
 * codecs generally want even dimensions). "bars" mode calls Timeline:SetOutputBlanking (measured
 * live, docs/api-inventory.md Phase 4: the dict's Top/Bottom/Left/Right are independent pixel
 * amounts, round-trip correctly through GetOutputBlanking when every key is sent explicitly, but
 * an UNSET side defaults to the full width/height rather than 0 — this snippet always sends all
 * four keys to avoid relying on that default). Whether a render actually blacks out the blanked
 * pixels has not been confirmed by inspecting a rendered file; only the API call and its read-back
 * are measured. "native" mode instead shrinks the timeline's own resolution
 * (Timeline:SetSettings, the same call set_timeline_format makes) and sets every video-track item's
 * Scaling to SCALE_CROP (resolve.SCALE_* measured live: UseProject=0, Crop=1, Fit=2, Fill=3,
 * Stretch=4) so each clip fills the narrower frame by cropping overflow instead of letterboxing;
 * items_failed lists any item SetProperties refused (e.g. a generator, per set_clip_properties's
 * own measurement). Refuses with ok=false, before any change, when the requested ratio would not
 * narrow the timeline at all.
 */
export function setCinematicCropSnippet(ratio: number, mode: 'bars' | 'native'): string {
  const nativeBranch = `local keys = ${luaStringList(TIMELINE_SETTINGS_KEYS)}
  local function pick(t)
    local out = {}
    for i = 1, #keys do
      local k = keys[i]
      if t[k] ~= nil then out[k] = t[k] end
    end
    return out
  end
  local before = pick(tl:GetSettings() or {})
  local applied = tl:SetSettings({ useCustomSettings = "1", timelineResolutionWidth = tostring(width), timelineResolutionHeight = tostring(target_height) })
  if not applied then
    return { ok = false, error = "SetSettings returned false: the project may reject this resolution", timeline = tl:GetName(), width = width, height = height, target_height = target_height, before = before }
  end
  local after = pick(tl:GetSettings() or {})
  local updated, failed = {}, {}
  local track_count = tl:GetTrackCount("video") or 0
  for idx = 1, track_count do
    local items = tl:GetItemListInTrack("video", idx) or {}
    for i = 1, #items do
      local id = items[i]:GetUniqueId()
      if items[i]:SetProperties({ Scaling = ${luaInt(SCALE_MODES.Crop)} }) then
        updated[#updated + 1] = id
      else
        failed[#failed + 1] = id
      end
    end
  end
  return { ok = true, mode = mode, ratio = ratio, timeline = tl:GetName(), width = width, height = height,
    target_height = target_height, before = before, after = after, items_updated = updated, items_failed = failed }
`;
  const barsBranch = `local before = tl:GetOutputBlanking() or {}
  local diff = height - target_height
  local top = math.floor(diff / 2)
  local bottom = diff - top
  local applied = tl:SetOutputBlanking({ Top = top, Bottom = bottom, Left = 0, Right = width })
  if not applied then
    return { ok = false, error = "SetOutputBlanking returned false", timeline = tl:GetName(), width = width, height = height, target_height = target_height, before = before }
  end
  local after = tl:GetOutputBlanking() or {}
  return { ok = true, mode = mode, ratio = ratio, timeline = tl:GetName(), width = width, height = height,
    target_height = target_height, blanking_top = top, blanking_bottom = bottom, before = before, after = after }
`;
  return `${PRELUDE}${NEED_TIMELINE}local ratio = ${luaNumber(ratio)}
local mode = ${luaString(mode)}
local settings = tl:GetSettings() or {}
local width = tonumber(settings.timelineResolutionWidth)
local height = tonumber(settings.timelineResolutionHeight)
if not width or not height then
  return { ok = false, error = "could not read the timeline's current resolution (timelineResolutionWidth/Height)" }
end
local target_height = math.floor((width / ratio) / 2 + 0.5) * 2
if target_height >= height then
  return { ok = false, error = "the timeline (" .. width .. "x" .. height .. ") is already narrower than or equal to ratio " .. ratio .. "; no crop needed",
    width = width, height = height, target_height = target_height }
end
if mode == "bars" then
${barsBranch}else
${nativeBranch}end
`;
}

/**
 * Finds every id of a Lua list `wanted` (already in scope) among every track of every type of the
 * current timeline, leaving `found_by_id` (id -> TimelineItem) and `missing` (list of ids not
 * found) set. Requires `tl` in scope (NEED_TIMELINE).
 */
export const FIND_TIMELINE_ITEMS_MULTI = `local found_by_id, missing = {}, {}
do
  local remaining = {}
  for i = 1, #wanted do remaining[wanted[i]] = true end
  local track_types = { "video", "audio", "subtitle" }
  for t = 1, #track_types do
    local tt = track_types[t]
    local track_count = tl:GetTrackCount(tt) or 0
    for idx = 1, track_count do
      local items = tl:GetItemListInTrack(tt, idx) or {}
      for i = 1, #items do
        local id = items[i]:GetUniqueId()
        if remaining[id] then
          found_by_id[id] = items[i]
          remaining[id] = nil
        end
      end
    end
  end
  for i = 1, #wanted do
    if not found_by_id[wanted[i]] then missing[#missing + 1] = wanted[i] end
  end
end
`;

/**
 * set_clip_color: TimelineItem:SetClipColor/ClearClipColor on items found by unique_id. 'None'
 * clears the color (ClearClipColor) rather than sending an invalid colorName.
 */
export function setClipColorSnippet(uniqueIds: readonly string[], color: ClipColor | 'None'): string {
  const action = color === 'None' ? 'item:ClearClipColor()' : `item:SetClipColor(${luaString(color)})`;
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local changed, failed = {}, {}
for i = 1, #wanted do
  local item = found_by_id[wanted[i]]
  if ${action} then
    changed[#changed + 1] = wanted[i]
  else
    failed[#failed + 1] = wanted[i]
  end
end
return { ok = true, timeline = tl:GetName(), color = ${luaString(color)}, changed = changed, failed = failed }
`;
}

/** set_clips_enabled: TimelineItem:SetClipEnabled on items found by unique_id. */
export function setClipsEnabledSnippet(uniqueIds: readonly string[], enabled: boolean): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
local enabled = ${luaBool(enabled)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local changed, failed = {}, {}
for i = 1, #wanted do
  local item = found_by_id[wanted[i]]
  if item:SetClipEnabled(enabled) then
    changed[#changed + 1] = wanted[i]
  else
    failed[#failed + 1] = wanted[i]
  end
end
return { ok = true, timeline = tl:GetName(), enabled = enabled, changed = changed, failed = failed }
`;
}

export interface MarkerBatchInput {
  frame: number;
  color: MarkerColor;
  name: string;
  note: string;
  duration: number;
}

function luaMarkerBatchList(markers: readonly MarkerBatchInput[]): string {
  const items = markers.map(
    (m) =>
      `{ frame = ${luaInt(m.frame)}, color = ${luaString(m.color)}, name = ${luaString(m.name)}, note = ${luaString(m.note)}, duration = ${luaInt(m.duration)} }`,
  );
  return `{ ${items.join(', ')} }`;
}

/** add_markers_batch: Timeline:AddMarker in a loop; an occupied/out-of-range frame fails that one marker only, never the whole batch. */
export function addMarkersBatchSnippet(markers: readonly MarkerBatchInput[]): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaMarkerBatchList(markers)}
local added, failed = {}, {}
for i = 1, #wanted do
  local m = wanted[i]
  if tl:AddMarker(m.frame, m.color, m.name, m.note, m.duration) then
    added[#added + 1] = m.frame
  else
    failed[#failed + 1] = { frame = m.frame, error = "AddMarker returned false: the frame is occupied by another marker or lies outside the timeline" }
  end
end
return { ok = true, timeline = tl:GetName(), requested = #wanted, added_count = #added, added = added, failed = failed }
`;
}

/**
 * delete_timeline_items: Timeline:DeleteClips(timelineItems, rippleDelete) on items found by
 * unique_id across every track of every type (video, audio, subtitle), since a caller gives only
 * the id and not which track it lives on.
 */
export function deleteTimelineItemsSnippet(uniqueIds: readonly string[], rippleDelete: boolean): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
local ripple = ${luaBool(rippleDelete)}
local track_types = { "video", "audio", "subtitle" }
local found_items, found_set = {}, {}
for t = 1, #track_types do
  local tt = track_types[t]
  local track_count = tl:GetTrackCount(tt) or 0
  for idx = 1, track_count do
    local items = tl:GetItemListInTrack(tt, idx) or {}
    for i = 1, #items do
      local id = items[i]:GetUniqueId()
      for w = 1, #wanted do
        if wanted[w] == id and not found_set[id] then
          found_set[id] = true
          found_items[#found_items + 1] = items[i]
        end
      end
    end
  end
end
local missing = {}
for w = 1, #wanted do
  if not found_set[wanted[w]] then missing[#missing + 1] = wanted[w] end
end
if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local deleted_names = {}
for i = 1, #found_items do deleted_names[#deleted_names + 1] = found_items[i]:GetName() end
if not tl:DeleteClips(found_items, ripple) then
  return { ok = false, error = "DeleteClips returned false", requested = #found_items }
end
return { ok = true, timeline = tl:GetName(), ripple_delete = ripple, deleted_count = #found_items, deleted = deleted_names }
`;
}

/** Every snippet with representative arguments, for the syntax-check test. */
export function allSnippetSamples(): Record<string, string> {
  return {
    status: statusSnippet(),
    projectInfo: projectInfoSnippet(),
    listProjects: listProjectsSnippet(),
    listTimelines: listTimelinesSnippet(),
    listClips: listClipsSnippet(['Bin "one"', 'sub]]bin'], 0, 50),
    listClipsRoot: listClipsSnippet([], 10, 5),
    timelineItems: timelineItemsSnippet('video', 1, 0, 100),
    addMarker: addMarkerSnippet(0, 'Blue', 'name "q"\n', 'note\\', 1),
    deleteMarkers: deleteMarkersSnippet('All'),
    deleteMarkersColor: deleteMarkersSnippet('Red'),
    setCurrentTimeline: setCurrentTimelineSnippet('Timeline 1'),
    openProject: openProjectSnippet('My "Project"', true),
    openProjectNoSave: openProjectSnippet('p', false),
    render: renderSnippet('H.264 Master', '/Users/x/out dir', 'file "name"'),
    renderNoPreset: renderSnippet(undefined, '/tmp', 'f'),
    renderStatus: renderStatusSnippet('abc-123'),
    backupProject: backupProjectSnippet('/Users/x/out "dir"'),
    duplicateTimeline: duplicateTimelineSnippet('Montage "v2"\n'),
    importTimelineFile: importTimelineFileSnippet('/Users/x/out "dir"/plan.otio', { timelineName: 'Montage "v1"\n', importSourceClips: true, sourceClipsPath: '/Users/x/footage' }, false),
    importTimelineFileDryRun: importTimelineFileSnippet('/tmp/plan.fcpxml', { importSourceClips: false }, true),
    addOverlay: addOverlaySnippet('id "overlay"\n', 2, 100, 50, COMPOSITE_MODES.Screen, 80),
    addOverlayForward: addOverlaySnippet('id2', 1, 100000, 24, COMPOSITE_MODES.Add, 100),
    cinematicCropBars: setCinematicCropSnippet(2.39, 'bars'),
    cinematicCropNative: setCinematicCropSnippet(1.85, 'native'),
    applyLut: applyLutSnippet(['id "1"', 'id2'], 1, '/Users/x/LUT/N-Log "test".cube'),
    applyLutClear: applyLutSnippet(['id'], 2, ''),
    applyCdl: applyCdlSnippet(['id "1"'], 1, [1.1, 0.9, 1.0], [0.05, 0, -0.02], [1, 1, 1], 1.1),
    applyLook: applyLookSnippet(['id "1"'], '/Users/x/looks/ciné "chaud".drx', 1, true, 0),
    copyGrade: copyGradeSnippet('src "1"\n', ['tgt1', 'tgt2]]']),
    manageGradeVersionsList: manageGradeVersionsSnippet('id "1"', 'list', 0),
    manageGradeVersionsAdd: manageGradeVersionsSnippet('id', 'add', 0, 'naturel "v1"\n'),
    manageGradeVersionsLoad: manageGradeVersionsSnippet('id', 'load', 1, 'ciné]]'),
    manageGradeVersionsDelete: manageGradeVersionsSnippet('id', 'delete', 0, 'old "v"'),
    manageGradeVersionsRename: manageGradeVersionsSnippet('id', 'rename', 0, 'old "v"', 'new "v"\n'),
    resetGrades: resetGradesSnippet(['id "1"', 'id2']),
    addTitle: addTitleSnippet('Text+', 'titre "accroche"\n', '01:00:00:00', { durationSeconds: 3, font: 'Arial Bold', color: { r: 1, g: 0.9, b: 0.1 }, size: 0.08 }),
    addTitleScroll: addTitleSnippet('Scroll', 'générique]]\nfin', '01:02:10:05'),
    addLogo: addLogoSnippet('id "logo"\n', 3, 'bottom-right', 4, 10, 80),
    addLogoFullRange: addLogoSnippet('id2', 1, 'center', 0, 20, 100, { startFrame: 90000, durationFrames: 500 }),
    addLowerThird: addLowerThirdSnippet('Jane "Doe"\n', 'Text+', 2, 8, 15, 100, { font: 'Arial Bold', color: { r: 1, g: 1, b: 1 }, size: 0.08 }, { startFrame: 90000, durationFrames: 125 }),
    addLowerThirdFullRange: addLowerThirdSnippet('Credits', 'Scroll', 1, 50, 50, 70),
    addIntroOutroBoth: addIntroOutroSnippet({ mediaUniqueId: 'id "intro"', trackIndex: 1 }, { mediaUniqueId: 'id2', trackIndex: 1 }),
    addIntroOnly: addIntroOutroSnippet({ mediaUniqueId: 'id1', trackIndex: 2 }, undefined),
    addOutroOnly: addIntroOutroSnippet(undefined, { mediaUniqueId: 'id2', trackIndex: 1 }),
    applyFusionTemplate: applyFusionTemplateSnippet('id "item"', '/Users/x/kit "brand"/end_card.comp'),
    addEndCard: addEndCardSnippet('Merci d\'avoir regardé "la vidéo"\n', 'Text+', 1, 50, 50, 100, 90, { font: 'Arial Bold', color: { r: 1, g: 1, b: 1 }, size: 0.08 }),
    makeVerticalVariant: makeVerticalVariantSnippet('Montage "v1" vertical', 1080, 1920),
    createTimeline: createTimelineSnippet('Montage "v1"', {}),
    createTimelineWithSettings: createTimelineSnippet('Montage v1', { frameRate: 23.976, width: 3840, height: 2160 }),
    timelineSettings: timelineSettingsSnippet(),
    setTimelineFormat: setTimelineFormatSnippet({ frameRate: 29.97, width: 1080, height: 1920 }),
    setTimelineFormatSingle: setTimelineFormatSnippet({ width: 1080 }),
    captureFrame: captureFrameSnippet('/Users/x/out "dir"/still.png', undefined),
    captureFrameAtTimecode: captureFrameSnippet('/tmp/still.png', '01:00:00:12'),
    createBinRoot: createBinSnippet('B-roll "v2"', []),
    createBinNested: createBinSnippet('Sub', ['Bin "one"', 'sub]]bin']),
    findClipFilename: findClipSnippet('clip "1".mp4', 'filename', 50),
    findClipStartTc: findClipSnippet('01:00:00:00', 'start_tc', 10),
    findClipAdversarial: findClipSnippet('sub]]bin\\"\n', 'filename', 1),
    importMedia: importMediaSnippet(['/Users/x/clip "1".mp4', '/tmp/clip2.mp4'], []),
    importMediaIntoBin: importMediaSnippet(['/tmp/clip.mp4'], ['B-roll']),
    appendClips: appendClipsSnippet([{ uniqueId: 'id "1"' }, { uniqueId: 'id2', startFrame: 10, endFrame: 59 }], 1),
    trimTimelineItemStart: trimTimelineItemSnippet('id "1"', 90010, undefined),
    trimTimelineItemBoth: trimTimelineItemSnippet('id2', 90010, 90099),
    setClipProperties: setClipPropertiesSnippet('id "1"', { zoomX: 50, pan: 100, croppingEnabled: true, cropLeft: 200, flipX: true, opacity: 40 }),
    setClipPropertiesSingle: setClipPropertiesSnippet('id2', { rotationAngle: 15 }),
    deleteTimelineItems: deleteTimelineItemsSnippet(['id "1"', 'id2'], false),
    deleteTimelineItemsRipple: deleteTimelineItemsSnippet(['id1'], true),
    setClipColor: setClipColorSnippet(['id "1"', 'id2'], 'Orange'),
    setClipColorNone: setClipColorSnippet(['id1'], 'None'),
    setClipsEnabled: setClipsEnabledSnippet(['id "1"', 'id2'], false),
    setClipsEnabledOn: setClipsEnabledSnippet(['id1'], true),
    addMarkersBatch: addMarkersBatchSnippet([
      { frame: 0, color: 'Blue', name: 'name "q"\n', note: 'note\\', duration: 1 },
      { frame: 50, color: 'Red', name: 'sub]]bin', note: '', duration: 5 },
    ]),
    addMarkersBatchSingle: addMarkersBatchSnippet([{ frame: 10, color: 'Green', name: 'n', note: '', duration: 1 }]),
  };
}
