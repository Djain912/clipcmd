import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerRunningOutput, askRunningOutput, runningOutputFiles } from '../agentInbox';
import { makeTempDir, removeDir } from '../../../test/helpers';

describe('running output: the daemon asks, the session’s clipcmd shell answers', () => {
  let dir: string;
  let wrapper: NodeJS.Timeout | undefined;
  beforeEach(() => (dir = makeTempDir()));
  afterEach(() => {
    clearInterval(wrapper);
    removeDir(dir);
  });
  /** A wrapper polling like `clipcmd shell` does. */
  const serve = (running: () => { seq: number; text: string } | undefined) =>
    (wrapper = setInterval(() => answerRunningOutput(dir, 's1', running), 10));

  it('returns what the wrapper shows for that command, and leaves no files behind', async () => {
    serve(() => ({ seq: 7, text: 'ready\nbuilding 100%' }));
    expect(await askRunningOutput(dir, 's1', 7)).toBe('ready\nbuilding 100%');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is empty when the wrapper runs another command, or none (it finished, or vim has the screen)', async () => {
    serve(() => ({ seq: 8, text: 'the next command' }));
    expect(await askRunningOutput(dir, 's1', 7)).toBe('');
    clearInterval(wrapper);
    serve(() => undefined);
    expect(await askRunningOutput(dir, 's1', 7)).toBe('');
  });

  it('gives up when nobody answers (a clipcmd shell from before 0.1.3) and takes its question back', async () => {
    const started = Date.now();
    expect(await askRunningOutput(dir, 's1', 7, 150)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('the wrapper answers only when asked, and asks are not answered twice', () => {
    let calls = 0;
    const running = () => (calls++, { seq: 1, text: 'x' });
    answerRunningOutput(dir, 's1', running);
    expect(calls).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.writeFileSync(runningOutputFiles(dir, 's1').request, '');
    answerRunningOutput(dir, 's1', running);
    answerRunningOutput(dir, 's1', running);
    expect(calls).toBe(1);
    expect(JSON.parse(fs.readFileSync(runningOutputFiles(dir, 's1').answer, 'utf8'))).toEqual({ seq: 1, text: 'x' });
  });

  it('never throws on the wrapper side, even when the sessions folder is gone', () => {
    removeDir(dir);
    expect(() => answerRunningOutput(dir, 's1', () => ({ seq: 1, text: 'x' }))).not.toThrow();
  });
});
