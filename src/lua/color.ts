// Phase 5 color-grading snippets, split out of ../lua.ts to keep that file under its self-imposed
// line cap (CLAUDE.md). Shares the same PRELUDE/NEED_TIMELINE/FIND_TIMELINE_ITEM* plumbing and
// luaString()-family escaping as every other snippet; see ../lua.ts for those and the API-call
// conventions (lists, dicts, boolean checks) they follow.
import { FIND_TIMELINE_ITEM, FIND_TIMELINE_ITEMS_MULTI, luaBool, luaInt, luaNumber, luaString, luaStringList, NEED_TIMELINE, PRELUDE } from '../lua.js';

/** `"1.100000 0.900000 1.000000"` — the CDL TypedDict's documented RGB string format (.pyi line 176+), matching what GetCDL itself echoes back (measured live, docs/api-inventory.md Phase 5). */
function luaCdlTriplet(values: readonly [number, number, number]): string {
  return luaString(values.map((v) => v.toFixed(6)).join(' '));
}

/**
 * apply_lut: Graph:SetLUT(nodeIndex, lutPath) on items found by unique_id. Measured live
 * (docs/api-inventory.md, Phase 5): an out-of-range nodeIndex (> GetNumNodes()) is pre-checked
 * here rather than trusted to SetLUT's own bool, since the .pyi documents the bound explicitly
 * ("1 <= nodeIndex <= GetNumNodes()"); an empty lutPath measured as a working way to clear the
 * node's LUT (SetLUT returned true). No N-Log/clip-format guard: the plan's "refuse N-Log on a
 * clip probe_media did not detect as N-Log or 10-bit" needs side [B]'s probe_media, which does not
 * exist yet — callers must judge clip compatibility themselves until then.
 */
export function applyLutSnippet(uniqueIds: readonly string[], nodeIndex: number, lutPath: string): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local node_index = ${luaInt(nodeIndex)}
local lut_path = ${luaString(lutPath)}
local changed, failed = {}, {}
for i = 1, #wanted do
  local id = wanted[i]
  local item = found_by_id[id]
  local graph = item:GetNodeGraph()
  local num_nodes = graph:GetNumNodes() or 0
  if node_index > num_nodes or node_index < 1 then
    failed[#failed + 1] = { unique_id = id, error = "node_index " .. node_index .. " does not exist: this item has " .. num_nodes .. " node(s)" }
  elseif graph:SetLUT(node_index, lut_path) then
    changed[#changed + 1] = id
  else
    failed[#failed + 1] = { unique_id = id, error = "SetLUT returned false" }
  end
end
return { ok = true, timeline = tl:GetName(), node_index = node_index, lut_path = lut_path, changed = changed, failed = failed }
`;
}

/**
 * apply_cdl: TimelineItem:SetCDL({NodeIndex, Slope, Offset, Power, Saturation}) on items found by
 * unique_id. Unlike SetLUT, the .pyi documents no nodeIndex bound for SetCDL, so this never
 * pre-checks one (trusts the returned bool, like every other "no bound documented" call in this
 * file). Measured live (docs/api-inventory.md, Phase 5): the RGB fields round-trip through
 * GetCDL with float noise on Saturation specifically, the same %.17g pattern documented elsewhere.
 */
export function applyCdlSnippet(
  uniqueIds: readonly string[],
  nodeIndex: number,
  slope: readonly [number, number, number],
  offset: readonly [number, number, number],
  power: readonly [number, number, number],
  saturation: number,
): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local cdl = { NodeIndex = ${luaInt(nodeIndex)}, Slope = ${luaCdlTriplet(slope)}, Offset = ${luaCdlTriplet(offset)}, Power = ${luaCdlTriplet(power)}, Saturation = ${luaNumber(saturation)} }
local changed, failed = {}, {}
for i = 1, #wanted do
  local id = wanted[i]
  local item = found_by_id[id]
  if item:SetCDL(cdl) then
    changed[#changed + 1] = id
  else
    failed[#failed + 1] = { unique_id = id, error = "SetCDL returned false" }
  end
end
return { ok = true, timeline = tl:GetName(), node_index = cdl.NodeIndex, slope = cdl.Slope, offset = cdl.Offset, power = cdl.Power, saturation = cdl.Saturation, changed = changed, failed = failed }
`;
}

/**
 * apply_look: Graph:ApplyGradeFromDRX(path, gradeMode, applyToAllLayers, keyframeMode) on items
 * found by unique_id. gradeMode is a plain literal per the .pyi's own docstring (0=no keyframes,
 * 1=source timecode aligned, 2=start frames aligned), not a resolve.* constant. keyframeMode is
 * resolve.KEYFRAME_MODE_* (measured live, docs/api-inventory.md Phase 5: ALL=0, COLOR=1, SIZING=2).
 */
export function applyLookSnippet(
  uniqueIds: readonly string[],
  drxPath: string,
  gradeMode: 0 | 1 | 2,
  applyToAllLayers: boolean,
  keyframeMode: number,
): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local drx_path = ${luaString(drxPath)}
local grade_mode = ${luaInt(gradeMode)}
local apply_to_all_layers = ${luaBool(applyToAllLayers)}
local keyframe_mode = ${luaInt(keyframeMode)}
local changed, failed = {}, {}
for i = 1, #wanted do
  local id = wanted[i]
  local item = found_by_id[id]
  local graph = item:GetNodeGraph()
  if graph:ApplyGradeFromDRX(drx_path, grade_mode, apply_to_all_layers, keyframe_mode) then
    changed[#changed + 1] = id
  else
    failed[#failed + 1] = { unique_id = id, error = "ApplyGradeFromDRX returned false" }
  end
end
return { ok = true, timeline = tl:GetName(), drx_path = drx_path, changed = changed, failed = failed }
`;
}

/**
 * copy_grade: TimelineItem:CopyGrades(tgtTimelineItems) — one bool for the whole batch (the .pyi
 * gives no per-target result), so this reports ok/error for the call as a whole rather than a
 * changed/failed list.
 */
export function copyGradeSnippet(sourceId: string, targetIds: readonly string[]): string {
  return `${PRELUDE}${NEED_TIMELINE}local source_id = ${luaString(sourceId)}
local target_ids = ${luaStringList(targetIds)}
local wanted = { source_id }
for i = 1, #target_ids do wanted[#wanted + 1] = target_ids[i] end
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local source_item = found_by_id[source_id]
local targets = {}
for i = 1, #target_ids do targets[i] = found_by_id[target_ids[i]] end
if not source_item:CopyGrades(targets) then
  return { ok = false, error = "CopyGrades returned false", source_unique_id = source_id, target_unique_ids = target_ids }
end
return { ok = true, timeline = tl:GetName(), source_unique_id = source_id, target_unique_ids = target_ids }
`;
}

export type GradeVersionAction = 'list' | 'add' | 'load' | 'delete' | 'rename';

/**
 * manage_grade_versions: TimelineItem:GetVersionNameList/AddVersion/LoadVersionByName/
 * DeleteVersionByName/RenameVersionByName (versionType: 0=local, 1=remote, per the .pyi).
 * Measured live (docs/api-inventory.md, Phase 5): AddVersion does **not** enforce unique names (two
 * calls with the same name both return true and both appear in GetVersionNameList); and
 * DeleteVersionByName returned **false** on a version that was also the currently-loaded one,
 * then **true** once a different version was loaded first — load a different version before
 * deleting the one you are on.
 */
export function manageGradeVersionsSnippet(
  uniqueId: string,
  action: GradeVersionAction,
  versionType: number,
  versionName?: string,
  newName?: string,
): string {
  const prelude = `${PRELUDE}${NEED_TIMELINE}local wanted_id = ${luaString(uniqueId)}
${FIND_TIMELINE_ITEM}local item = find_timeline_item(wanted_id)
if not item then return { ok = false, error = "timeline item not found by unique_id: " .. wanted_id } end
local version_type = ${luaInt(versionType)}
local function versions() return item:GetVersionNameList(version_type) or {} end
`;
  const name = luaString(versionName ?? '');
  if (action === 'list') {
    return `${prelude}return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, action = "list", versions = versions() }
`;
  }
  if (action === 'add') {
    return `${prelude}if not item:AddVersion(${name}, version_type) then
  return { ok = false, error = "AddVersion returned false", timeline = tl:GetName(), unique_id = wanted_id, action = "add", version_name = ${name}, versions = versions() }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, action = "add", version_name = ${name}, versions = versions() }
`;
  }
  if (action === 'load') {
    return `${prelude}if not item:LoadVersionByName(${name}, version_type) then
  return { ok = false, error = "LoadVersionByName returned false: no version by that name, or it is ambiguous among duplicate-named versions", timeline = tl:GetName(), unique_id = wanted_id, action = "load", version_name = ${name}, versions = versions() }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, action = "load", version_name = ${name}, versions = versions() }
`;
  }
  if (action === 'delete') {
    return `${prelude}if not item:DeleteVersionByName(${name}, version_type) then
  return { ok = false, error = "DeleteVersionByName returned false: measured to fail on the currently active/loaded version (load a different one first) or an unknown name", timeline = tl:GetName(), unique_id = wanted_id, action = "delete", version_name = ${name}, versions = versions() }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, action = "delete", version_name = ${name}, versions = versions() }
`;
  }
  const newNameLit = luaString(newName ?? '');
  return `${prelude}if not item:RenameVersionByName(${name}, ${newNameLit}, version_type) then
  return { ok = false, error = "RenameVersionByName returned false", timeline = tl:GetName(), unique_id = wanted_id, action = "rename", version_name = ${name}, new_name = ${newNameLit}, versions = versions() }
end
return { ok = true, timeline = tl:GetName(), unique_id = wanted_id, action = "rename", version_name = ${name}, new_name = ${newNameLit}, versions = versions() }
`;
}

/**
 * reset_grades: Graph:ResetAllGrades() on items found by unique_id. Measured live
 * (docs/api-inventory.md, Phase 5) working on a media-backed item. Requires confirm (the plan's
 * own table tags only this Phase 5 tool with it): unlike a LUT/CDL/look, which overwrite the same
 * slot and are reversible by applying something else, this wipes every node back to identity with
 * no equivalent "undo" call.
 */
export function resetGradesSnippet(uniqueIds: readonly string[]): string {
  return `${PRELUDE}${NEED_TIMELINE}local wanted = ${luaStringList(uniqueIds)}
${FIND_TIMELINE_ITEMS_MULTI}if #missing > 0 then
  return { ok = false, error = "timeline item(s) not found by unique_id: " .. table.concat(missing, ", "), missing = missing }
end
local changed, failed = {}, {}
for i = 1, #wanted do
  local id = wanted[i]
  local item = found_by_id[id]
  local graph = item:GetNodeGraph()
  if graph:ResetAllGrades() then
    changed[#changed + 1] = id
  else
    failed[#failed + 1] = { unique_id = id, error = "ResetAllGrades returned false" }
  end
end
return { ok = true, timeline = tl:GetName(), changed = changed, failed = failed }
`;
}
