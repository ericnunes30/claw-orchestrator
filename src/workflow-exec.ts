/**
 * Headless workflow executor + engine CLI version probe.
 *
 * Runs a WorkflowSpec directly in-process via SessionManager + RunKernel
 * without starting EmbeddedServer, binding a TCP port, or writing secrets to
 * disk. Emits one NDJSON event per line on stdout; diagnostics go to stderr.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execEngine } from './engine-spawn.js';
import {
  clawoVersion,
  knownEngineVersion,
  knownVersionOfEngine,
  noteEngineVersion,
  parseCliVersion,
} from './provenance.js';
import { createStderrLogger, type Logger } from './logger.js';
import type { NodeRuntimeOverride, StartOptions } from './kernel/engine.js';
import type { KernelEvent, NodeSpec, NodeUsage, RunRecord, WorkflowSpec } from './kernel/types.js';
import type { RunLedgerRow } from './run-ledger.js';

export const VERSION_PROBE_TIMEOUT_MS = 2_000;
const CANCEL_GRACE_MS = 2_000;

export type VersionEngineKey = 'opencode' | 'claude' | 'codex' | 'gemini';

export interface EngineVersionInfo {
  binary: string;
  version: string | null;
  status: 'ok' | 'unknown' | 'missing' | 'timeout' | 'error';
  error?: string;
}

export interface ClawoVersionsReport {
  clawoVersion: string;
  engines: Record<VersionEngineKey, EngineVersionInfo>;
}

export interface WorkflowExecPayload {
  spec: WorkflowSpec;
  secrets?: Record<string, unknown>;
  nodeOverrides?: Record<string, NodeRuntimeOverride>;
}

export type WorkflowUsage = NodeUsage;

export type WorkflowExecNdjsonEvent =
  | {
      type: 'run_started';
      runId: string;
      clawoVersion: string;
      at: string;
    }
  | {
      type: 'node_started';
      nodeId: string;
      kind: string;
      engine?: string;
      model?: string;
      at: string;
    }
  | {
      type: 'node_turn';
      nodeId: string;
      agent?: string;
      engine?: string;
      model?: string;
      cliVersion?: string;
      usage: WorkflowUsage;
      text: string;
      errors: string[];
      at: string;
    }
  | {
      type: 'node_finished';
      nodeId: string;
      state: 'succeeded' | 'failed' | 'skipped' | 'cancelled';
      error?: string;
      output?: string;
      at: string;
    }
  | {
      type: 'run_finished';
      runId: string;
      state: 'completed' | 'failed' | 'cancelled';
      outcome: string;
      error?: string;
      usage: WorkflowUsage;
      clawoVersion: string;
      cliVersions: Record<string, string>;
      errors: string[];
      at: string;
    };

export interface WorkflowExecOptions {
  cwd: string;
  runId?: string;
  stateDir?: string;
  timeoutMs?: number;
  stdin?: boolean;
}

export interface ProbeVersionsOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  exec?: (bin: string, args: string[], opts: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
}

export function engineVersionBinaries(env: NodeJS.ProcessEnv = process.env): Record<VersionEngineKey, string> {
  return {
    opencode: env.OPENCODE_BIN?.trim() || 'opencode',
    claude: env.CLAUDE_BIN?.trim() || env.CLAUDE_ACP_BIN?.trim() || 'claude',
    codex: env.CODEX_BIN?.trim() || 'codex',
    gemini: env.GEMINI_ACP_BIN?.trim() || env.GEMINI_BIN?.trim() || 'gemini',
  };
}

export async function probeEngineVersions(opts: ProbeVersionsOptions = {}): Promise<ClawoVersionsReport> {
  const binaries = engineVersionBinaries(opts.env);
  const timeout = opts.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS;
  const runExec = opts.exec ?? ((bin, args, o) => execEngine(bin, args, o));

  const entries = Object.entries(binaries) as Array<[VersionEngineKey, string]>;
  const results = await Promise.all(
    entries.map(async ([key, binary]): Promise<[VersionEngineKey, EngineVersionInfo]> => {
      try {
        const res = await runExec(binary, ['--version'], { timeout });
        const version = parseCliVersion(`${res.stdout}\n${res.stderr}`) ?? null;
        return [key, { binary, version, status: version ? 'ok' : 'unknown' }];
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/timed out/i.test(message)) {
          return [key, { binary, version: null, status: 'timeout', error: message }];
        }
        if (/ENOENT|not found/i.test(message)) {
          return [key, { binary, version: null, status: 'missing', error: message }];
        }
        return [key, { binary, version: null, status: 'error', error: message }];
      }
    }),
  );

  const engines = Object.fromEntries(results) as Record<VersionEngineKey, EngineVersionInfo>;
  return {
    clawoVersion: clawoVersion(),
    engines,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseWorkflowExecPayload(raw: string): WorkflowExecPayload {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('stdin payload is empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`stdin payload is not valid JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('stdin payload must be a JSON object { spec, secrets?, nodeOverrides? }');
  }
  if (!isPlainObject(parsed.spec) || typeof parsed.spec.name !== 'string' || !Array.isArray(parsed.spec.nodes)) {
    throw new Error('stdin payload.spec must be a WorkflowSpec with name and nodes');
  }
  if (parsed.secrets !== undefined && !isPlainObject(parsed.secrets)) {
    throw new Error('stdin payload.secrets must be an object when provided');
  }
  if (parsed.nodeOverrides !== undefined && !isPlainObject(parsed.nodeOverrides)) {
    throw new Error('stdin payload.nodeOverrides must be an object when provided');
  }
  return {
    spec: parsed.spec as unknown as WorkflowSpec,
    ...(parsed.secrets ? { secrets: parsed.secrets } : {}),
    ...(parsed.nodeOverrides ? { nodeOverrides: parsed.nodeOverrides as Record<string, NodeRuntimeOverride> } : {}),
  };
}

function resolveWithExistingAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    const real = fs.realpathSync(cur);
    return path.join(real, ...parts);
  } catch {
    return abs;
  }
}

export function validateStateDirOutsideCwd(stateDir: string, cwd: string): string {
  const resolvedState = resolveWithExistingAncestor(stateDir);
  const resolvedCwd = resolveWithExistingAncestor(cwd);
  const normState = process.platform === 'win32' ? resolvedState.toLowerCase() : resolvedState;
  const normCwd = process.platform === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
  const rel = path.relative(normCwd, normState);
  const isSame = normState === normCwd;
  const isDescendant = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (isSame || isDescendant) {
    throw new Error(`--state-dir (${path.resolve(stateDir)}) must not be equal to or inside --cwd (${path.resolve(cwd)})`);
  }
  return path.resolve(stateDir);
}

export function configureWorkflowStateDir(stateDir: string | undefined, cwd?: string): string | undefined {
  if (!stateDir) return undefined;
  const resolved = cwd ? validateStateDirOutsideCwd(stateDir, cwd) : path.resolve(stateDir);
  fs.mkdirSync(resolved, { recursive: true });
  process.env.CLAWO_WF_DIR = resolved;
  process.env.CLAWO_SESSIONS_DIR = path.join(resolved, '.sessions');
  process.env.CLAWO_RUNS_DIR = path.join(resolved, '.runs');
  process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(resolved, '.forum-spool');
  process.env.CLAWO_SWARMS_DIR = path.join(resolved, '.swarms');
  process.env.CLAWO_WORKTREES_DIR = path.join(resolved, '.worktrees');
  return resolved;
}

export function emptyUsage(): WorkflowUsage {
  return {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function addUsage(target: WorkflowUsage, delta: Partial<WorkflowUsage>): void {
  target.costUsd += delta.costUsd ?? 0;
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.reasoningTokens += delta.reasoningTokens ?? 0;
  target.cacheReadTokens += delta.cacheReadTokens ?? 0;
  target.cacheWriteTokens += delta.cacheWriteTokens ?? 0;
}

function nodeBindingMeta(node: NodeSpec | undefined): { engine?: string; model?: string; acpAgent?: string } {
  if (!node) return {};
  if (node.kind === 'agent' || node.kind === 'goal') {
    return {
      ...(node.engine ? { engine: node.engine } : {}),
      ...(node.model ? { model: node.model } : {}),
      ...(node.acpAgent ? { acpAgent: node.acpAgent } : {}),
    };
  }
  if (node.kind === 'swarm') {
    return {
      ...(node.coordinator?.engine ? { engine: node.coordinator.engine } : {}),
      ...(node.coordinator?.model ? { model: node.coordinator.model } : {}),
      ...(node.coordinator?.acpAgent ? { acpAgent: node.coordinator.acpAgent } : {}),
    };
  }
  if (node.kind === 'map') {
    return {
      ...(node.agent?.engine ? { engine: node.agent.engine } : {}),
      ...(node.agent?.model ? { model: node.agent.model } : {}),
      ...(node.agent?.acpAgent ? { acpAgent: node.agent.acpAgent } : {}),
    };
  }
  if (node.kind === 'fanout' || node.kind === 'council') {
    const first = node.agents?.[0];
    return {
      ...(first?.engine ? { engine: first.engine } : {}),
      ...(first?.model ? { model: first.model } : {}),
      ...(first?.acpAgent ? { acpAgent: first.acpAgent } : {}),
    };
  }
  if (node.kind === 'verifier' && node.fixer) {
    return {
      ...(node.fixer.engine ? { engine: node.fixer.engine } : {}),
      ...(node.fixer.model ? { model: node.fixer.model } : {}),
      ...(node.fixer.acpAgent ? { acpAgent: node.fixer.acpAgent } : {}),
    };
  }
  return {};
}

function engineBinaryFor(engine: string | undefined, acpAgent?: string): string | undefined {
  if (!engine) return undefined;
  const binaries = engineVersionBinaries();
  if (engine === 'opencode') return binaries.opencode;
  if (engine === 'claude') return binaries.claude;
  if (engine === 'codex' || engine === 'codex-app') return binaries.codex;
  if (engine === 'gemini') return binaries.gemini;
  if (engine === 'acp' && acpAgent === 'gemini-acp') return binaries.gemini;
  return undefined;
}

export function sessionMatchesNodeId(
  sessionName: string,
  runId: string,
  nodeId: string,
  specNode?: NodeSpec,
): boolean {
  if (specNode?.kind === 'agent' && specNode.sessionName && sessionName === specNode.sessionName) {
    return true;
  }
  if (sessionName === `${runId}-${nodeId}`) return true;
  const prefix = `${runId}-${nodeId}-`;
  if (!sessionName.startsWith(prefix)) return false;
  const rest = sessionName.slice(prefix.length);
  return /^(?:v\d+a\d+|a\d+)(?:-|$)/.test(rest);
}

export interface NodeTimeWindow {
  startedAtMs: number;
  endedAtMs?: number;
}

export function ledgerRowMatchesNode(
  row: Pick<RunLedgerRow, 'session' | 'ts' | 'nodeKind'>,
  runId: string,
  nodeId: string,
  allNodes: readonly NodeSpec[],
  window?: NodeTimeWindow,
): boolean {
  const specNode = allNodes.find((n) => n.id === nodeId);
  if (sessionMatchesNodeId(row.session, runId, nodeId, specNode)) {
    return true;
  }
  // Never attribute a row whose session name explicitly belongs to a sibling node.
  for (const other of allNodes) {
    if (other.id !== nodeId && sessionMatchesNodeId(row.session, runId, other.id, other)) {
      return false;
    }
  }
  if (!window) return false;
  const rowTsMs = Date.parse(row.ts);
  if (Number.isNaN(rowTsMs)) return false;
  const inWindow = rowTsMs >= window.startedAtMs && (window.endedAtMs === undefined || rowTsMs <= window.endedAtMs);
  if (!inWindow) return false;
  if (row.nodeKind && specNode && row.nodeKind !== specNode.kind) return false;
  return specNode?.kind === 'swarm' || specNode?.kind === 'council' || !row.session.startsWith(`${runId}-`);
}

async function readAllStdin(stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface RunWorkflowExecDeps {
  writeLine?: (line: string) => void;
  logger?: Logger;
  stdinText?: string;
  onKernelReady?: (ctx: {
    kernel: import('./kernel/engine.js').RunKernel;
    manager: import('./session-manager.js').SessionManager;
  }) => void;
}

export async function runWorkflowExec(
  payload: WorkflowExecPayload,
  opts: WorkflowExecOptions,
  deps: RunWorkflowExecDeps = {},
): Promise<number> {
  const resolvedCwd = path.resolve(opts.cwd);
  configureWorkflowStateDir(opts.stateDir, resolvedCwd);
  process.env.CLAWO_HEADLESS = '1';

  const logger = deps.logger ?? createStderrLogger('workflow-exec');
  const writeLine = deps.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  const emit = (ev: WorkflowExecNdjsonEvent): void => {
    writeLine(JSON.stringify(ev));
  };

  // Dynamic imports so CLAWO_WF_DIR / CLAWO_SESSIONS_DIR / CLAWO_RUNS_DIR /
  // CLAWO_SWARMS_DIR / CLAWO_WORKTREES_DIR take effect before store/SessionManager resolve paths.
  const [{ SessionManager }, { RunKernel }, { registerDefaultExecutors }, { readNodeOutput }, { readRunLedger }] =
    await Promise.all([
      import('./session-manager.js'),
      import('./kernel/engine.js'),
      import('./kernel/nodes/index.js'),
      import('./kernel/store.js'),
      import('./run-ledger.js'),
    ]);

  const manager = new SessionManager({ disableTtyDelivery: true }, logger);
  const kernel = registerDefaultExecutors(new RunKernel({ manager, logger }));
  deps.onKernelReady?.({ kernel, manager });

  const resolvedRunId = opts.runId || `wf-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const version = clawoVersion();
  const turnUsageTotal = emptyUsage();
  const cliVersions: Record<string, string> = {};
  const errors: string[] = [];
  const nodeOutputs = new Map<string, string>();
  const nodeWindows = new Map<string, NodeTimeWindow>();
  const nodeTurnsEmitted = new Set<string>();
  const seenLedgerRows = new Set<string>();
  let currentRecord: RunRecord | undefined;
  let runStartedEmitted = false;
  let runFinishedEmitted = false;
  let runCompleted = false;
  let signalAborted = false;
  let kernelRunUsage: WorkflowUsage | undefined;
  let terminalRunTs: string | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOutError: string | undefined;
  let stopPromise: Promise<void> | undefined;
  let resolveRunDone: (() => void) | undefined;
  const runDonePromise = new Promise<void>((resolve) => {
    resolveRunDone = resolve;
  });

  const specNodes = (): readonly NodeSpec[] => currentRecord?.spec.nodes ?? payload.spec.nodes;
  const specNodeById = (nodeId: string): NodeSpec | undefined => specNodes().find((n) => n.id === nodeId);

  const resolveCachedCliVersion = (engine: string | undefined, acpAgent?: string): string | undefined => {
    if (!engine) return undefined;
    if (cliVersions[engine]) return cliVersions[engine];
    const bin = engineBinaryFor(engine, acpAgent);
    const fromBin = knownEngineVersion(bin);
    if (fromBin) {
      cliVersions[engine] = fromBin;
      return fromBin;
    }
    const fromEngine = knownVersionOfEngine(engine);
    if (fromEngine) {
      cliVersions[engine] = fromEngine;
      return fromEngine;
    }
    return undefined;
  };

  const warmCliVersion = async (engine: string | undefined, acpAgent?: string): Promise<string | undefined> => {
    const cached = resolveCachedCliVersion(engine, acpAgent);
    if (cached || !engine) return cached;
    const bin = engineBinaryFor(engine, acpAgent);
    if (!bin) return undefined;
    const read = await noteEngineVersion(bin, engine as never).catch(() => undefined);
    if (read) cliVersions[engine] = read;
    return read;
  };

  const recordError = (msg: string): void => {
    if (msg && !errors.includes(msg)) errors.push(msg);
  };

  const flushLedgerTurns = (runId: string, nodeId: string, text: string, nodeError?: string): void => {
    if (nodeTurnsEmitted.has(nodeId)) return;
    const rows = readRunLedger({ parent: runId, limit: Number.MAX_SAFE_INTEGER }, logger);
    const allNodes = specNodes();
    const window = nodeWindows.get(nodeId);
    for (const row of rows) {
      if (!ledgerRowMatchesNode(row, runId, nodeId, allNodes, window)) continue;
      const key = `${row.ts}|${row.session}|${row.turn}`;
      if (seenLedgerRows.has(key)) continue;
      seenLedgerRows.add(key);
      const turnUsage: WorkflowUsage = {
        costUsd: row.costUsd || 0,
        inputTokens: row.tokensIn || 0,
        outputTokens: row.tokensOut || 0,
        reasoningTokens: 0,
        cacheReadTokens: row.cachedTokens || 0,
        cacheWriteTokens: 0,
      };
      addUsage(turnUsageTotal, turnUsage);
      const cliVer = row.engineVersion ?? resolveCachedCliVersion(row.engine);
      if (row.engine && cliVer) cliVersions[row.engine] = cliVer;
      const turnErrors = row.error ? [row.error] : !row.ok && nodeError ? [nodeError] : [];
      for (const e of turnErrors) recordError(e);
      emit({
        type: 'node_turn',
        nodeId,
        engine: row.engine,
        ...(row.model ? { model: row.model } : {}),
        ...(cliVer ? { cliVersion: cliVer } : {}),
        usage: turnUsage,
        text,
        errors: turnErrors,
        at: row.ts,
      });
    }
  };

  const onKernelEvent = (payloadEvent: { runId: string; event: KernelEvent }): void => {
    const { runId, event } = payloadEvent;
    if (runId !== resolvedRunId) return;

    if (event.type === 'run_created') {
      if (!runStartedEmitted) {
        runStartedEmitted = true;
        emit({
          type: 'run_started',
          runId,
          clawoVersion: version,
          at: event.ts,
        });
      }
      return;
    }

    if (event.type === 'node_output') {
      nodeOutputs.set(event.node, event.text);
      return;
    }

    if (event.type === 'node_turn') {
      nodeTurnsEmitted.add(event.node);
      addUsage(turnUsageTotal, event.usage);
      const specNode = specNodeById(event.node);
      const meta = nodeBindingMeta(specNode);
      const engine = event.engine ?? meta.engine;
      const model = event.model ?? meta.model;
      const cliVer = event.cliVersion ?? resolveCachedCliVersion(engine, meta.acpAgent);
      if (engine && cliVer) cliVersions[engine] = cliVer;
      const turnErrors = event.errors ?? [];
      for (const e of turnErrors) recordError(e);
      emit({
        type: 'node_turn',
        nodeId: event.node,
        ...(event.agent ? { agent: event.agent } : {}),
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
        ...(cliVer ? { cliVersion: cliVer } : {}),
        usage: event.usage,
        text: event.text ?? nodeOutputs.get(event.node) ?? '',
        errors: turnErrors,
        at: event.ts,
      });
      return;
    }

    if (event.type === 'run_state') {
      if (event.usage) kernelRunUsage = event.usage;
      if (event.state === 'completed' || event.state === 'failed' || event.state === 'cancelled') {
        terminalRunTs = event.ts;
      }
      return;
    }

    if (event.type === 'node_state') {
      const specNode = specNodeById(event.node);
      const meta = nodeBindingMeta(specNode);
      if (event.state === 'running') {
        const startedMs = Date.parse(event.ts);
        nodeWindows.set(event.node, { startedAtMs: Number.isNaN(startedMs) ? Date.now() : startedMs });
        emit({
          type: 'node_started',
          nodeId: event.node,
          kind: specNode?.kind ?? 'agent',
          ...(meta.engine ? { engine: meta.engine } : {}),
          ...(meta.model ? { model: meta.model } : {}),
          at: event.ts,
        });
        return;
      }

      if (
        event.state === 'succeeded' ||
        event.state === 'failed' ||
        event.state === 'skipped' ||
        event.state === 'cancelled'
      ) {
        const prevWin = nodeWindows.get(event.node);
        const endedMs = Date.parse(event.ts);
        if (prevWin) {
          prevWin.endedAtMs = Number.isNaN(endedMs) ? Date.now() : endedMs;
        }
        const output = nodeOutputs.get(event.node) ?? readNodeOutput(runId, event.node);
        flushLedgerTurns(runId, event.node, output ?? '', event.error);
        if (event.error) recordError(event.error);
        emit({
          type: 'node_finished',
          nodeId: event.node,
          state: event.state,
          ...(event.error ? { error: event.error } : {}),
          ...(output !== undefined ? { output } : {}),
          at: event.ts,
        });
      }
    }
  };

  kernel.on('kernel-event', onKernelEvent);

  const stopAll = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        if (!runCompleted) {
          try {
            kernel.cancel(resolvedRunId);
          } catch {
            // Best-effort cancellation on shutdown.
          }
          await Promise.race([
            runDonePromise,
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, CANCEL_GRACE_MS);
              if (typeof timer.unref === 'function') timer.unref();
            }),
          ]);
        }
        const maybeStopAll = (manager as unknown as { stopAll?: () => Promise<void> | void }).stopAll;
        if (typeof maybeStopAll === 'function') {
          await Promise.resolve(maybeStopAll.call(manager)).catch(() => undefined);
        } else {
          await manager.shutdown().catch(() => undefined);
        }
      })();
    }
    return stopPromise;
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    if (signalAborted) return;
    signalAborted = true;
    logger.warn(`[workflow-exec] received ${sig}, cancelling run and stopping sessions`);
    void stopAll();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const startOpts: StartOptions = {
      cwd: resolvedCwd,
      runId: resolvedRunId,
      ...(payload.secrets ? { secrets: payload.secrets } : {}),
      ...(payload.nodeOverrides ? { nodeOverrides: payload.nodeOverrides } : {}),
    };

    const started = await kernel.start(payload.spec, startOpts);
    currentRecord = started;

    if (signalAborted) {
      kernel.cancel(resolvedRunId);
    }

    if (!runStartedEmitted) {
      runStartedEmitted = true;
      emit({
        type: 'run_started',
        runId: started.runId,
        clawoVersion: version,
        at: started.createdAt,
      });
    }

    // Warm engine CLI versions in parallel, bounded by VERSION_PROBE_TIMEOUT_MS before closing run_finished.
    const warmPromises = started.spec.nodes.map((n) => {
      const meta = nodeBindingMeta(n);
      return warmCliVersion(meta.engine, meta.acpAgent);
    });

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOutError = `workflow timed out after ${opts.timeoutMs}ms`;
        recordError(timedOutError);
        kernel.cancel(started.runId);
      }, opts.timeoutMs);
      if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
    }

    const done = (await kernel.wait(started.runId)) ?? started;
    runCompleted = true;
    currentRecord = done;

    if (warmPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(warmPromises),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, VERSION_PROBE_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      for (const n of done.spec.nodes) {
        const meta = nodeBindingMeta(n);
        resolveCachedCliVersion(meta.engine, meta.acpAgent);
      }
    }

    const finalUsage = kernelRunUsage ?? done.usage ?? turnUsageTotal;
    if (finalUsage.costUsd === 0 && typeof done.costUsd === 'number' && done.costUsd > 0) {
      finalUsage.costUsd = done.costUsd;
    }

    const finalState =
      done.state === 'completed' ? 'completed' : done.state === 'cancelled' ? 'cancelled' : 'failed';
    const finalError = timedOutError ?? done.error;
    if (finalError) recordError(finalError);

    if (!runFinishedEmitted) {
      runFinishedEmitted = true;
      emit({
        type: 'run_finished',
        runId: done.runId,
        state: finalState,
        outcome: done.outcome,
        ...(finalError ? { error: finalError } : {}),
        usage: finalUsage,
        clawoVersion: version,
        cliVersions,
        errors,
        at: done.endedAt ?? terminalRunTs ?? new Date().toISOString(),
      });
    }

    return finalState === 'completed' ? 0 : 1;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    resolveRunDone?.();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    kernel.removeListener('kernel-event', onKernelEvent);
    await stopAll();
  }
}

export async function runWorkflowExecCommand(
  opts: WorkflowExecOptions,
  deps: RunWorkflowExecDeps = {},
): Promise<number> {
  const raw = deps.stdinText ?? (await readAllStdin());
  const payload = parseWorkflowExecPayload(raw);
  return runWorkflowExec(payload, opts, deps);
}
