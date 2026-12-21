import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireDaemonLock, getLockFile, isDaemonLockHeld, releaseDaemonLock, removeUnansweredLock } from '../daemonLock';
import { getPortFile } from '../paths';
import { writePortFile } from '../portFile';
import { makeTempDir, removeDir } from '../../../test/helpers';

describe('daemon lock', () => {
  let dir: string;
  const saved = process.env.CLIPCMD_CONFIG_DIR;
  const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid as number;
  const age = (ms: number) => {
    const t = new Date(Date.now() - ms);
    fs.utimesSync(getLockFile(), t, t);
  };

  beforeEach(() => {
    dir = makeTempDir();
    process.env.CLIPCMD_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLIPCMD_CONFIG_DIR;
    else process.env.CLIPCMD_CONFIG_DIR = saved;
    removeDir(dir);
  });

  it('is exclusive until released by its owner', () => {
    expect(acquireDaemonLock(process.pid)).toBe(true);
    expect(isDaemonLockHeld()).toBe(true);
    expect(acquireDaemonLock(process.pid + 100000)).toBe(false);
    releaseDaemonLock(process.pid + 100000); // not the owner: no effect
    expect(isDaemonLockHeld()).toBe(true);
    releaseDaemonLock(process.pid);
    expect(fs.existsSync(getLockFile())).toBe(false);
    expect(isDaemonLockHeld()).toBe(false);
  });

  it('takes over a lock whose owner has exited', () => {
    fs.writeFileSync(getLockFile(), String(deadPid()));
    expect(isDaemonLockHeld()).toBe(false);
    expect(acquireDaemonLock(process.pid)).toBe(true);
    expect(fs.readFileSync(getLockFile(), 'utf8')).toBe(String(process.pid));
  });

  it('takes over an old lock whose pid was reused by an unrelated process', () => {
    fs.writeFileSync(getLockFile(), String(process.pid)); // alive, but no daemon registered
    age(60000);
    expect(isDaemonLockHeld()).toBe(false);
    expect(acquireDaemonLock(12345)).toBe(true);
  });

  it('respects an old lock when the Port_File confirms the owner', () => {
    fs.writeFileSync(getLockFile(), String(process.pid));
    age(60000);
    writePortFile(9999, process.pid);
    expect(acquireDaemonLock(12345)).toBe(false);
  });

  it('takes over a lock and Port_File from before a reboot whose pid now belongs to another process', () => {
    fs.writeFileSync(getLockFile(), String(process.pid)); // after the reboot, a service got this pid
    writePortFile(9999, process.pid);
    const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 60000);
    for (const f of [getLockFile(), getPortFile()]) fs.utimesSync(f, beforeBoot, beforeBoot);
    expect(isDaemonLockHeld()).toBe(false);
    expect(acquireDaemonLock(12345)).toBe(true);
  });

  it('removes a lock past startup whose daemon does not answer, even if its pid is alive', async () => {
    // A Windows Fast Startup shutdown keeps the boot time, so only the port can tell
    fs.writeFileSync(getLockFile(), String(process.pid));
    writePortFile(9999, process.pid);
    expect(await removeUnansweredLock(async () => false)).toBe(false); // still starting up
    age(60000);
    expect(acquireDaemonLock(12345)).toBe(false);
    expect(await removeUnansweredLock(async () => true)).toBe(false); // its daemon answers
    expect(await removeUnansweredLock(async () => false)).toBe(true);
    expect(acquireDaemonLock(12345)).toBe(true);
    expect(await removeUnansweredLock(async () => false)).toBe(false); // the new lock is young
  });

  it('treats a fresh empty lock as a daemon mid-startup, and an old empty one as stale', () => {
    fs.writeFileSync(getLockFile(), '');
    expect(acquireDaemonLock(12345)).toBe(false);
    age(60000);
    expect(acquireDaemonLock(12345)).toBe(true);
  });
});
