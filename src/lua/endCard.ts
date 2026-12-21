// Phase 6 (add_end_card): split into its own file once it would have pushed lua/titles.ts over its
// 300-line cap (CLAUDE.md), same rule as the lua/logo.ts split — never just raise the number. Reuses
// textExtrasLua from titles.ts rather than duplicating it a third time.
import { luaInt, luaNumber, luaString, NEED_TIMELINE, PRELUDE } from '../lua.js';
import { textExtrasLua } from './titles.js';

/**
 * add_end_card: builds a Fusion title exactly the way add_lower_third does (scratch timeline,
 * InsertFusionTitleIntoTimeline, set text/font/colour/size and Center position on the TextPlus
 * tool, size it with SetEnd before compounding, Timeline:CreateCompoundClip, delete the scratch
 * timeline), then places the resulting Media Pool item with a PLAIN MediaPool:AppendToTimeline onto
 * track_index — never SetStart/SetEnd afterward. No new measurement was needed for this tool: every
 * mechanism it uses was already measured live for add_title/add_lower_third (the title-building and
 * compounding steps, verbatim) and add_overlay/add_logo/add_intro_outro's outro (a plain append
 * always lands after whatever is already on the target track, with zero collision risk).
 *
 * Deliberately departs from add_logo/add_lower_third's start_frame/duration_frames convention:
 * those default to "span the whole current timeline" when both are omitted, which overwrites
 * everything already on the track — a sensible default for a watermark meant to run the whole
 * video, but nonsensical and dangerous for an end card, which by definition goes after everything.
 * duration_frames is therefore a required argument here, with no "omit it" footgun: the scratch
 * item is sized to exactly that length before compounding, so the subsequent plain append already
 * produces a clip of exactly that duration with no further trim needed.
 */
export function addEndCardSnippet(
  text: string,
  style: 'Text+' | 'Scroll',
  trackIndex: number,
  xPct: number,
  yPct: number,
  opacity: number,
  durationFrames: number,
  opts: {
    font?: string | undefined;
    color?: { r: number; g: number; b: number } | undefined;
    size?: number | undefined;
  } = {},
): string {
  const { font, color, size } = opts;
  const setExtras = textExtrasLua({ font, size, color });
  return `${PRELUDE}${NEED_TIMELINE}local track_index = ${luaInt(trackIndex)}
local track_count = tl:GetTrackCount("video") or 0
if track_index > track_count then
  return { ok = false, error = "video track " .. track_index .. " does not exist: the timeline has " .. track_count .. " video track(s); add one in Resolve first",
    track_count = track_count }
end
local needed_frames = ${luaInt(durationFrames)}
if needed_frames <= 0 then
  return { ok = false, error = "duration_frames must be positive" }
end
local mp = project:GetMediaPool()
local scratch_name = "RLB_ec_scratch_" .. tl:GetUniqueId()
local scratch = mp:CreateEmptyTimeline(scratch_name)
if not scratch then
  return { ok = false, error = "CreateEmptyTimeline failed to create a scratch timeline for the end card (a name collision with a stray " .. scratch_name .. " left by a prior failed call, or Resolve refused it)" }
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
  return abort("SetEnd returned false while sizing the end card to the requested duration on the scratch timeline")
end
local compound = scratch:CreateCompoundClip({ item }, { name = "RLB End Card: " .. (${luaString(text)}):sub(1, 40) })
if not compound then return abort("CreateCompoundClip returned nil") end
local mpitem = compound:GetMediaPoolItem()
if not mpitem then return abort("the compound clip's GetMediaPoolItem returned nil (unexpected)") end
project:SetCurrentTimeline(tl)
if not mp:DeleteTimelines({ scratch }) then
  return { ok = false, error = "built the end card but could not delete the scratch timeline " .. scratch_name .. "; delete it by hand in Resolve", media_unique_id = mpitem:GetUniqueId() }
end
local added = mp:AppendToTimeline({ { mediaPoolItem = mpitem, trackIndex = track_index } }) or {}
if #added == 0 then
  return { ok = false, error = "AppendToTimeline returned no items: the end card asset was built (media pool item " .. mpitem:GetUniqueId() .. ") but could not be placed; it is left in the Media Pool for manual reuse",
    media_unique_id = mpitem:GetUniqueId() }
end
local placed = added[1]
if not placed:SetProperties({ CompositeEnabled = true, CompositeMode = 0, Opacity = ${luaNumber(opacity)} }) then
  return { ok = false, error = "SetProperties returned false after placement", unique_id = placed:GetUniqueId(), media_unique_id = mpitem:GetUniqueId() }
end
return { ok = true, timeline = tl:GetName(), track_index = track_index, unique_id = placed:GetUniqueId(), name = placed:GetName(),
  media_unique_id = mpitem:GetUniqueId(), start = placed:GetStart(), ["end"] = placed:GetEnd(), duration = placed:GetDuration() }
`;
}
