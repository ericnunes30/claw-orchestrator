import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FAKE_HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-swarm-prof-home-'));
const FAKE_SESSIONS_DIR = path.join(FAKE_HOME, 'sessions');
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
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
import { coordinatorCharter, loadSwarm, normalizeSwarm, swarmsDir } from '../swarm.js';

const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

type Reply = string | ((message: string, s: ScriptedSession) => string | Promise<string>);

class ScriptedSession extends EventEmitter implements ISession {
  sends: string[] = [];
  replies: Reply[] = [];
  turns = 0;
  costUsd = 0;
  stopped = false;
  sessionId: string;
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
    this.sessionId = `conv-${config.name}`;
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
    const text = String(message);
    this.sends.push(text);
    const next = this.replies.shift() ?? '<swarm-post to="coordinator">[done] completed</swarm-post>';
    this.turns++;
    this.costUsd += 0.1;
    const reply = typeof next === 'function' ? await next(text, this) : next;
    return { text: reply, event: { type: 'result', result: reply } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 100,
      tokensOut: 20,
      cachedTokens: 0,
      costUsd: this.costUsd,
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
      model: this.config.model || 'test',
      tokensIn: 100,
      tokensOut: 20,
      cachedTokens: 0,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.costUsd,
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

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

describe('Swarm profile catalog and strictProfiles', () => {
  const dirs: string[] = [];
  const tempRepo = () => {
    const d = fs.mkdtempSync(path.join(FAKE_HOME, 'swarm-repo-'));
    initGitRepo(d);
    dirs.push(d);
    return d;
  };
  let sm: SessionManager | undefined;
  const origSwarmsDir = process.env.CLAWO_SWARMS_DIR;
  const origWorktreesDir = process.env.CLAWO_WORKTREES_DIR;

  afterEach(async () => {
    if (sm) {
      await sm.shutdown().catch(() => undefined);
      sm = undefined;
    }
    if (origSwarmsDir === undefined) delete process.env.CLAWO_SWARMS_DIR;
    else process.env.CLAWO_SWARMS_DIR = origSwarmsDir;
    if (origWorktreesDir === undefined) delete process.env.CLAWO_WORKTREES_DIR;
    else process.env.CLAWO_WORKTREES_DIR = origWorktreesDir;
    fs.rmSync(path.join(FAKE_HOME, '.claw-orchestrator'), { recursive: true, force: true });
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('validates SwarmSpec.profiles and rejects forbidden fields or invalid engines', () => {
    const ok = normalizeSwarm({
      strictProfiles: true,
      profiles: {
        coder: {
          engine: 'codex',
          model: 'gpt-5.5',
          effort: 'high',
          sandboxMode: 'workspace-write',
          mcpServers: { docs: { url: 'https://mcp.example.com/mcp' } },
          workspaces: ['worktree'],
          prompt: 'Follow repo style.',
        },
        reviewer: {
          engine: 'claude',
          sandboxMode: 'read-only',
          allowedTools: ['Read', 'Grep'],
          disallowedTools: ['Bash'],
          workspace: 'inherit',
        },
      },
    });
    expect(ok?.strictProfiles).toBe(true);
    expect(ok?.profiles?.coder.engine).toBe('codex');

    expect(() =>
      normalizeSwarm({
        profiles: { bad: { engine: 'claude', env: { SECRET: '1' } } },
      }),
    ).toThrow(/takes no env/);

    expect(() =>
      normalizeSwarm({
        profiles: { bad: { engine: 'claude', files: { 'opencode.json': '{}' } } },
      }),
    ).toThrow(/takes no files/);

    expect(() =>
      normalizeSwarm({
        profiles: { bad: { engine: 'custom' } },
      }),
    ).toThrow(/valid non-custom engine/);
  });

  it('renders available profiles and strict instructions in coordinatorCharter', () => {
    const charter = coordinatorCharter({
      strictProfiles: true,
      maxWorkers: 3,
      profiles: {
        coder: { engine: 'codex', model: 'gpt-5.5', sandboxMode: 'workspace-write', workspace: 'worktree' },
        reviewer: { engine: 'claude', sandboxMode: 'read-only', workspaces: ['inherit', 'author'] },
      },
    });
    expect(charter).toContain('You coordinate a swarm');
    expect(charter).toContain('<swarm-add');
    expect(charter).toContain('at most 3');
    expect(charter).toContain('Available worker profiles:');
    expect(charter).toContain('coder (codex, model=gpt-5.5, sandbox=workspace-write, workspace=worktree)');
    expect(charter).toContain('reviewer (claude, sandbox=read-only, workspace=inherit|author)');
    expect(charter).toContain('Strict profile mode is enabled');
  });

  it('enforces closed allowlist, fixed workspace, default readOnly, profile-only overrides, appendSystemPrompt isolation, and CLAWO_SWARMS_DIR/CLAWO_WORKTREES_DIR', async () => {
    const repo = tempRepo();
    const customSwarms = fs.mkdtempSync(path.join(FAKE_HOME, 'custom-swarms-'));
    const customWorktrees = fs.mkdtempSync(path.join(FAKE_HOME, 'custom-worktrees-'));
    dirs.push(customSwarms, customWorktrees);
    process.env.CLAWO_SWARMS_DIR = customSwarms;
    process.env.CLAWO_WORKTREES_DIR = customWorktrees;
    expect(swarmsDir()).toBe(customSwarms);

    const sessions = new Map<string, ScriptedSession>();
    sm = new SessionManager({ maxConcurrentSessions: 12, disableTtyDelivery: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any)._createSession = (engine: string, cfg: SessionConfig): ISession => {
      const s = new ScriptedSession(engine, cfg);
      sessions.set(cfg.name!, s);
      return s;
    };

    await sm.startSession({
      name: 'coord',
      engine: 'claude',
      cwd: repo,
      swarm: {
        strictProfiles: true,
        engines: ['claude'],
        profiles: {
          coder: {
            engine: 'claude',
            model: 'claude-sonnet-4-6',
            sandboxMode: 'workspace-write',
            allowedTools: ['Read', 'Edit', 'Bash'],
            disallowedTools: ['WebSearch'],
            mcpServers: { base: { command: 'node', args: ['base.js'] } },
            fallbackEngines: ['claude:claude-opus-4-6'],
            workspace: 'worktree',
            prompt: 'PROFILE_PREFIX: Write clean code.',
          },
          'defaults-only': {
            engine: 'claude',
            // Neither sandboxMode nor workspace/workspaces set -> readOnly=true default, workspace attr forbidden
          },
          'flex-reviewer': {
            engine: 'claude',
            sandboxMode: 'read-only',
            workspaces: ['inherit', 'worktree'],
          },
          'bad-fallback': {
            engine: 'claude',
            fallbackEngines: ['codex:gpt-5.5'],
          },
        },
      },
      swarmOverrides: {
        coder: {
          env: { CODER_TOKEN: 'profile-secret', OPENCLAW_SERVER_TOKEN: 'must-strip' },
          files: { '.codex/config.toml': 'model = "gpt-5.5"\n' },
          mcpServers: { extra: { url: 'https://mcp.example.com/extra' } },
        },
        worker1: {
          // Under strictProfiles, overrides by worker name MUST be ignored!
          env: { NAME_OVERRIDE_MUST_NOT_APPLY: 'forged' },
        },
      },
    });

    const coord = sessions.get('coord')!;
    coord.replies = [
      [
        '<swarm-add name="bad1" profile="coder" engine="codex">hack engine</swarm-add>',
        '<swarm-add name="bad2" profile="coder" model="opus">hack model</swarm-add>',
        '<swarm-add name="bad3" profile="coder" mcpServers="x">hack mcp</swarm-add>',
        '<swarm-add name="bad4" profile="coder" env="x">hack env</swarm-add>',
        '<swarm-add name="bad5" profile="coder" read-only="false">hack ro</swarm-add>',
        '<swarm-add name="bad6">missing profile</swarm-add>',
        '<swarm-add name="bad7" profile="unknown">unknown profile</swarm-add>',
        '<swarm-add name="bad8" profile="coder" workspace="worktree">fixed workspace cannot pass attr</swarm-add>',
        '<swarm-add name="bad9" profile="defaults-only" workspace="inherit">omitted workspace cannot pass attr</swarm-add>',
        '<swarm-add name="bad10" profile="bad-fallback">disallowed fallback</swarm-add>',
        '<swarm-add name="worker1" profile="coder">Implement feature X</swarm-add>',
        '<swarm-add name="rev1" profile="flex-reviewer" workspace="inherit">Inspect changes</swarm-add>',
        '<swarm-add name="def1" profile="defaults-only">Check status</swarm-add>',
      ].join('\n'),
      (msg: string) =>
        msg.includes('[done]') ? '<swarm-done>all verified</swarm-done>' : 'awaiting workers',
      (msg: string) =>
        msg.includes('[done]') ? '<swarm-done>all verified</swarm-done>' : 'awaiting workers',
      '<swarm-done>all verified</swarm-done>',
    ];

    await sm.sendMessage('coord', 'start the work');

    await vi.waitFor(
      () => {
        expect(sm!.swarmStatus('coord')?.state).toBe('done');
      },
      { timeout: 5000 },
    );

    for (const badName of ['bad1', 'bad2', 'bad3', 'bad4', 'bad5', 'bad6', 'bad7', 'bad8', 'bad9', 'bad10']) {
      expect([...sessions.keys()].some((k) => k.endsWith(`-${badName}`))).toBe(false);
    }

    const w1 = [...sessions.values()].find((s) => s.config.name?.endsWith('-worker1'));
    expect(w1).toBeDefined();
    expect(w1!.config.model).toBe('claude-sonnet-4-6');
    expect(w1!.config.sandboxMode).toBe('workspace-write');
    expect(w1!.config.allowedTools).toEqual(['Read', 'Edit', 'Bash']);
    expect(w1!.config.disallowedTools).toEqual(['WebSearch']);
    expect(w1!.config.fallbackEngines).toEqual(['claude:claude-opus-4-6']);
    expect(w1!.config.mcpServers).toEqual({
      base: { command: 'node', args: ['base.js'] },
      extra: { url: 'https://mcp.example.com/extra' },
    });
    // Strict mode applies profile override only, never member-name override
    expect(w1!.config.env).toEqual({ CODER_TOKEN: 'profile-secret' });
    expect(w1!.config.env?.NAME_OVERRIDE_MUST_NOT_APPLY).toBeUndefined();
    expect(w1!.config.files).toEqual({ '.codex/config.toml': 'model = "gpt-5.5"\n' });
    // profile.prompt lives in appendSystemPrompt, NOT on the board brief!
    expect(w1!.config.appendSystemPrompt).toContain('PROFILE_PREFIX: Write clean code.');
    expect(w1!.sends[0]).not.toContain('PROFILE_PREFIX: Write clean code.');
    expect(w1!.sends[0]).toContain('Implement feature X');

    // Worktree & swarm state were stored in CLAWO_WORKTREES_DIR / CLAWO_SWARMS_DIR
    expect(w1!.config.cwd?.startsWith(customWorktrees)).toBe(true);
    expect(fs.readdirSync(customSwarms).some((f) => f.endsWith('.json'))).toBe(true);

    // Omitting sandboxMode under strictProfiles defaults to readOnly (plan)
    const def1 = [...sessions.values()].find((s) => s.config.name?.endsWith('-def1'));
    expect(def1).toBeDefined();
    expect(def1!.config.sandboxMode).toBe('read-only');

    // Multi-workspace profile allowed explicit workspace="inherit"
    const rev1 = [...sessions.values()].find((s) => s.config.name?.endsWith('-rev1'));
    expect(rev1).toBeDefined();
    expect(rev1!.config.cwd).toBe(repo);
    expect(rev1!.config.sandboxMode).toBe('read-only');

    expect(coord.sends[1]).toContain('strictProfiles forbids');
    expect(coord.sends[1]).toContain('requires a valid profile from [coder, defaults-only, flex-reviewer, bad-fallback]');
    expect(coord.sends[1]).toContain('fallbackEngine "codex:gpt-5.5" is not allowed');
  });

  it('never starts a read-only coordinator worker writable and drops resumeId/branch when recreating killed workers with changed identity or strictProfiles', async () => {
    const repo = tempRepo();
    const sessions = new Map<string, ScriptedSession>();
    sm = new SessionManager({ maxConcurrentSessions: 12, disableTtyDelivery: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any)._createSession = (engine: string, cfg: SessionConfig): ISession => {
      const s = new ScriptedSession(engine, cfg);
      sessions.set(cfg.name!, s);
      return s;
    };

    // 1. Read-only coordinator trying to spawn a writable profile -> worker forced read-only
    await sm.startSession({
      name: 'rocoord',
      engine: 'claude',
      sandboxMode: 'read-only',
      cwd: repo,
      swarm: {
        strictProfiles: true,
        profiles: {
          'writer-profile': {
            engine: 'claude',
            sandboxMode: 'workspace-write',
            workspace: 'worktree',
          },
        },
      },
    });
    const roCoord = sessions.get('rocoord')!;
    roCoord.replies = [
      '<swarm-add name="w" profile="writer-profile">try write</swarm-add>',
      '<swarm-done>ok</swarm-done>',
    ];
    await sm.sendMessage('rocoord', 'go');
    await vi.waitFor(() => expect(sm!.swarmStatus('rocoord')?.state).toBe('done'), { timeout: 5000 });
    const roWorker = [...sessions.values()].find((s) => s.config.name?.endsWith('-w'));
    expect(roWorker?.config.sandboxMode).toBe('read-only');

    // 2. Recreating a killed worker whose profile changed drops prior resumeId and branch
    const allCreated: ScriptedSession[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any)._createSession = (engine: string, cfg: SessionConfig): ISession => {
      const s = new ScriptedSession(engine, cfg);
      s.sessionId = `conv-${cfg.name}-${allCreated.length}`;
      allCreated.push(s);
      sessions.set(cfg.name!, s);
      return s;
    };
    const repo2 = tempRepo();
    await sm.startSession({
      name: 'recreate',
      engine: 'claude',
      cwd: repo2,
      swarm: {
        profiles: {
          p1: { engine: 'claude', workspace: 'worktree', sandboxMode: 'workspace-write' },
          p2: { engine: 'claude', workspace: 'worktree', sandboxMode: 'workspace-write' },
        },
      },
    });
    const recCoord = sessions.get('recreate')!;
    recCoord.replies = [
      '<swarm-add name="slot" profile="p1">v1</swarm-add>',
      '<swarm-kill name="slot"/>\nwaiting for kill',
      '<swarm-add name="slot" profile="p2">v2</swarm-add>',
      '<swarm-done>done</swarm-done>',
    ];
    await sm.sendMessage('recreate', 'go');
    await vi.waitFor(() => expect(sm!.swarmStatus('recreate')?.state).toBe('done'), { timeout: 5000 });
    const slotSessions = allCreated.filter((s) => s.config.name?.endsWith('-slot'));
    expect(slotSessions.length).toBeGreaterThanOrEqual(2);
    expect(slotSessions[1].config.resumeSessionId).toBeUndefined();
    const swId = sm.swarmStatus('recreate')?.id;
    const saved = swId ? loadSwarm(swId) : undefined;
    expect(saved?.members.slot?.workspace.branch).toBeDefined();
    expect(saved?.members.slot?.workspace.branch).not.toMatch(/\/slot$/);
  });
});
