// Shared test rig: an in-memory MCP client wired to createServer() with a recording StubBridge in
// place of the real one, so a tool test can canned-reply Lua requests and assert on the generated
// code. Split out of tools.test.ts (which was approaching its own line cap) so a new tool's test
// file (e.g. toolsTitles.test.ts) does not have to duplicate it.
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { InstallResult } from '../../src/bridgeInstall.js';
import { loadConfig } from '../../src/config.js';
import { DocsIndex } from '../../src/docsSearch.js';
import { silentLogger } from '../../src/log.js';
import type { Envelope } from '../../src/channel.js';
import { BridgeError, type Bridge, type BridgeStatus, type RequestOptions } from '../../src/protocol.js';
import { createServer, type ServerDeps } from '../../src/server.js';
import type { RequestOp } from '../../src/lua.js';
import { BRIDGE_TAG } from './fakeBridge.js';
import { makeTempDirs, type TempDirs } from './tmp.js';

export { BridgeError };
export type Canned = Partial<Envelope> | ((op: RequestOp, opts: RequestOptions) => Partial<Envelope>) | Error;

export class StubBridge implements Bridge {
  calls: Array<{ op: RequestOp; opts: RequestOptions }> = [];
  queue: Canned[] = [];
  statusResult: BridgeStatus = { alive: false, reason: 'never_started', detail: 'bridge not running (never started)', lock: { path: '/x/lock', owned: true }, state_dir: '/x' };

  reply(...items: Canned[]): this {
    this.queue.push(...items);
    return this;
  }

  async request(op: RequestOp, opts: RequestOptions): Promise<Envelope> {
    this.calls.push({ op, opts });
    const next = this.queue.shift();
    if (next === undefined) throw new Error(`StubBridge: no canned reply for ${op}`);
    if (next instanceof Error) throw next;
    const partial = typeof next === 'function' ? next(op, opts) : next;
    return { v: 1, id: 'id1', session: 'sess', op, ok: true, bridge: BRIDGE_TAG, result: null, ...partial };
  }

  async status(): Promise<BridgeStatus> {
    return this.statusResult;
  }

  lastCode(): string {
    return this.calls[this.calls.length - 1]?.opts.code ?? '';
  }
}

export interface Rig {
  client: Client;
  bridge: StubBridge;
  dirs: TempDirs;
  install: InstallResult;
  close(): Promise<void>;
}

export async function rig(bridge: Bridge = new StubBridge(), env: NodeJS.ProcessEnv = {}, extra: Pick<ServerDeps, 'onToolFailure' | 'onToolError'> = {}): Promise<Rig> {
  const dirs = await makeTempDirs();
  const config = loadConfig({ RLB_STATE_DIR: dirs.stateDir, RLB_DOCS_DIR: dirs.docsDir, RLB_SCRIPTS_DIR: dirs.scriptsDir, ...env }, dirs.root);
  const install: InstallResult = { outcome: 'up_to_date', message: 'current', scripts_dir: dirs.scriptsDir, state_dir: dirs.stateDir, files: [], checked_at: 'now' };
  const server = createServer({ config, bridge, docs: new DocsIndex(config.docsDir), install: async () => install, logger: silentLogger, logFile: path.join(dirs.stateDir, 'server.log'), ...extra });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'rlb-test', version: '0.0.0' });
  await server.connect(st);
  await client.connect(ct);
  return {
    client,
    bridge: bridge as StubBridge,
    dirs,
    install,
    close: async () => {
      await client.close();
      await server.close();
      await dirs.cleanup();
    },
  };
}

export function structured(r: { structuredContent?: unknown }): Record<string, unknown> {
  return (r.structuredContent ?? {}) as Record<string, unknown>;
}

export function text(r: { content: unknown }): string {
  const first = (r.content as Array<{ type: string; text?: string }>)[0];
  return first?.text ?? '';
}
