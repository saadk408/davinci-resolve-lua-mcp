// Phase 6 (apply_fusion_template): a new domain from the start, per the project's file-split
// convention (CLAUDE.md) — generic external Fusion composition import, unrelated to the
// title/logo/lower-third/bookends mechanics the other Phase 6 files build.
import { FIND_TIMELINE_ITEM, luaString, NEED_TIMELINE, PRELUDE } from '../lua.js';

/**
 * apply_fusion_template: TimelineItem:ImportFusionComp(path), found by unique_id across every
 * video/audio/subtitle track (FIND_TIMELINE_ITEM, the shared helper). Measured live
 * (docs/api-inventory.md, Phase 6) rather than assumed:
 * - ImportFusionComp activates the imported composition immediately: a still captured right after
 *   the call already reflects it, with no explicit LoadFusionCompByName needed.
 * - On an item with zero or one existing Fusion composition, importing a second .comp REPLACES the
 *   existing one (GetFusionCompCount stays the same, the composition's own name is reused) rather
 *   than accumulating a second one — confirmed by importing two different title comps onto the same
 *   item in turn and capturing a still after each: the second import's content fully replaced the
 *   first's, count stayed at 1. Behaviour on an item that already carries two or more compositions
 *   (e.g. added by hand in Resolve's own Fusion page) is unmeasured.
 * - Whether the imported composition composites over the clip's own footage or fully REPLACES the
 *   render depends entirely on how comp_path was authored, and this tool has no way to tell which
 *   from the path alone: a self-contained comp with no MediaIn node (the kind this server's own
 *   add_title/add_lower_third build via InsertFusionTitleIntoTimeline) fully replaces the clip's
 *   visible output with its own generated image — confirmed by exporting such a title's comp and
 *   importing it onto an unrelated media-backed item: the item's own footage vanished entirely,
 *   replaced by the title's black background and text. A .comp authored from a clip's own Fusion
 *   page (which Resolve pre-wires with a MediaIn-to-MediaOut chain so it can see and reprocess the
 *   clip's footage) would be expected to composite as an overlay instead, but this is unmeasured:
 *   no such file exists in this repo to test against. Callers should treat comp_path as untrusted
 *   with respect to this distinction and verify on a throwaway clip first.
 */
export function applyFusionTemplateSnippet(uniqueId: string, compPath: string): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted_id = ${luaString(uniqueId)}
local comp_path = ${luaString(compPath)}
${FIND_TIMELINE_ITEM}local item = find_timeline_item(wanted_id)
if not item then return { ok = false, error = "timeline item not found by unique_id: " .. wanted_id } end
local comp = item:ImportFusionComp(comp_path)
if not comp then
  return { ok = false, error = "ImportFusionComp returned nil: comp_path may not be a valid Fusion composition file, or the path is wrong",
    unique_id = wanted_id, comp_path = comp_path }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, comp_path = comp_path,
  comp_count = item:GetFusionCompCount(), comp_names = item:GetFusionCompNameList() }
`;
}
