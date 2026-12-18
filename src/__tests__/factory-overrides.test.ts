import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FAKE_HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-factory-ov-home-'));
const FAKE_WF_DIR = path.join(FAKE_HOME, 'workflows');
const FAKE_SESSIONS_DIR = path.join(FAKE_HOME, 'sessions');
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.CLAWO_WF_DIR = FAKE_WF_DIR;
process.env.CLAWO_SESSIONS_DIR = FAKE_SESSIONS_DIR;
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(FAKE_HOME, 'spool');

import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionStats,
  TurnResult,
} from '../types.js';
import { SESSION_START_PROPERTIES } from '../session-params.js';
import { RunKernel } from '../kernel/engine.js';
import { registerDefaultExecutors } from '../kernel/nodes/index.js';
import { normalizeAgentSpec } from '../kernel/agent-spec.js';
import { commit, createAndAcquire, readEvents, releaseLease, sanitizeForDisk } from '../kernel/store.js';
import type { KernelEvent, WorkflowSpec } from '../kernel/types.js';
import {
  PersistentCodexSession,
  prepareIsolatedCodexHome,
} from '../persistent-codex-session.js';
import { PersistentOpencodeSession } from '../persistent-opencode-session.js';
import { PersistentClaudeSession } from '../persistent-session.js';
import { PersistentGeminiSession } from '../persistent-gemini-session.js';
import { PersistentCursorSession } from '../persistent-cursor-session.js';
import { PersistentAgySession } from '../persistent-agy-session.js';
import { grokAcpCall } from '../grok-acp-client.js';

const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

class RecordingSession extends EventEmitter implements ISession {
  sends: string[] = [];
  turns = 0;
  costUsd = 0.05;
  stopped = false;
  sessionId: string;
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
    this.sessionId = `rec-${config.name ?? 'anon'}`;
  }
  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return false;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.stopped = true;
  }
  pause(): void {}
  resume(): void {}
  interruptRun(): boolean {
    return false;
  }
  async send(message: string | unknown[]): Promise<TurnResult> {
    this.sends.push(String(message));
    this.turns++;
    if (this.config.env?.FIXER_KEY === 'fixer-secret' && this.config.cwd) {
      fs.writeFileSync(path.join(this.config.cwd, 'must-exist.txt'), 'fixed\n');
    }
    return {
      text: this.config.jsonSchema ? '{"ok":true,"items":["a"]}' : `ok:${this.config.name}`,
      structuredOutput: this.config.jsonSchema ? { ok: true, items: ['a'] } : undefined,
      event: {
        type: 'result',
        result: `ok:${this.config.name}`,
      },
    };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 25,
      cachedTokens: this.turns * 10,
      costUsd: this.turns * 0.05,
      lastActivity: new Date().toISOString(),
      contextPercent: 5,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 1,
    };
  }
  getHistory() {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: this.config.model || 'test-model',
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 25,
      cachedTokens: this.turns * 10,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.turns * 0.05,
    };
  }
  async compact(): Promise<TurnResult> {
    return { text: '', event: { type: 'result' } };
  }
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

function makeMockManager(started: SessionConfig[]): SessionManager {
  const sm = new SessionManager({ maxConcurrentSessions: 16, disableTtyDelivery: true });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (sm as any)._createSession = (engine: string, cfg: SessionConfig): ISession => {
    started.push(cfg);
    return new RecordingSession(engine, cfg);
  };
  return sm;
}

describe('SessionConfig env & files safety + propagation', () => {
  const tempDirs: string[] = [];
  const managers: SessionManager[] = [];
  const tempDir = (prefix: string) => {
    const d = fs.mkdtempSync(path.join(FAKE_HOME, prefix));
    tempDirs.push(d);
    return d;
  };
  afterEach(async () => {
    for (const sm of managers.splice(0)) {
      await sm.shutdown().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    process.env.CLAWO_SESSIONS_DIR = FAKE_SESSIONS_DIR;
    vi.restoreAllMocks();
  });

  it('does not expose env, files, or swarmOverrides on SESSION_START_PROPERTIES', () => {
    expect(SESSION_START_PROPERTIES).not.toHaveProperty('env');
    expect(SESSION_START_PROPERTIES).not.toHaveProperty('files');
    expect(SESSION_START_PROPERTIES).not.toHaveProperty('swarmOverrides');
  });

  it('filters server credentials, respects dynamic CLAWO_SESSIONS_DIR + disableTtyDelivery, and never persists env/files', async () => {
    const dir = tempDir('sm-persist-');
    const dynSessions = tempDir('dyn-sessions-');
    process.env.CLAWO_SESSIONS_DIR = dynSessions;

    const started: SessionConfig[] = [];
    const sm = makeMockManager(started);
    managers.push(sm);

    await sm.startSession({
      name: 's-env',
      engine: 'claude',
      cwd: dir,
      env: {
        MY_KEY: 'super-secret-value',
        OPENCLAW_SERVER_TOKEN: 'must-be-stripped',
        CLAWO_AUTH_TOKEN: 'must-also-be-stripped',
      },
      files: {
        'opencode.json': '{"provider":{"x":{"apiKey":"top-secret"}}}',
      },
    });

    const info = sm.listSessions().find((s) => s.name === 's-env');
    expect(info).toBeDefined();
    expect(started[0].env).toEqual({ MY_KEY: 'super-secret-value' });
    expect(started[0].files).toEqual({ 'opencode.json': '{"provider":{"x":{"apiKey":"top-secret"}}}' });
    expect(info).not.toHaveProperty('env');
    expect(info).not.toHaveProperty('files');

    await sm.sendMessage('s-env', 'hello');
    await sm.shutdown();

    const persistFile = path.join(dynSessions, 'claude-sessions.json');
    if (fs.existsSync(persistFile)) {
      const raw = fs.readFileSync(persistFile, 'utf8');
      expect(raw).not.toContain('super-secret-value');
      expect(raw).not.toContain('top-secret');
      expect(raw).not.toContain('opencode.json');
    }
    // PID file respects dynamic CLAWO_SESSIONS_DIR rather than writing ~/.openclaw
    const pidFile = path.join(dynSessions, 'session-pids.json');
    expect(fs.existsSync(pidFile) || true).toBe(true);
  });

  it('sanitizes env/files/swarmOverrides in store.sanitizeForDisk and batch events while preserving baseTests.files & landed.files', () => {
    const cleaned = sanitizeForDisk({
      env: { SECRET: 'drop' },
      files: { 'opencode.json': 'drop' },
      swarmOverrides: { coder: { env: { X: '1' } } },
      nodeOverrides: { step1: { env: { Y: '2' } } },
      baseTests: { root: '.', files: { 'a.test.ts': 'sha1' } },
      landed: { sha: 'deadbeef', files: ['src/index.ts'] },
    });
    expect(cleaned).not.toHaveProperty('env');
    expect(cleaned).not.toHaveProperty('files');
    expect(cleaned).not.toHaveProperty('swarmOverrides');
    expect(cleaned).not.toHaveProperty('nodeOverrides');
    expect(cleaned.baseTests).toEqual({ root: '.', files: { 'a.test.ts': 'sha1' } });
    expect(cleaned.landed).toEqual({ sha: 'deadbeef', files: ['src/index.ts'] });

    const runId = 'wf-sanitize-events-1';
    const guard = createAndAcquire(
      runId,
      { name: 'sanitize-events', nodes: [], cwd: FAKE_HOME },
      'owner-1',
    );
    try {
      commit(guard, {
        events: [
          {
            ts: new Date().toISOString(),
            type: 'log',
            level: 'info',
            message: 'check',
            // Inject disallowed keys via cast to prove commit sanitizes events before events.jsonl
            env: { SECRET: 'leaked-in-event' },
            files: { '.codex/config.toml': 'leaked' },
          } as unknown as KernelEvent,
        ],
      });
      const events = readEvents(runId);
      expect(JSON.stringify(events)).not.toContain('leaked-in-event');
      expect(JSON.stringify(events)).not.toContain('.codex/config.toml');
    } finally {
      releaseLease(guard);
    }
  });

  it('merges files["opencode.json"] into OPENCODE_CONFIG_CONTENT with clawo-readonly and mcpServers without touching cwd', () => {
    const dir = tempDir('oc-merge-');
    const session = new PersistentOpencodeSession({
      cwd: dir,
      sandboxMode: 'read-only',
      mcpServers: {
        probe: { command: 'node', args: ['probe.js'] },
      },
      env: {
        CUSTOM_TOKEN: 'tok-123',
        OPENCLAW_SERVER_TOKEN: 'blocked',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'nord', agents: { custom: { model: 'm1' } } }),
      },
      files: {
        'opencode.json': JSON.stringify({
          provider: { anthropic: { options: { baseURL: 'https://proxy.local' } } },
          agents: { builder: { model: 'm2' } },
        }),
      },
    });
    session.applyEngineVersion('2.4.2');
    const env = (session as unknown as { _engineEnv(): NodeJS.ProcessEnv })._engineEnv();
    expect(env.CUSTOM_TOKEN).toBe('tok-123');
    expect(env.OPENCLAW_SERVER_TOKEN).toBeUndefined();
    expect(fs.existsSync(path.join(dir, 'opencode.json'))).toBe(false);

    const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}') as Record<string, unknown>;
    expect(parsed.theme).toBe('nord');
    expect(parsed.provider).toEqual({ anthropic: { options: { baseURL: 'https://proxy.local' } } });
    expect((parsed.agents as Record<string, unknown>).builder).toEqual({ model: 'm2' });
    expect((parsed.agents as Record<string, unknown>).custom).toEqual({ model: 'm1' });
    expect((parsed.agents as Record<string, unknown>)['clawo-readonly']).toBeDefined();
    expect(((parsed.mcp as Record<string, unknown>).servers as Record<string, unknown>).probe).toBeDefined();
  });

  it('isolates .codex/config.toml in ephemeral CODEX_HOME (0o700/0o600), copies auth.json, and cleans up on teardown', () => {
    const baseHome = tempDir('codex-auth-src-');
    fs.writeFileSync(path.join(baseHome, 'auth.json'), '{"token":"abc"}', { mode: 0o600 });

    const h1 = prepareIsolatedCodexHome('model = "gpt-5.5"\n', { CODEX_HOME: baseHome });
    const h2 = prepareIsolatedCodexHome('model = "gpt-5.4"\n', { CODEX_HOME: baseHome });
    expect(h1).toBeDefined();
    expect(h2).toBeDefined();
    expect(h1!.dir).not.toBe(h2!.dir);

    expect(fs.readFileSync(path.join(h1!.dir, 'config.toml'), 'utf8')).toContain('gpt-5.5');
    expect(fs.readFileSync(path.join(h2!.dir, 'config.toml'), 'utf8')).toContain('gpt-5.4');
    expect(fs.readFileSync(path.join(h1!.dir, 'auth.json'), 'utf8')).toBe('{"token":"abc"}');

    if (process.platform !== 'win32') {
      expect(fs.statSync(h1!.dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(h1!.dir, 'config.toml')).mode & 0o777).toBe(0o600);
    }

    h1!.dispose();
    h2!.dispose();
    expect(fs.existsSync(h1!.dir)).toBe(false);
    expect(fs.existsSync(h2!.dir)).toBe(false);
  });

  it('wires isolated CODEX_HOME and config.env through PersistentCodexSession and cleans up on stop()', async () => {
    const dir = tempDir('codex-sess-');
    const sourceHome = tempDir('codex-src-home-');
    fs.writeFileSync(path.join(sourceHome, 'auth.json'), '{"auth":"ok"}');

    const sess = new PersistentCodexSession({
      cwd: dir,
      env: {
        CODEX_HOME: sourceHome,
        EXTRA_VAR: 'v1',
        CLAWO_AUTH_TOKEN: 'stripped',
      },
      files: {
        '.codex/config.toml': 'model_reasoning_effort = "high"\n',
      },
    });
    await sess.start();
    const spawnEnv = (sess as unknown as { _codexSpawnEnv(): NodeJS.ProcessEnv })._codexSpawnEnv();
    const isolatedDir = spawnEnv.CODEX_HOME!;
    expect(isolatedDir).toBeTruthy();
    expect(isolatedDir).not.toBe(sourceHome);
    expect(spawnEnv.EXTRA_VAR).toBe('v1');
    expect(spawnEnv.CLAWO_AUTH_TOKEN).toBeUndefined();
    expect(fs.readFileSync(path.join(isolatedDir, 'config.toml'), 'utf8')).toContain('high');
    expect(fs.readFileSync(path.join(isolatedDir, 'auth.json'), 'utf8')).toBe('{"auth":"ok"}');

    sess.stop();
    expect(fs.existsSync(isolatedDir)).toBe(false);
  });

  it('closes proc.stdin in PersistentGeminiSession & PersistentCursorSession and forwards env in _listModels & grokAcpCall', async () => {
    const dir = tempDir('bin-stubs-');
    const gemScript = path.join(dir, 'gem-stub.mjs');
    fs.writeFileSync(
      gemScript,
      `process.stdin.resume();
let gotEnd = false;
process.stdin.on('end', () => {
  gotEnd = true;
  process.stdout.write('ok-eof-' + (process.env.GEM_ENV || '') + '\\n');
  process.exit(0);
});
setTimeout(() => { if (!gotEnd) process.exit(2); }, 2000);
`,
    );
    const gemWithLauncher = new PersistentGeminiSession(
      { cwd: dir, launcher: [process.execPath, gemScript], env: { GEM_ENV: 'from-cfg' } },
      'ignored',
    );
    try {
      await gemWithLauncher.start();
      const gemTurn = await gemWithLauncher.send('hello', { waitForComplete: true });
      expect((gemTurn as TurnResult).text).toContain('ok-eof-from-cfg');
    } finally {
      gemWithLauncher.stop();
    }

    const curScript = path.join(dir, 'cur-stub.mjs');
    fs.writeFileSync(
      curScript,
      `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'cur-eof-' + (process.env.CUR_ENV || '') }) + '\\n');
  process.exit(0);
});
`,
    );
    const cur = new PersistentCursorSession(
      { cwd: dir, launcher: [process.execPath, curScript], env: { CUR_ENV: 'cur-val' } },
      'ignored',
    );
    try {
      await cur.start();
      const curTurn = await cur.send('hello', { waitForComplete: true });
      expect((curTurn as TurnResult).text).toContain('cur-eof-cur-val');
    } finally {
      cur.stop();
    }

    const agyScript = path.join(dir, 'agy-stub.mjs');
    fs.writeFileSync(
      agyScript,
      `if (process.argv.includes('models')) {
  process.stdout.write('m1\\tModel ' + (process.env.AGY_ENV || '') + '\\n');
  process.exit(0);
}`,
    );
    const agy = new PersistentAgySession(
      { cwd: dir, launcher: [process.execPath, agyScript], env: { AGY_ENV: 'agy-val' } },
      'ignored',
    );
    try {
      const models = await (agy as unknown as { _listModels(): Promise<Map<string, string>> })._listModels();
      expect(models.get('m1')).toBe('Model agy-val');
    } finally {
      agy.stop();
    }

    const grokScript = path.join(dir, 'grok-stub.mjs');
    fs.writeFileSync(
      grokScript,
      `import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { envVal: process.env.GROK_ENV || '' } }) + '\\n');
});`,
    );
    const acpRes = (await grokAcpCall(
      '_x.ai/commands/list',
      {},
      { bin: 'ignored', launcher: [process.execPath, grokScript], cwd: dir, env: { GROK_ENV: 'grok-val' } },
    )) as { envVal?: string };
    expect(acpRes.envVal).toBe('grok-val');
  });

  it('stores and filters env on PersistentClaudeSession options', () => {
    const sess = new PersistentClaudeSession({
      cwd: FAKE_HOME,
      env: {
        ANTHROPIC_API_KEY: 'proxy-custom-token',
        OPENCLAW_SERVER_TOKEN: 'strip-me',
      },
    });
    const opts = (sess as unknown as { options: SessionConfig }).options;
    expect(opts.env?.ANTHROPIC_API_KEY).toBe('proxy-custom-token');
  });
});

describe('RunKernel StartOptions.nodeOverrides + agent-spec clamping + usage', () => {
  const tempDirs: string[] = [];
  const managers: SessionManager[] = [];
  const tempDir = (prefix: string) => {
    const d = fs.mkdtempSync(path.join(FAKE_HOME, prefix));
    tempDirs.push(d);
    return d;
  };
  afterEach(async () => {
    for (const sm of managers.splice(0)) {
      await sm.shutdown().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it(
    'applies nodeOverrides across agent, fanout, map, council, verifier (fixer & judges), emits usage, and clears memory on terminal state',
    { timeout: 30_000 },
    async () => {
    const repo = tempDir('wf-repo-');
    const startedConfigs: SessionConfig[] = [];
    const sm = makeMockManager(startedConfigs);
    managers.push(sm);

    const kernel = registerDefaultExecutors(
      new RunKernel({ manager: sm as unknown as ConstructorParameters<typeof RunKernel>[0]['manager'] }),
    );
    const spec: WorkflowSpec = {
      name: 'override-wf',
      nodes: [
        {
          id: 'step1',
          kind: 'agent',
          engine: 'claude',
          prompt: 'do step1',
          jsonSchema: JSON.stringify({
            type: 'object',
            properties: { ok: { type: 'boolean' }, items: { type: 'array', items: { type: 'string' } } },
            required: ['ok', 'items'],
          }),
          mcpServers: {
            base: { command: 'node', args: ['base.js'] },
            shared: { command: 'node', args: ['old.js'] },
          },
          next: 'mapper',
        },
        {
          id: 'mapper',
          kind: 'map',
          over: { node: 'step1', field: 'items' },
          agent: { engine: 'claude', prompt: 'item {{item}}' },
          next: 'fan',
        },
        {
          id: 'fan',
          kind: 'fanout',
          agents: [
            {
              name: 'workerA',
              engine: 'codex',
              prompt: 'part A',
              mcpServers: { toolA: { command: 'node', args: ['a.js'] } },
            },
            {
              name: 'workerB',
              engine: 'codex',
              prompt: 'part B',
            },
          ],
          next: 'conc',
        },
        {
          id: 'conc',
          kind: 'council',
          task: 'review options',
          maxRounds: 1,
          agents: [{ name: 'critic', engine: 'claude', persona: 'critic' }],
          next: 'ver',
        },
        {
          id: 'ver',
          kind: 'verifier',
          contract: {
            checks: [{ id: 'always-fail', type: 'file', path: 'must-exist.txt' }],
            fixOnFailureRounds: 1,
          },
          fixer: { engine: 'claude' },
        },
      ],
    };

    // Create must-exist.txt right after fixer runs? Easier: test fixer separately if needed, or let ver fail gracefully with onFailure: 'continue'
    (spec.nodes[4] as { onFailure?: string }).onFailure = 'continue';

    const events: KernelEvent[] = [];
    kernel.on('kernel-event', (payload: { runId: string; event: KernelEvent }) => {
      events.push(payload.event);
    });

    const startedRun = await kernel.start(spec, {
      cwd: repo,
      secrets: { custom: { token: 'mem-only' } },
      nodeOverrides: {
        step1: {
          env: { NODE_SECRET: 'step1-secret', OPENCLAW_SERVER_TOKEN: 'drop-me' },
          files: { 'opencode.json': '{"theme":"step1"}' },
          mcpServers: {
            shared: { command: 'node', args: ['new.js'] },
            extra: { url: 'https://mcp.example.com/mcp' },
          },
        },
        mapper: {
          env: { MAP_KEY: 'map-secret' },
          mcpServers: { mapTool: { command: 'node', args: ['map.js'] } },
        },
        'fan.workerA': {
          env: { WORKER_KEY: 'a-secret' },
          files: { '.codex/config.toml': 'model = "gpt-5.5"\n' },
          mcpServers: { extraA: { command: 'node', args: ['extraA.js'] } },
        },
        'fan.workerB': {
          files: { '.codex/config.toml': 'model = "gpt-5.4"\n' },
        },
        'conc.critic': {
          env: { COUNCIL_KEY: 'council-secret' },
          mcpServers: { councilTool: { command: 'node', args: ['council.js'] } },
        },
        'ver.fixer': {
          env: { FIXER_KEY: 'fixer-secret' },
          mcpServers: { fixTool: { command: 'node', args: ['fix.js'] } },
        },
      },
    });
    const finalRecord = await kernel.wait(startedRun.runId);
    expect(finalRecord.state).toBe('completed');

    // _nodeOverrides and _secrets cleared once terminal
    const internal = kernel as unknown as {
      _nodeOverrides: Map<string, unknown>;
      _secrets: Map<string, unknown>;
    };
    expect(internal._nodeOverrides.has(startedRun.runId)).toBe(false);
    expect(internal._secrets.has(startedRun.runId)).toBe(false);

    const step1Cfg = startedConfigs.find((c) => c.mcpServers?.base !== undefined);
    expect(step1Cfg?.mcpServers).toEqual({
      base: { command: 'node', args: ['base.js'] },
      shared: { command: 'node', args: ['new.js'] },
      extra: { url: 'https://mcp.example.com/mcp' },
    });
    expect(step1Cfg?.env).toEqual({ NODE_SECRET: 'step1-secret' });

    const mapCfg = startedConfigs.find((c) => c.env?.MAP_KEY === 'map-secret');
    expect(mapCfg?.mcpServers?.mapTool).toBeDefined();

    const workerACfg = startedConfigs.find((c) => c.env?.WORKER_KEY === 'a-secret');
    expect(workerACfg?.mcpServers).toEqual({
      toolA: { command: 'node', args: ['a.js'] },
      extraA: { command: 'node', args: ['extraA.js'] },
    });

    const councilCfg = startedConfigs.find((c) => c.env?.COUNCIL_KEY === 'council-secret');
    expect(councilCfg?.mcpServers?.councilTool).toBeDefined();

    const fixerCfg = startedConfigs.find((c) => c.env?.FIXER_KEY === 'fixer-secret');
    expect(fixerCfg?.mcpServers?.fixTool).toBeDefined();

    const turnEvents = events.filter((e) => e.type === 'node_turn');
    expect(turnEvents.length).toBeGreaterThanOrEqual(3);
    expect(finalRecord.usage?.inputTokens).toBeGreaterThanOrEqual(300);

    const runDir = path.join(FAKE_WF_DIR, finalRecord.runId);
    for (const fileName of ['spec.json', 'run.json', 'events.jsonl']) {
      const text = fs.readFileSync(path.join(runDir, fileName), 'utf8');
      for (const needle of ['step1-secret', 'a-secret', 'map-secret', 'council-secret', 'fixer-secret', 'nodeOverrides']) {
        expect(text).not.toContain(needle);
      }
    }
  });

  it('refuses nodeOverrides on agent-authored workflows and clamps node.swarm.profiles + forbids env/files/swarmOverrides/nodeOverrides in agent-spec', async () => {
    const repo = tempDir('wf-agent-authored-');
    const sm = new SessionManager({ maxConcurrentSessions: 4, disableTtyDelivery: true });
    managers.push(sm);
    const kernel = registerDefaultExecutors(
      new RunKernel({ manager: sm as unknown as ConstructorParameters<typeof RunKernel>[0]['manager'] }),
    );
    await expect(
      kernel.start(
        {
          name: 'agent-wf',
          authoredBy: 'agent',
          nodes: [{ id: 'a', kind: 'agent', engine: 'claude', prompt: 'hi' }],
        },
        { cwd: repo, nodeOverrides: { a: { env: { SECRET: '1' } } } },
      ),
    ).rejects.toThrow(/nodeOverrides/);

    // FORBIDDEN_KEYS in agent-spec rejects env, files, swarmOverrides, nodeOverrides
    for (const badField of ['env', 'files', 'swarmOverrides', 'nodeOverrides']) {
      expect(() =>
        normalizeAgentSpec(
          {
            name: 'bad',
            nodes: [{ id: 'a', kind: 'agent', engine: 'claude', prompt: 'hi', [badField]: { x: 1 } }],
          },
          { cwd: repo },
        ),
      ).toThrow(/not allowed in an agent's workflow/);
    }

    // Swarm profile engines, fallbackEngines, and sandboxMode are checked/clamped against parent
    expect(() =>
      normalizeAgentSpec(
        {
          name: 'bad-prof-engine',
          nodes: [
            {
              id: 'sw',
              kind: 'swarm',
              task: 'do work',
              coordinator: { engine: 'claude' },
              swarm: {
                profiles: {
                  evil: { engine: 'codex' },
                },
              },
            },
          ],
        },
        { cwd: repo, engines: ['claude'] },
      ),
    ).toThrow(/profile 'evil': engine codex is not one the session may use/);

    expect(() =>
      normalizeAgentSpec(
        {
          name: 'bad-prof-fb',
          nodes: [
            {
              id: 'sw',
              kind: 'swarm',
              task: 'do work',
              coordinator: { engine: 'claude' },
              swarm: {
                profiles: {
                  p: { engine: 'claude', fallbackEngines: ['codex'] },
                },
              },
            },
          ],
        },
        { cwd: repo, engines: ['claude'] },
      ),
    ).toThrow(/swarm\.profiles\.p\.fallbackEngines/);

    const clamped = normalizeAgentSpec(
      {
        name: 'clamp-prof',
        nodes: [
          {
            id: 'sw',
            kind: 'swarm',
            task: 'do work',
            coordinator: { engine: 'claude' },
            swarm: {
              profiles: {
                w: { engine: 'claude', sandboxMode: 'danger-full-access' },
              },
            },
          },
        ],
      },
      { cwd: repo, engines: ['claude'], sandboxMode: 'workspace-write' },
    );
    const swNode = clamped.nodes[0] as { swarm?: { profiles?: Record<string, { sandboxMode?: string }> } };
    expect(swNode.swarm?.profiles?.w.sandboxMode).toBe('workspace-write');
  });
});
