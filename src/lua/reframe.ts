// Phase 4 (make_vertical_variant): the plan's own design ("Duplique la timeline, passe en 9:16 et
// applique le Pan par clip calculé par [B] reframe_plan") assumed the per-clip Pan would always come
// from the not-yet-built Python side. Timeline:SmartReframe() looked like it might replace that
// Python dependency entirely (a native, Resolve-side subject-tracking reframe, found in the .pyi
// alongside Project:GetSmartReframeStatus()'s async job-polling shape), but measured live on this
// Free-edition install (two different clip types: a nested-timeline Media Pool item and a still
// image, both after setting timelineInputResMismatchBehavior="scaleToCrop" first as its own
// docstring requires), it is a clean business-rule refusal exactly like TimelineItem:AddTransition's
// (docs/api-inventory.md, Phase 6): it always returns false, Project:GetSmartReframeStatus() never
// leaves "Inactive", and every Transform property (Pan/Tilt/Zoom) is left untouched. resolve:IsStudio()
// confirms this install is the Free edition, consistent with Smart Reframe being a Studio-only AI
// feature. So this tool never calls SmartReframe.
//
// Instead it builds only the non-destructive scaffolding the plan's wording also asked for
// ("Duplique la timeline"): Timeline:DuplicateTimeline (already measured by duplicate_timeline) onto
// a new timeline, Timeline:SetSettings to the target vertical resolution with scaleToCrop (the same
// SetSettings call set_timeline_format/set_cinematic_crop's native mode already make), then
// Scaling=SCALE_MODES.Crop (already measured by set_cinematic_crop) on every video-track item of the
// DUPLICATE so each clip fills the narrower frame by centered cropping instead of letterboxing.
// DuplicateTimeline was measured live (this session) to give every item a brand-new unique_id, never
// the source timeline's own ids, so the tool reports each placed item's new id, track_index and
// position; the caller then fine-tunes any clip's framing with the already-existing
// set_clip_properties tool (Pan/Tilt/Zoom per unique_id) using those ids — whether by hand or from a
// future [B]-side reframe_plan equivalent — rather than this tool inventing a second, redundant
// per-clip transform API. A real bug surfaced only by the live smoke test, never by unit tests
// (which only regex-match generated Lua): DuplicateTimeline can make the duplicate the current
// timeline (the same became_current behavior duplicate_timeline's own snippet already reports), so
// without an explicit restore the caller's own current timeline silently changed out from under it
// — the snippet now restores the source as current before every return.
import { luaInt, luaString, NEED_TIMELINE, PRELUDE, SCALE_MODES } from '../lua.js';

export function makeVerticalVariantSnippet(newName: string, width: number, height: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local new_name = ${luaString(newName)}
local width = ${luaInt(width)}
local height = ${luaInt(height)}
if width <= 0 or height <= 0 then
  return { ok = false, error = "width and height must both be positive" }
end
local source_name = tl:GetName()
local dup = tl:DuplicateTimeline(new_name)
if not dup then
  return { ok = false, error = "DuplicateTimeline returned nil: the name may already be used by another timeline, be empty, or contain invalid characters",
    source = source_name, requested_name = new_name }
end
-- DuplicateTimeline may make the duplicate current (measured live, same as duplicate_timeline's
-- own became_current field): restore the source as current before every return, since this tool's
-- whole point is building a variant alongside the original, not switching to it.
local function restore() project:SetCurrentTimeline(tl) end
local before = dup:GetSettings() or {}
local applied = dup:SetSettings({ useCustomSettings = "1", timelineResolutionWidth = tostring(width), timelineResolutionHeight = tostring(height), timelineInputResMismatchBehavior = "scaleToCrop" })
if not applied then
  restore()
  return { ok = false, error = "SetSettings returned false: the project may reject this resolution", source = source_name, name = dup:GetName(), unique_id = dup:GetUniqueId(), width = width, height = height, before = before }
end
local after = dup:GetSettings() or {}
local items, failed = {}, {}
local track_count = dup:GetTrackCount("video") or 0
for idx = 1, track_count do
  local track_items = dup:GetItemListInTrack("video", idx) or {}
  for i = 1, #track_items do
    local it = track_items[i]
    local id = it:GetUniqueId()
    if it:SetProperties({ Scaling = ${luaInt(SCALE_MODES.Crop)} }) then
      items[#items + 1] = { track_index = idx, unique_id = id, name = it:GetName(), start = it:GetStart(), ["end"] = it:GetEnd() }
    else
      failed[#failed + 1] = id
    end
  end
end
restore()
return { ok = true, source = source_name, name = dup:GetName(), unique_id = dup:GetUniqueId(), width = width, height = height,
  before = before, after = after, items = items, items_failed = failed }
`;
}
