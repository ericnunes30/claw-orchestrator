import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureWorkflowStateDir,
  engineVersionBinaries,
  ledgerRowMatchesNode,
  parseWorkflowExecPayload,
  probeEngineVersions,
  runWorkflowExec,
  validateStateDirOutsideCwd,
  type WorkflowExecNdjsonEvent,
} from '../workflow-exec.js';
import { nullLogger } from '../logger.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.ts');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function runCli(
  args: string[],
  opts: { stdin?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, CLI, ...args], {
      cwd: opts.cwd ?? ROOT,
      env: { ...process.env, ...opts.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

describe('probeEngineVersions & clawo versions', () => {
  it('respects OPENCODE_BIN, CLAUDE_BIN/CLAUDE_ACP_BIN, CODEX_BIN and GEMINI_ACP_BIN', () => {
    expect(
      engineVersionBinaries({
        OPENCODE_BIN: '/opt/oc',
        CLAUDE_ACP_BIN: '/opt/claude-acp',
        CODEX_BIN: '/opt/codex',
        GEMINI_ACP_BIN: '/opt/gemini',
      }),
    ).toEqual({
      opencode: '/opt/oc',
      claude: '/opt/claude-acp',
      codex: '/opt/codex',
      gemini: '/opt/gemini',
    });

    expect(
      engineVersionBinaries({
        CLAUDE_BIN: '/opt/claude',
        CLAUDE_ACP_BIN: '/opt/claude-acp',
      }).claude,
    ).toBe('/opt/claude');
  });

  it('probes all engines in parallel with 2s timeout and parses versions', async () => {
    const seenCalls: Array<{ bin: string; timeout?: number }> = [];
    const report = await probeEngineVersions({
      env: {
        OPENCODE_BIN: 'my-opencode',
        CLAUDE_BIN: 'my-claude',
        CODEX_BIN: 'my-codex',
        GEMINI_ACP_BIN: 'my-gemini',
      },
      exec: async (bin, args, o) => {
        expect(args).toEqual(['--version']);
        seenCalls.push({ bin, timeout: o.timeout });
        if (bin === 'my-opencode') return { stdout: 'opencode v2.6.4\n', stderr: '' };
        if (bin === 'my-claude') return { stdout: '2.1.352 (Claude Code)\n', stderr: '' };
        if (bin === 'my-codex') throw new Error('execEngine: timed out after 2000ms: my-codex');
        throw new Error('execEngine: spawn my-gemini ENOENT');
      },
    });

    expect(seenCalls).toHaveLength(4);
    expect(seenCalls.every((c) => c.timeout === 2000)).toBe(true);
    expect(report.clawoVersion).not.toBe('unknown');
    expect(report.engines.opencode).toEqual({ binary: 'my-opencode', version: '2.6.4', status: 'ok' });
    expect(report.engines.claude).toEqual({ binary: 'my-claude', version: '2.1.352', status: 'ok' });
    expect(report.engines.codex).toMatchObject({ binary: 'my-codex', version: null, status: 'timeout' });
    expect(report.engines.gemini).toMatchObject({ binary: 'my-gemini', version: null, status: 'missing' });
  });

  it('clawo versions --json returns structured JSON from CLI', async () => {
    const res = await runCli(['versions', '--json'], {
      env: {
        OPENCODE_BIN: 'nonexistent-opencode-bin-test',
        CLAUDE_BIN: 'nonexistent-claude-bin-test',
        CODEX_BIN: 'nonexistent-codex-bin-test',
        GEMINI_ACP_BIN: 'nonexistent-gemini-bin-test',
      },
    });
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      clawoVersion: string;
      engines: Record<string, { binary: string; version: string | null; status: string }>;
    };
    expect(parsed.clawoVersion).toBeTruthy();
    expect(Object.keys(parsed.engines).sort()).toEqual(['claude', 'codex', 'gemini', 'opencode']);
    expect(parsed.engines.opencode.binary).toBe('nonexistent-opencode-bin-test');
  }, 30_000);
});

describe('workflow-exec payload & state dir', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wf-exec-'));
    for (const key of [
      'CLAWO_WF_DIR',
      'CLAWO_SESSIONS_DIR',
      'CLAWO_RUNS_DIR',
      'CLAWO_FORUM_SPOOL_ROOT',
      'CLAWO_SWARMS_DIR',
      'CLAWO_WORKTREES_DIR',
      'CLAWO_HEADLESS',
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses valid { spec, secrets, nodeOverrides } and rejects invalid payloads', () => {
    const valid = parseWorkflowExecPayload(
      JSON.stringify({
        spec: { name: 'demo', nodes: [{ id: 'a', kind: 'router', routes: [] }] },
        secrets: { token: 'shh' },
        nodeOverrides: { a: { env: { API_KEY: 'secret' } } },
      }),
    );
    expect(valid.spec.name).toBe('demo');
    expect(valid.secrets).toEqual({ token: 'shh' });
    expect(valid.nodeOverrides?.a?.env).toEqual({ API_KEY: 'secret' });

    expect(() => parseWorkflowExecPayload('')).toThrow(/empty/);
    expect(() => parseWorkflowExecPayload('[]')).toThrow(/JSON object/);
    expect(() => parseWorkflowExecPayload('{"spec":{}}')).toThrow(/WorkflowSpec/);
  });

  it('configures CLAWO_WF_DIR to stateDir outside worktree', () => {
    const stateDir = path.join(tmpDir, 'state');
    configureWorkflowStateDir(stateDir);
    expect(process.env.CLAWO_WF_DIR).toBe(path.resolve(stateDir));
    expect(fs.existsSync(stateDir)).toBe(true);
  });

  it('executes a headless workflow via clawo workflow exec --stdin and emits NDJSON', async () => {
    const workDir = path.join(tmpDir, 'work');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'ok.txt'), 'hello\n');

    const payload = {
      spec: {
        name: 'headless-smoke',
        cwd: workDir,
        nodes: [
          {
            id: 'check',
            kind: 'verifier',
            contract: { checks: [{ type: 'file', path: 'ok.txt' }] },
          },
        ],
      },
      secrets: { topSecret: 'should-never-hit-disk' },
      nodeOverrides: { check: { env: { SECRET_ENV: 'never-persisted' } } },
    };

    const res = await runCli(
      ['workflow', 'exec', '--cwd', workDir, '--run-id', 'wf-headless-pass', '--state-dir', stateDir, '--stdin'],
      { stdin: JSON.stringify(payload) },
    );

    expect(res.code).toBe(0);
    const lines = res.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as WorkflowExecNdjsonEvent);

    expect(lines[0]).toMatchObject({ type: 'run_started', runId: 'wf-headless-pass' });
    expect(lines.some((e) => e.type === 'node_started' && e.nodeId === 'check' && e.kind === 'verifier')).toBe(true);
    expect(lines.some((e) => e.type === 'node_finished' && e.nodeId === 'check' && e.state === 'succeeded')).toBe(true);
    const finished = lines.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      runId: 'wf-headless-pass',
      state: 'completed',
      outcome: 'verified',
      errors: [],
    });

    // State was written to stateDir and secrets were never persisted
    const specFile = path.join(stateDir, 'wf-headless-pass', 'spec.json');
    const runFile = path.join(stateDir, 'wf-headless-pass', 'run.json');
    expect(fs.existsSync(specFile)).toBe(true);
    expect(fs.readFileSync(specFile, 'utf8')).not.toContain('should-never-hit-disk');
    expect(fs.readFileSync(runFile, 'utf8')).not.toContain('never-persisted');
  }, 60_000);

  it('exits with code 1 when verification fails', async () => {
    const workDir = path.join(tmpDir, 'work-fail');
    const stateDir = path.join(tmpDir, 'state-fail');
    fs.mkdirSync(workDir, { recursive: true });

    const payload = {
      spec: {
        name: 'headless-fail',
        cwd: workDir,
        nodes: [
          {
            id: 'check',
            kind: 'verifier',
            contract: { checks: [{ type: 'file', path: 'missing.txt' }] },
          },
        ],
      },
    };

    const res = await runCli(
      ['workflow', 'exec', '--cwd', workDir, '--run-id', 'wf-headless-fail', '--state-dir', stateDir, '--stdin'],
      { stdin: JSON.stringify(payload) },
    );

    expect(res.code).toBe(1);
    const lines = res.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as WorkflowExecNdjsonEvent);
    const finished = lines.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      runId: 'wf-headless-fail',
      state: 'failed',
      outcome: 'refuted',
    });
  }, 60_000);

  it('forwards nodeOverrides in-memory, emits node_turn with usage/cliVersion, and aggregates run_finished', async () => {
    const workDir = path.join(tmpDir, 'work-turn');
    const stateDir = path.join(tmpDir, 'state-turn');
    fs.mkdirSync(workDir, { recursive: true });

    const lines: WorkflowExecNdjsonEvent[] = [];
    let observedEnv: Record<string, string> | undefined;

    const exitCode = await runWorkflowExec(
      {
        spec: {
          name: 'agent-turn-smoke',
          cwd: workDir,
          nodes: [{ id: 'build', kind: 'agent', engine: 'codex', model: 'gpt-5.3-codex', prompt: 'hi' }],
        },
        nodeOverrides: {
          build: {
            env: { MY_SECRET_TOKEN: 'tok-xyz' },
            files: { '.codex/config.toml': 'model = "gpt-5.3-codex"\n' },
          },
        },
      },
      { cwd: workDir, runId: 'wf-node-turn', stateDir, stdin: true },
      {
        logger: nullLogger,
        writeLine: (line) => lines.push(JSON.parse(line) as WorkflowExecNdjsonEvent),
        onKernelReady: ({ kernel }) => {
          kernel.setExecutor('agent', async (node, ctx) => {
            observedEnv = ctx.getNodeOverride?.(node.id)?.env;
            const usage = {
              costUsd: 0.12,
              inputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 10,
              cacheReadTokens: 20,
              cacheWriteTokens: 5,
            };
            ctx.emit({
              ts: new Date().toISOString(),
              type: 'node_turn',
              node: node.id,
              engine: 'codex',
              model: 'gpt-5.3-codex',
              cliVersion: '0.179.0',
              usage,
              text: 'implemented fix',
              errors: [],
            });
            return { ok: true, output: 'implemented fix', costUsd: 0.12, usage };
          });
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(observedEnv).toEqual({ MY_SECRET_TOKEN: 'tok-xyz' });
    const turn = lines.find((e) => e.type === 'node_turn');
    expect(turn).toMatchObject({
      type: 'node_turn',
      nodeId: 'build',
      engine: 'codex',
      model: 'gpt-5.3-codex',
      cliVersion: '0.179.0',
      usage: {
        costUsd: 0.12,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 10,
        cacheReadTokens: 20,
        cacheWriteTokens: 5,
      },
      text: 'implemented fix',
      errors: [],
    });
    const finished = lines.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      runId: 'wf-node-turn',
      state: 'completed',
      outcome: 'unverified',
      cliVersions: { codex: '0.179.0' },
      usage: {
        costUsd: 0.12,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 10,
        cacheReadTokens: 20,
        cacheWriteTokens: 5,
      },
      errors: [],
    });
    expect(fs.readFileSync(path.join(stateDir, 'wf-node-turn', 'run.json'), 'utf8')).not.toContain('tok-xyz');
  });

  it('cancels run and exits 1 on --timeout-ms', async () => {
    const workDir = path.join(tmpDir, 'work-timeout');
    const stateDir = path.join(tmpDir, 'state-timeout');
    fs.mkdirSync(workDir, { recursive: true });

    const lines: WorkflowExecNdjsonEvent[] = [];
    const exitCode = await runWorkflowExec(
      {
        spec: {
          name: 'timeout-test',
          cwd: workDir,
          nodes: [{ id: 'gate', kind: 'human_gate', prompt: 'approve?' }],
        },
      },
      { cwd: workDir, runId: 'wf-timeout', stateDir, timeoutMs: 100, stdin: true },
      {
        logger: nullLogger,
        writeLine: (line) => lines.push(JSON.parse(line) as WorkflowExecNdjsonEvent),
      },
    );

    expect(exitCode).toBe(1);
    const finished = lines.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      runId: 'wf-timeout',
      state: 'cancelled',
    });
    if (finished?.type === 'run_finished') {
      expect(finished.errors.some((e) => e.includes('timed out'))).toBe(true);
    }
  });

  it('cancels run and stops sessions idempotently on SIGTERM/SIGINT and preserves cancelled state', async () => {
    const workDir = path.join(tmpDir, 'work-sig');
    const stateDir = path.join(tmpDir, 'state-sig');
    fs.mkdirSync(workDir, { recursive: true });

    const lines: WorkflowExecNdjsonEvent[] = [];
    let shutdownCalls = 0;
    let cancelCalls = 0;

    const runPromise = runWorkflowExec(
      {
        spec: {
          name: 'sig-test',
          cwd: workDir,
          nodes: [{ id: 'work', kind: 'agent', engine: 'codex', prompt: 'wait' }],
        },
      },
      { cwd: workDir, runId: 'wf-sigterm', stateDir, stdin: true },
      {
        logger: nullLogger,
        writeLine: (line) => {
          const ev = JSON.parse(line) as WorkflowExecNdjsonEvent;
          lines.push(ev);
          if (ev.type === 'node_started') {
            setTimeout(() => {
              process.emit('SIGTERM', 'SIGTERM');
              process.emit('SIGINT', 'SIGINT');
            }, 30);
          }
        },
        onKernelReady: ({ kernel, manager }) => {
          kernel.setExecutor('agent', async (_node, ctx) => {
            while (!ctx.signal.aborted) await new Promise((r) => setTimeout(r, 10));
            return { ok: false, error: 'cancelled' };
          });
          const origCancel = kernel.cancel.bind(kernel);
          kernel.cancel = (id: string) => {
            cancelCalls++;
            return origCancel(id);
          };
          const origShutdown = manager.shutdown.bind(manager);
          manager.shutdown = async () => {
            shutdownCalls++;
            await origShutdown();
          };
        },
      },
    );

    const exitCode = await runPromise;
    expect(exitCode).toBe(1);
    expect(cancelCalls).toBe(1);
    expect(shutdownCalls).toBe(1);
    expect(lines.find((e) => e.type === 'node_finished' && e.nodeId === 'work')).toMatchObject({
      type: 'node_finished',
      nodeId: 'work',
      state: 'cancelled',
    });
    const finished = lines.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      runId: 'wf-sigterm',
      state: 'cancelled',
    });
    if (finished?.type === 'run_finished') {
      expect(typeof finished.at).toBe('string');
    }
  });

  it('rejects --state-dir equal to or inside --cwd', async () => {
    const workDir = path.join(tmpDir, 'repo');
    const nestedState = path.join(workDir, '.clawo-state');
    const siblingState = path.join(tmpDir, 'repo-state');
    fs.mkdirSync(workDir, { recursive: true });

    expect(() => validateStateDirOutsideCwd(workDir, workDir)).toThrow(/must not be equal to or inside/);
    expect(() => validateStateDirOutsideCwd(nestedState, workDir)).toThrow(/must not be equal to or inside/);
    expect(validateStateDirOutsideCwd(siblingState, workDir)).toBe(path.resolve(siblingState));

    const res = await runCli(
      ['workflow', 'exec', '--cwd', workDir, '--state-dir', nestedState, '--stdin'],
      {
        stdin: JSON.stringify({
          spec: { name: 'bad-state', cwd: workDir, nodes: [{ id: 'a', kind: 'router', routes: [] }] },
        }),
      },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('must not be equal to or inside');
  }, 30_000);

  it('isolates all state dirs under stateDir without touching HOME', async () => {
    const fakeHome = path.join(tmpDir, 'fake-home');
    const workDir = path.join(tmpDir, 'work-iso');
    const stateDir = path.join(tmpDir, 'isolated-state');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'ok.txt'), 'ok\n');

    const res = await runCli(
      ['workflow', 'exec', '--cwd', workDir, '--run-id', 'wf-iso', '--state-dir', stateDir, '--stdin'],
      {
        env: { HOME: fakeHome, USERPROFILE: fakeHome },
        stdin: JSON.stringify({
          spec: {
            name: 'iso-test',
            cwd: workDir,
            nodes: [{ id: 'v', kind: 'verifier', contract: { checks: [{ type: 'file', path: 'ok.txt' }] } }],
          },
        }),
      },
    );

    expect(res.code).toBe(0);
    expect(fs.existsSync(path.join(stateDir, 'wf-iso', 'run.json'))).toBe(true);
    expect(fs.existsSync(path.join(fakeHome, '.openclaw'))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, '.claw-orchestrator'))).toBe(false);

    configureWorkflowStateDir(stateDir, workDir);
    expect(process.env.CLAWO_WF_DIR).toBe(path.resolve(stateDir));
    expect(process.env.CLAWO_SWARMS_DIR).toBe(path.join(path.resolve(stateDir), '.swarms'));
    expect(process.env.CLAWO_WORKTREES_DIR).toBe(path.join(path.resolve(stateDir), '.worktrees'));
  }, 60_000);

  it('attributes run-ledger rows strictly by node without cross-node corruption', async () => {
    const allNodes = [
      { id: 'build', kind: 'agent' as const, engine: 'codex' as const, prompt: 'a' },
      { id: 'build-2', kind: 'agent' as const, engine: 'claude' as const, prompt: 'b' },
    ];
    expect(
      ledgerRowMatchesNode(
        { session: 'wf1-build-v1a1', ts: '2026-12-18T12:00:00Z', nodeKind: 'agent' },
        'wf1',
        'build',
        allNodes,
      ),
    ).toBe(true);
    expect(
      ledgerRowMatchesNode(
        { session: 'wf1-build-2-v1a1', ts: '2026-12-18T12:00:00Z', nodeKind: 'agent' },
        'wf1',
        'build',
        allNodes,
      ),
    ).toBe(false);
    expect(
      ledgerRowMatchesNode(
        { session: 'wf1-build-2-v1a1', ts: '2026-12-18T12:00:00Z', nodeKind: 'agent' },
        'wf1',
        'build-2',
        allNodes,
      ),
    ).toBe(true);

    // End-to-end check: when ledger rows for node-b exist while node-a finishes, node-a must not claim or consume them.
    const workDir = path.join(tmpDir, 'work-ledger');
    const stateDir = path.join(tmpDir, 'state-ledger');
    fs.mkdirSync(workDir, { recursive: true });
    configureWorkflowStateDir(stateDir, workDir);
    const { appendRunRow } = await import('../run-ledger.js');

    const lines: WorkflowExecNdjsonEvent[] = [];
    const exitCode = await runWorkflowExec(
      {
        spec: {
          name: 'ledger-isolation',
          cwd: workDir,
          nodes: [
            { id: 'step-a', kind: 'agent', engine: 'codex', prompt: 'a' },
            { id: 'step-b', kind: 'agent', engine: 'claude', prompt: 'b' },
          ],
        },
      },
      { cwd: workDir, runId: 'wf-ledger-iso', stateDir, stdin: true },
      {
        logger: nullLogger,
        writeLine: (line) => lines.push(JSON.parse(line) as WorkflowExecNdjsonEvent),
        onKernelReady: ({ kernel }) => {
          kernel.setExecutor('agent', async (node) => {
            if (node.id === 'step-a') {
              // Simulate a concurrent/sibling ledger row already written for step-b before step-a finishes.
              appendRunRow({
                ts: new Date().toISOString(),
                session: 'wf-ledger-iso-step-b-v1a1',
                engine: 'claude',
                model: 'claude-sonnet',
                cwd: workDir,
                turn: 1,
                tokensIn: 200,
                tokensOut: 80,
                cachedTokens: 0,
                costUsd: 0.05,
                tokensEstimated: false,
                durationMs: 10,
                toolCalls: 0,
                toolErrors: 0,
                ok: true,
                parent: 'wf-ledger-iso',
              });
              appendRunRow({
                ts: new Date().toISOString(),
                session: 'wf-ledger-iso-step-a-v1a1',
                engine: 'codex',
                model: 'gpt-5.3-codex',
                cwd: workDir,
                turn: 1,
                tokensIn: 100,
                tokensOut: 40,
                cachedTokens: 0,
                costUsd: 0.02,
                tokensEstimated: false,
                durationMs: 10,
                toolCalls: 0,
                toolErrors: 0,
                ok: true,
                parent: 'wf-ledger-iso',
              });
            }
            return { ok: true, output: `done-${node.id}` };
          });
        },
      },
    );

    expect(exitCode).toBe(0);
    const turns = lines.filter((e): e is Extract<WorkflowExecNdjsonEvent, { type: 'node_turn' }> => e.type === 'node_turn');
    expect(turns).toHaveLength(2);
    expect(turns.find((t) => t.nodeId === 'step-a')).toMatchObject({
      nodeId: 'step-a',
      engine: 'codex',
      usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.02 },
    });
    expect(turns.find((t) => t.nodeId === 'step-b')).toMatchObject({
      nodeId: 'step-b',
      engine: 'claude',
      usage: { inputTokens: 200, outputTokens: 80, costUsd: 0.05 },
    });
    expect(turns.every((t) => typeof t.at === 'string')).toBe(true);
  });

  it('preserves workflow control actions alongside workflow exec in CLI', async () => {
    const help = await runCli(['workflow', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('exec');
    expect(help.stdout).toContain('control');

    const ctrl = await runCli(['workflow', 'unknown-action', 'r1']);
    expect(ctrl.code).toBe(1);
    expect(ctrl.stderr).toContain('list | show | cancel | resume | steer | approve');
  }, 30_000);
});
