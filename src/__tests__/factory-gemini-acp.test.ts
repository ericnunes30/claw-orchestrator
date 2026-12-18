import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  _resetEnginePresetCache,
  listEnginePresets,
  loadEnginePresets,
  resolveAcpAgent,
  validatePreset,
} from '../engine-presets.js';
import { versionCommandOf } from '../provenance.js';
import type { ISession } from '../types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRESET_FILE = path.join(ROOT, 'configs', 'engines', 'gemini-acp.json');

describe('gemini-acp preset', () => {
  const prevEnv = process.env.GEMINI_ACP_BIN;

  afterEach(() => {
    _resetEnginePresetCache();
    if (prevEnv === undefined) delete process.env.GEMINI_ACP_BIN;
    else process.env.GEMINI_ACP_BIN = prevEnv;
  });

  it('passes validatePreset and loads via loadEnginePresets', () => {
    const raw = JSON.parse(fs.readFileSync(PRESET_FILE, 'utf8')) as unknown;
    const preset = validatePreset(raw, 'gemini-acp.json');

    expect(preset.id).toBe('gemini-acp');
    expect(preset.tier).toBe('community');
    expect(preset.provenance.maintainer).toBeTruthy();
    expect(preset.provenance.verifiedAgainst).toBeTruthy();
    expect(preset.provenance.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    _resetEnginePresetCache();
    const presets = loadEnginePresets();
    expect(presets.get('gemini-acp')).toEqual(preset);
    expect(listEnginePresets().some((p) => p.id === 'gemini-acp')).toBe(true);
  });

  it('resolves acp config with GEMINI_ACP_BIN and --experimental-acp', () => {
    _resetEnginePresetCache();
    const acp = resolveAcpAgent('gemini-acp');
    expect(acp).toBeDefined();
    expect(acp?.name).toBe('gemini-acp');
    expect(acp?.command).toBe('gemini');
    expect(acp?.commandEnv).toBe('GEMINI_ACP_BIN');
    expect(acp?.args).toEqual(['--experimental-acp']);
    expect(acp?.usage).toBe('turn');
  });

  it('resolves versionCommandOf using gemini default and GEMINI_ACP_BIN override', () => {
    _resetEnginePresetCache();
    const fakeSession = {} as ISession;
    delete process.env.GEMINI_ACP_BIN;
    expect(
      versionCommandOf(fakeSession, 'acp', {
        name: 'g',
        cwd: ROOT,
        permissionMode: 'bypassPermissions',
        acpAgent: 'gemini-acp',
      }),
    ).toBe('gemini');

    process.env.GEMINI_ACP_BIN = '/custom/bin/gemini';
    expect(
      versionCommandOf(fakeSession, 'acp', {
        name: 'g',
        cwd: ROOT,
        permissionMode: 'bypassPermissions',
        acpAgent: 'gemini-acp',
      }),
    ).toBe('/custom/bin/gemini');
  });
});
