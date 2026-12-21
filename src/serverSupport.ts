// Result/schema helpers shared by server.ts and serverColor.ts, split out to keep server.ts under
// its self-imposed line cap (CLAUDE.md). No tool registration lives here, only plumbing.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { type CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Envelope } from './channel.js';
import { BridgeError } from './protocol.js';

export type ToolResult = CallToolResult;

// ---- result helpers -------------------------------------------------------------------------

export function ok(obj: Record<string, unknown>, note?: string): ToolResult {
  const json = JSON.stringify(obj, null, 2);
  return { content: [{ type: 'text', text: note ? `${note}\n${json}` : json }], structuredContent: obj };
}

export function fail(text: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], structuredContent: { ok: false, error: text, ...extra }, isError: true };
}

export function errorText(err: unknown): string {
  if (err instanceof BridgeError) return err.text;
  if (err instanceof Error) return `internal error: ${err.message}`;
  return `internal error: ${String(err)}`;
}

export function failFrom(err: unknown): ToolResult {
  if (err instanceof BridgeError) return fail(err.text, { kind: err.kind, ...err.details });
  return fail(errorText(err));
}

/** Resolve "lists" arrive as JSON arrays, or as `{}` when empty and unflagged (CLAUDE.md). */
export function asList<T = unknown>(x: unknown): T[] {
  return Array.isArray(x) ? (x as T[]) : [];
}

export function chunkError(env: Envelope): string {
  if (typeof env.error === 'string') return env.error;
  if (env.error === undefined || env.error === null) return 'unknown error';
  try {
    return JSON.stringify(env.error);
  } catch {
    return String(env.error);
  }
}

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** "/Footage/Day 1" -> ["Footage", "Day 1"]; "/" or "" -> []; an empty segment (e.g. "//") is an error. */
export function parseBinPath(binPath: string): string[] | { error: string } {
  const trimmed = binPath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = trimmed === '' ? [] : trimmed.split('/');
  if (segments.some((s) => s === '')) return { error: `bin_path ${JSON.stringify(binPath)} has an empty segment; use "/" between bin names, e.g. "/Footage/Day 1"` };
  return segments;
}

/** The extensions actually found under the measured system LUT folder (CLAUDE.md, Resolve: measured facts); .xml sidecars there are descriptors, not LUTs Graph:SetLUT accepts, so they are excluded. */
const LUT_EXTENSIONS = new Set(['.cube', '.ilut', '.olut', '.dat']);

export async function dirExists(dir: string): Promise<boolean> {
  try {
    return (await fsp.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** Recursively lists LUT files under `dir` (vendor subfolders are real, measured up to two levels deep). Returns [] if `dir` does not exist or is unreadable; never throws. */
export async function walkLutDir(dir: string, maxFiles = 5000): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && LUT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out;
}

// ---- schemas ----------------------------------------------------------------------------------

export const offsetSchema = z.int().min(0).max(1_000_000).default(0).describe('Index of the first entry to return (0-based).');

export const anyRecord = z.record(z.string(), z.unknown());
