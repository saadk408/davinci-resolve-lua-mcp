// Phase 6 (Fusion titles, lower thirds), split out of lua.ts from the start to keep that file
// under its self-imposed line cap (CLAUDE.md); add_logo was split out again into lua/logo.ts once
// add_lower_third pushed this file over its own cap, same rule: split by domain, never just raise
// the number.
import { luaInt, luaNumber, luaString, NEED_TIMELINE, PRELUDE } from '../lua.js';

/** Font/Size/Red1/Green1/Blue1 on a TextPlus tool already in scope as `text_tool`, each pcall-wrapped
 * individually so one failing (e.g. an unknown font name silently ignored by Fusion) never blocks
 * the others or the text itself. Shared by add_title, add_lower_third and (via lua/endCard.ts)
 * add_end_card. */
export function textExtrasLua(opts: { font?: string | undefined; size?: number | undefined; color?: { r: number; g: number; b: number } | undefined }): string {
  const { font, size, color } = opts;
  let out = '';
  if (font !== undefined) out += `pcall(function() text_tool:SetInput("Font", ${luaString(font)}) end)\n`;
  if (size !== undefined) out += `pcall(function() text_tool:SetInput("Size", ${luaNumber(size)}) end)\n`;
  if (color !== undefined) {
    out += `pcall(function()
  text_tool:SetInput("Red1", ${luaNumber(color.r)})
  text_tool:SetInput("Green1", ${luaNumber(color.g)})
  text_tool:SetInput("Blue1", ${luaNumber(color.b)})
end)\n`;
  }
  return out;
}

/**
 * add_title: Timeline:InsertFusionTitleIntoTimeline(style) at the timecode given, then sets text
 * (and optionally font/colour/size) on the inserted composition's text tool, then optionally
 * trims its end to an exact duration.
 *
 * Measured live (docs/api-inventory.md, Phase 6) rather than assumed from the plan's wording ("à
 * un timecode et pour une durée donnés", which reads as a non-destructive overlay placement — it
 * is not):
 * - InsertFusionTitleIntoTimeline performs a ripple INSERT at the current timecode, always on
 *   video track 1 regardless of how many video tracks exist or which is selected (there is no
 *   SetCurrentVideoTrack/SelectTrack call in the .pyi) and regardless of a lock on track 1
 *   (locking it just makes the call return nil instead of redirecting elsewhere). Any clip
 *   spanning that timecode is split in two and everything from that point on is pushed later by
 *   the title's own duration. There is no way from this .pyi to place a title on a higher track
 *   as a non-rippling overlay; timecode is therefore a required argument here, not optional, and
 *   the tool description says so loudly.
 * - Of the three accepted style names ("Text", "Text+", "Scroll" — "Lower 3rd" and "Standard" are
 *   not accepted, return nil, despite appearing in Resolve's Titles bin on other installs), only
 *   "Text+" and "Scroll" land a comp with a plain TOOLS_RegID "TextPlus" tool whose StyledText
 *   input round-trips a plain SetInput/GetInput; "Text" builds a full Text3D group (LUTs, lights,
 *   a Merge3D, a Renderer3D) with no such tool, so it is not offered here. "Scroll" contains TWO
 *   TextPlus tools (presumably two scrolling lines); this only ever touches the first one found.
 * - Font/Size/Red1/Green1/Blue1 on the TextPlus tool are plain SetInput calls, pcall-wrapped
 *   individually so one failing (e.g. an unknown font name silently ignored by Fusion) never
 *   blocks the others or the text itself.
 * - The inserted item takes Resolve's own default title duration (125 frames at 25 fps on this
 *   build, i.e. 5 s); durationSeconds, when given, converts through the CURRENT TIMELINE's own
 *   frameRate (not the project's, which can differ) and only ever grows/shrinks the item's END
 *   (GetEnd()), since the START is already fixed at the requested timecode.
 */
export function addTitleSnippet(
  style: 'Text+' | 'Scroll',
  text: string,
  timecode: string,
  opts: {
    durationSeconds?: number | undefined;
    font?: string | undefined;
    color?: { r: number; g: number; b: number } | undefined;
    size?: number | undefined;
  } = {},
): string {
  const { durationSeconds, font, color, size } = opts;
  const setExtras = textExtrasLua({ font, size, color });
  let durationBlock = '';
  if (durationSeconds !== undefined) {
    durationBlock = `local frame_rate = n((tl:GetSettings() or {}).timelineFrameRate) or 25
local duration_frames = math.floor(${luaNumber(durationSeconds)} * frame_rate + 0.5)
if duration_frames > 0 then
  local new_end = item:GetStart() + duration_frames
  if not item:SetEnd(new_end) then
    return { ok = false, error = "SetEnd returned false while applying duration_s", unique_id = item:GetUniqueId(),
      start = item:GetStart(), ["end"] = item:GetEnd() }
  end
end
`;
  }
  return `${PRELUDE}${NEED_TIMELINE}if not tl:SetCurrentTimecode(${luaString(timecode)}) then
  return { ok = false, error = "SetCurrentTimecode returned false: timecode is out of the timeline's range or malformed",
    start_timecode = tl:GetStartTimecode() }
end
local item = tl:InsertFusionTitleIntoTimeline(${luaString(style)})
if not item then
  return { ok = false, error = "InsertFusionTitleIntoTimeline returned nil: video track 1 may be locked", style = ${luaString(style)} }
end
local comp = item:GetFusionCompByIndex(1)
if not comp then
  return { ok = false, error = "the inserted title has no Fusion composition (unexpected)", unique_id = item:GetUniqueId() }
end
local tool_list = comp:GetToolList() or {}
local text_tool = nil
for i, tool in pairs(tool_list) do
  local ok, reg_id = pcall(function() return tool:GetAttrs().TOOLS_RegID end)
  if ok and reg_id == "TextPlus" then text_tool = tool break end
end
if not text_tool then
  return { ok = false, error = "no TextPlus tool found inside the inserted title's composition", unique_id = item:GetUniqueId(), style = ${luaString(style)} }
end
if not pcall(function() text_tool:SetInput("StyledText", ${luaString(text)}) end) then
  return { ok = false, error = "SetInput(StyledText) failed", unique_id = item:GetUniqueId() }
end
${setExtras}${durationBlock}return { ok = true, timeline = tl:GetName(), unique_id = item:GetUniqueId(), name = item:GetName(),
  style = ${luaString(style)}, start = item:GetStart(), ["end"] = item:GetEnd(), duration = item:GetDuration() }
`;
}

/**
 * add_lower_third: unlike add_title, this is placed non-destructively via a measured workaround to
 * InsertFusionTitleIntoTimeline's "always video track 1, ripple insert" limitation (there is still
 * no API to target another track, or to insert without rippling): build the title on a throwaway
 * scratch timeline, wrap it with Timeline:CreateCompoundClip into a reusable Media Pool item, delete
 * the scratch timeline, then place that item with MediaPool:AppendToTimeline + SetStart/SetEnd, the
 * same mechanism add_overlay/add_logo already use, onto any track at any position.
 *
 * Measured live (docs/api-inventory.md, Phase 6) rather than assumed:
 * - CreateCompoundClip is a method of Timeline, not MediaPool (an easy mistake: the .pyi lists it
 *   right after Timeline:DeleteClips). TimelineItem:GetFusionCompByIndex(1) on the COMPOUND item
 *   (not the original title item wrapped inside it) returns nil — the inner Fusion comp is nested a
 *   level deeper and not reachable from the outer item, so text/font/colour must be set BEFORE
 *   compounding, never after; a compound clip placed this way is a fixed "stamp", not a
 *   re-editable title.
 * - The compound clip composites with real alpha transparency on an upper video track over whatever
 *   is on a lower one (confirmed visually: a still of a colourful background clip on V1 with this
 *   title placed on V2 showed both at once, the title's background fully transparent) — this is
 *   genuinely a non-destructive overlay, unlike add_title.
 * - TextPlus's "Center" input (not documented beyond its existence in the .pyi, which has no
 *   per-tool input reference at all) is a {x, y, z} table, default {0.5, 0.5, 0}, confirmed settable
 *   and read back exactly; measured visually (a captured still) that y runs bottom-to-top (low y =
 *   near the bottom of frame, matching the same bottom-up convention add_logo's Tilt measurement
 *   found) and x left-to-right, 0..1 each, both normalised to the frame regardless of its
 *   resolution. The title's default horizontal justification is left-aligned, so Center is the
 *   text's left-anchored position, not its visual centre; x_pct/y_pct are exposed as this raw 0..100
 *   input rather than a corner enum because the exact anchor behaviour under different text lengths
 *   and justification modes is not otherwise characterised.
 * - The scratch timeline inherits the project's default frame rate/resolution (CreateEmptyTimeline
 *   is called with no explicit settings); if the real target timeline was customised to a different
 *   rate via set_timeline_format, the compound clip's own internal timing can mismatch it slightly.
 *   Not measured further; a known v1 limitation, not a blocker.
 * - Before compounding, the scratch item's own end is extended to at least the requested
 *   duration_frames (or the real timeline's whole current span, by the same default as add_logo),
 *   since SetEnd on the OUTER placed item later cannot extend past the compound clip's own native
 *   length, the same limit any media-backed clip has.
 */
export function addLowerThirdSnippet(
  text: string,
  style: 'Text+' | 'Scroll',
  trackIndex: number,
  xPct: number,
  yPct: number,
  opacity: number,
  opts: {
    font?: string | undefined;
    color?: { r: number; g: number; b: number } | undefined;
    size?: number | undefined;
  } = {},
  range?: { startFrame: number; durationFrames: number } | undefined,
): string {
  const { font, color, size } = opts;
  const setExtras = textExtrasLua({ font, size, color });
  const rangeBlock =
    range !== undefined
      ? `local range_start, range_end = ${luaNumber(range.startFrame)}, ${luaNumber(range.startFrame + range.durationFrames)}`
      : `local range_start, range_end = tl:GetStartFrame(), tl:GetEndFrame()`;
  return `${PRELUDE}${NEED_TIMELINE}local track_index = ${luaInt(trackIndex)}
local track_count = tl:GetTrackCount("video") or 0
if track_index > track_count then
  return { ok = false, error = "video track " .. track_index .. " does not exist: the timeline has " .. track_count .. " video track(s); add one in Resolve first",
    track_count = track_count }
end
${rangeBlock}
local needed_frames = range_end - range_start
if needed_frames <= 0 then
  return { ok = false, error = "the requested range is empty or negative" }
end
local mp = project:GetMediaPool()
local scratch_name = "RLB_lt_scratch_" .. tl:GetUniqueId()
local scratch = mp:CreateEmptyTimeline(scratch_name)
if not scratch then
  return { ok = false, error = "CreateEmptyTimeline failed to create a scratch timeline for the title (a name collision with a stray " .. scratch_name .. " left by a prior failed call, or Resolve refused it)" }
end
local function abort(msg)
  project:SetCurrentTimeline(tl)
  mp:DeleteTimelines({ scratch })
  return { ok = false, error = msg }
end
scratch:SetCurrentTimecode(scratch:GetStartTimecode())
local item = scratch:InsertFusionTitleIntoTimeline(${luaString(style)})
if not item then return abort("InsertFusionTitleIntoTimeline returned nil on the scratch timeline (unexpected)") end
local comp = item:GetFusionCompByIndex(1)
if not comp then return abort("the inserted title has no Fusion composition (unexpected)") end
local tool_list = comp:GetToolList() or {}
local text_tool = nil
for i, tool in pairs(tool_list) do
  local ok, reg_id = pcall(function() return tool:GetAttrs().TOOLS_RegID end)
  if ok and reg_id == "TextPlus" then text_tool = tool break end
end
if not text_tool then return abort("no TextPlus tool found inside the inserted title's composition") end
if not pcall(function() text_tool:SetInput("StyledText", ${luaString(text)}) end) then
  return abort("SetInput(StyledText) failed")
end
if not pcall(function() text_tool:SetInput("Center", { ${luaNumber(xPct / 100)}, ${luaNumber(yPct / 100)} }) end) then
  return abort("SetInput(Center) failed while positioning the text")
end
${setExtras}if not item:SetEnd(item:GetStart() + needed_frames) then
  return abort("SetEnd returned false while sizing the title to the requested duration on the scratch timeline")
end
local compound = scratch:CreateCompoundClip({ item }, { name = "RLB Lower Third: " .. (${luaString(text)}):sub(1, 40) })
if not compound then return abort("CreateCompoundClip returned nil") end
local mpitem = compound:GetMediaPoolItem()
if not mpitem then return abort("the compound clip's GetMediaPoolItem returned nil (unexpected)") end
project:SetCurrentTimeline(tl)
if not mp:DeleteTimelines({ scratch }) then
  return { ok = false, error = "built the title but could not delete the scratch timeline " .. scratch_name .. "; delete it by hand in Resolve", media_unique_id = mpitem:GetUniqueId() }
end
local added = mp:AppendToTimeline({ { mediaPoolItem = mpitem, trackIndex = track_index } }) or {}
if #added == 0 then
  return { ok = false, error = "AppendToTimeline returned no items: the title asset was built (media pool item " .. mpitem:GetUniqueId() .. ") but could not be placed; it is left in the Media Pool for manual reuse",
    media_unique_id = mpitem:GetUniqueId() }
end
local placed = added[1]
local cur_end = placed:GetEnd()
local function move_fail(call, detail)
  return { ok = false, error = call .. " returned false: " .. detail, unique_id = placed:GetUniqueId(), media_unique_id = mpitem:GetUniqueId(),
    landed_at = { start = placed:GetStart(), ["end"] = placed:GetEnd() } }
end
if range_start >= cur_end then
  if not placed:SetEnd(range_end) then return move_fail("SetEnd", "the requested range is invalid") end
  if not placed:SetStart(range_start) then return move_fail("SetStart", "the requested range is invalid") end
else
  if not placed:SetStart(range_start) then return move_fail("SetStart", "the requested range is invalid") end
  if not placed:SetEnd(range_end) then return move_fail("SetEnd", "the requested range is invalid") end
end
if not placed:SetProperties({ CompositeEnabled = true, CompositeMode = 0, Opacity = ${luaNumber(opacity)} }) then
  return { ok = false, error = "SetProperties returned false after placement", unique_id = placed:GetUniqueId(), media_unique_id = mpitem:GetUniqueId() }
end
return { ok = true, timeline = tl:GetName(), track_index = track_index, unique_id = placed:GetUniqueId(), name = placed:GetName(),
  media_unique_id = mpitem:GetUniqueId(), start = placed:GetStart(), ["end"] = placed:GetEnd(), duration = placed:GetDuration() }
`;
}
