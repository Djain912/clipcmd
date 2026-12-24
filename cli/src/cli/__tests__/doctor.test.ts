import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkKonsole } from '../commands/doctor';

describe('checkKonsole', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipcmd-konsole-'));
    env = { KONSOLE_DBUS_SESSION: '/Sessions/1', XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data') };
    fs.mkdirSync(env.XDG_CONFIG_HOME!, { recursive: true });
    fs.mkdirSync(path.join(env.XDG_DATA_HOME!, 'konsole'), { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const profile = (interaction: string) => {
    fs.writeFileSync(path.join(env.XDG_CONFIG_HOME!, 'konsolerc'), '[Desktop Entry]\nDefaultProfile=Profile 1.profile\n');
    fs.writeFileSync(
      path.join(env.XDG_DATA_HOME!, 'konsole', 'Profile 1.profile'),
      `[General]\nName=Profile 1\nParent=FALLBACK/\n\n[Interaction Options]\n${interaction}`
    );
  };

  it('says nothing outside Konsole', () => {
    expect(checkKonsole('clipcmd://', { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME })).toBeUndefined();
  });

  it("warns with both steps for Konsole's built-in profile", () => {
    const check = checkKonsole('clipcmd://', env);
    expect(check?.level).toBe('warn');
    expect(check?.fix).toContain('tick "Allow escape sequences for links", then add clipcmd:// to "Allowed link formats"');
  });

  it('asks only for the link format once links are allowed', () => {
    profile('AllowEscapedLinks=true\n');
    const check = checkKonsole('clipcmd://', env);
    expect(check?.level).toBe('warn');
    expect(check?.fix).not.toContain('tick');
    expect(check?.fix).toContain('add clipcmd:// to "Allowed link formats"');
  });

  it('passes when the profile allows the links', () => {
    profile('AllowEscapedLinks=true\nEscapedLinksSchema=http://;https://;file://;clipcmd://\n');
    expect(checkKonsole('clipcmd://', env)?.level).toBe('ok');
  });

  it('http:// buttons need only the links setting (http:// is listed by default)', () => {
    profile('AllowEscapedLinks=true\n');
    expect(checkKonsole('http://', env)?.level).toBe('ok');
  });
});
