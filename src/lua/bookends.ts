// Phase 6 (intro/outro bookends), a new domain from the start: ripple-shifting the whole timeline
// to make room at the front is unrelated to the Fusion-title work in lua/titles.ts and lua/logo.ts.
import { luaInt, luaString, NEED_TIMELINE, PRELUDE } from '../lua.js';

export interface BookendPlacement {
  mediaUniqueId: string;
  trackIndex: number;
}

const FIND_ITEM = `local function find_item(folder, id)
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
`;

function introLookup(p: BookendPlacement): string {
  return `local intro_track = ${luaInt(p.trackIndex)}
if intro_track > (tl:GetTrackCount("video") or 0) then
  return { ok = false, error = "intro: video track " .. intro_track .. " does not exist: the timeline has " .. (tl:GetTrackCount("video") or 0) .. " video track(s); add one in Resolve first" }
end
local intro_media = find_item(mp:GetRootFolder(), ${luaString(p.mediaUniqueId)})
if not intro_media then return { ok = false, error = "intro: media pool item not found by unique_id: " .. ${luaString(p.mediaUniqueId)} } end
`;
}

function outroLookup(p: BookendPlacement): string {
  return `local outro_track = ${luaInt(p.trackIndex)}
if outro_track > (tl:GetTrackCount("video") or 0) then
  return { ok = false, error = "outro: video track " .. outro_track .. " does not exist: the timeline has " .. (tl:GetTrackCount("video") or 0) .. " video track(s); add one in Resolve first" }
end
local outro_media = find_item(mp:GetRootFolder(), ${luaString(p.mediaUniqueId)})
if not outro_media then return { ok = false, error = "outro: media pool item not found by unique_id: " .. ${luaString(p.mediaUniqueId)} } end
`;
}

const INTRO_PROBE = `local intro_frames, intro_probe_err = nil, nil
do
  local added = mp:AppendToTimeline({ { mediaPoolItem = intro_media, trackIndex = intro_track } }) or {}
  if #added == 0 then
    intro_probe_err = "AppendToTimeline returned no items: check that the media pool item supports video and that the track accepts it"
  else
    local probe_item = added[1]
    intro_frames = probe_item:GetDuration()
    if not tl:DeleteClips({ probe_item }, false) then
      intro_probe_err = "validated placement but DeleteClips (lift) returned false removing the probe clip; a stray clip may be left on video track " .. intro_track .. " -- check it in Resolve"
    end
  end
end
if intro_probe_err then return { ok = false, error = "intro: " .. intro_probe_err } end
`;

const OUTRO_PROBE = `local outro_frames, outro_probe_err = nil, nil
do
  local added = mp:AppendToTimeline({ { mediaPoolItem = outro_media, trackIndex = outro_track } }) or {}
  if #added == 0 then
    outro_probe_err = "AppendToTimeline returned no items: check that the media pool item supports video and that the track accepts it"
  else
    local probe_item = added[1]
    outro_frames = probe_item:GetDuration()
    if not tl:DeleteClips({ probe_item }, false) then
      outro_probe_err = "validated placement but DeleteClips (lift) returned false removing the probe clip; a stray clip may be left on video track " .. outro_track .. " -- check it in Resolve"
    end
  end
end
if outro_probe_err then return { ok = false, error = "outro: " .. outro_probe_err } end
`;

const INTRO_SHIFT_AND_PLACE = `do
  local sf = tl:GetStartFrame()
  local function shift_track(track_type, idx)
    local items = tl:GetItemListInTrack(track_type, idx) or {}
    local list = {}
    for i = 1, #items do list[#list + 1] = items[i] end
    table.sort(list, function(a, b) return a:GetEnd() > b:GetEnd() end)
    for i = 1, #list do
      local it = list[i]
      if not it:SetEnd(it:GetEnd() + intro_frames) then return false end
      if not it:SetStart(it:GetStart() + intro_frames) then return false end
    end
    return true
  end
  for _, track_type in ipairs({ "video", "audio", "subtitle" }) do
    for i = 1, (tl:GetTrackCount(track_type) or 0) do
      if not shift_track(track_type, i) then
        return { ok = false, error = "intro: SetStart/SetEnd returned false while shifting " .. track_type .. " track " .. i .. " to make room; the timeline may be partially shifted -- check it in Resolve and consider restoring from a backup_project snapshot" }
      end
    end
  end
  local added = mp:AppendToTimeline({ { mediaPoolItem = intro_media, trackIndex = intro_track } }) or {}
  if #added == 0 then
    return { ok = false, error = "intro: AppendToTimeline returned no items after shifting the timeline (unexpected: the same call just succeeded during validation); the timeline has already been shifted by " .. intro_frames .. " frames with nothing placed at the start -- check it in Resolve and consider restoring from a backup_project snapshot" }
  end
  local intro_item = added[1]
  if not intro_item:SetPosition({ trackIndex = intro_track, startFrame = sf }) then
    return { ok = false, error = "intro: SetPosition returned false while moving the intro to the start; the timeline has already been shifted -- check it in Resolve and consider restoring from a backup_project snapshot", unique_id = intro_item:GetUniqueId() }
  end
  intro_result = { unique_id = intro_item:GetUniqueId(), name = intro_item:GetName(), track_index = intro_track,
    start = intro_item:GetStart(), ["end"] = intro_item:GetEnd(), duration = intro_item:GetDuration(), shifted_frames = intro_frames }
end
`;

const OUTRO_PLACE = `do
  local added = mp:AppendToTimeline({ { mediaPoolItem = outro_media, trackIndex = outro_track } }) or {}
  if #added == 0 then
    return { ok = false, error = "outro: AppendToTimeline returned no items (unexpected: the same call just succeeded during validation)" }
  end
  local outro_item = added[1]
  outro_result = { unique_id = outro_item:GetUniqueId(), name = outro_item:GetName(), track_index = outro_track,
    start = outro_item:GetStart(), ["end"] = outro_item:GetEnd(), duration = outro_item:GetDuration() }
end
`;

/**
 * add_intro_outro: an outro is a plain MediaPool:AppendToTimeline onto a video track that must
 * already exist, exactly like add_overlay/add_logo/add_lower_third (it only ever appends after
 * whatever is already there, so nothing to its left can be disturbed). An intro is harder: Resolve
 * has no API to ripple-insert an arbitrary Media Pool clip (only InsertFusionTitleIntoTimeline and
 * its generator/OFX siblings ripple-insert, and only built-in titles/generators, never a real
 * clip), so this builds the ripple itself.
 *
 * Measured live (docs/api-inventory.md, Phase 6) rather than assumed:
 * - InsertFusionTitleIntoTimeline's ripple is NOT limited to video track 1: inserting a title at a
 *   timecode where unrelated content sits on a second video track splits and pushes that second
 *   track's content too, by the same amount, even though the title item itself only ever lands on
 *   track 1. Ripple-insert is a genuine whole-timeline operation; only the inserted item's own
 *   landing track is restricted.
 * - This could not be reused directly for a real clip (no such ripple-insert call exists for one),
 *   so the ripple is done by hand instead: every item on every video/audio/subtitle track is moved
 *   later by the intro's own duration, in strictly end-descending order per track (so a move only
 *   ever lands on space nothing else still occupies), which is a direct generalisation of the
 *   two-item "move the other bound first" ordering add_overlay/add_logo/add_lower_third already use.
 * - TimelineItem:SetStart/SetEnd is NOT safe for relocating a single item across a long distance on
 *   an occupied track: setting one bound while the other stays at its old, far-away value creates a
 *   huge transient span that silently overwrites (deletes) whatever real content falls inside it,
 *   regardless of which bound is changed first — confirmed by reproducing exactly this corruption
 *   (two unrelated clips vanished) with the naive append-then-SetStart/SetEnd approach used
 *   elsewhere in this file for SMALL, deliberately-safe moves. TimelineItem:SetPosition({trackIndex,
 *   startFrame}), by contrast, is atomic — confirmed to relocate an item across intervening occupied
 *   content with no transient overlap and no corruption — so the intro is placed by appending it
 *   (which always lands harmlessly after everything, now-shifted content included) and then calling
 *   SetPosition once to its final home at the very start, never SetStart/SetEnd.
 * - The intro's own duration is measured by appending it, reading TimelineItem:GetDuration(), then
 *   lifting it straight back off (Timeline:DeleteClips({item}, false), ripple=false, confirmed to
 *   leave the track exactly as it was) — this both measures the duration authoritatively (matching
 *   exactly what the real placement will produce, rather than parsing the Media Pool item's own
 *   "Frames" clip property, which reports a meaningless native "1" for a still image, not whatever
 *   default duration a real placement would use) and proves up front that the clip is placeable on
 *   that track, so the whole-timeline shift below is never started unless both the intro and the
 *   outro (if present) have already been proven to append cleanly.
 * - Markers are not shifted: a marker placed before this call keeps its original absolute frame,
 *   which no longer matches the same moment in the program once an intro is inserted. Re-create
 *   markers with add_markers_batch afterward if needed; a known v1 limitation, not a blocker.
 * - Whether a clip's own linked audio (if any) follows a video item placed this way is unmeasured:
 *   no audio-bearing test asset was available. SetPosition's moveLinkedItems defaults to true, which
 *   should carry a properly linked audio item along, but this has not been confirmed live.
 */
export function addIntroOutroSnippet(intro: BookendPlacement | undefined, outro: BookendPlacement | undefined): string {
  return `${PRELUDE}${NEED_TIMELINE}local mp = project:GetMediaPool()
${FIND_ITEM}${intro ? introLookup(intro) : ''}${outro ? outroLookup(outro) : ''}${intro ? INTRO_PROBE : ''}${outro ? OUTRO_PROBE : ''}local intro_result, outro_result = nil, nil
${intro ? INTRO_SHIFT_AND_PLACE : ''}${outro ? OUTRO_PLACE : ''}return { ok = true, timeline = tl:GetName(), intro = intro_result, outro = outro_result }
`;
}
