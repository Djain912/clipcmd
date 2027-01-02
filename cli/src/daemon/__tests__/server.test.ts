import * as fs from 'node:fs';
import { answerRunningOutput } from '../../shared/agentInbox';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildButtonsString, BUTTONS_LINE } from '../osc8';
import { urlScheme } from '../../installer/protocolHandler';
import { DaemonServer } from '../server';
import { RingBuffer } from '../ringBuffer';
import { MultiSelectQueue } from '../multiSelectQueue';
import { FileTailCapture } from '../capture';
import { readPortFile, writePortFile } from '../../config/portFile';
import {
  FakeClipboard,
  makeTempDir,
  occupyPort,
  qs,
  removeDir,
  request,
  startTestDaemon,
  TestDaemon,
} from '../../../test/helpers';

describe('DaemonServer HTTP API', () => {
  let dir: string;
  let d: TestDaemon;
  const get = (p: string, headers?: Record<string, string>) => request(d.port, p, { headers });

  /** Runs one /start → /end cycle and returns the /end response. */
  async function runCommand(cmd: string, opts: { exitCode?: number | string; sid?: string; output?: string } = {}) {
    const sid = opts.sid ?? 'default';
    const start = await get(`/start?${qs({ cmd, pwd: '/home/u', ...(opts.sid ? { sid } : {}) })}`);
    expect(start.status).toBe(200);
    if (opts.output !== undefined) {
      fs.mkdirSync(d.sessionsDir, { recursive: true });
      fs.appendFileSync(path.join(d.sessionsDir, `${sid}.log`), opts.output, 'utf8');
    }
    return get(`/end?${qs({ exitCode: String(opts.exitCode ?? 0), ...(opts.sid ? { sid } : {}) })}`);
  }

  const lastBlock = () => {
    const all = d.ringBuffer.getAll();
    return all[all.length - 1];
  };

  beforeEach(async () => {
    dir = makeTempDir();
    d = await startTestDaemon({ configDir: dir, ringBufferSize: 5 });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  describe('routing and request validation', () => {
    it('GET /health returns {"status":"ok"} as JSON', async () => {
      const res = await get('/health');
      expect(res.status).toBe(200);
      expect(res.body).toBe('{"status":"ok"}');
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it.each(['/', '/nope', '/health/extra', '/HEALTH'])('unknown route %s → 404', async (p) => {
      expect((await get(p)).status).toBe(404);
    });

    it.each(['POST', 'PUT', 'DELETE', 'HEAD'])('%s → 405 with Allow: GET', async (method) => {
      const res = await request(d.port, '/health', { method });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET');
    });

    it('rejects duplicate query parameters', async () => {
      const res = await get('/copy?id=a&id=b&type=cmd');
      expect(res.status).toBe(400);
      expect(res.body).toContain('Duplicate query parameter: id');
    });

    it('answers a malformed request line without crashing', async () => {
      const raw = await new Promise<string>((resolve) => {
        const socket = net.connect(d.port, '127.0.0.1', () => socket.write('GET http://[bad HTTP/1.1\r\nHost: x\r\n\r\n'));
        let data = '';
        socket.on('data', (c) => (data += c));
        socket.on('close', () => resolve(data));
        socket.on('error', () => resolve(data));
        setTimeout(() => socket.destroy(), 1000);
      });
      expect(raw).toMatch(/^HTTP\/1\.1 4\d\d/);
      expect((await get('/health')).status).toBe(200);
    });
  });

  describe('browser request protection (CSRF / DNS rebinding)', () => {
    it.each([
      [{ Host: 'evil.example' }, 'Host'],
      [{ Host: 'evil.example:1234' }, 'Host'],
      [{ Origin: 'https://evil.example' }, 'cross-origin'],
      [{ Origin: 'null' }, 'cross-origin'],
      [{ 'Sec-Fetch-Site': 'cross-site' }, 'web pages'],
      [{ 'Sec-Fetch-Site': 'same-site' }, 'web pages'],
      [{ 'Sec-Fetch-Site': 'same-origin' }, 'web pages'],
    ])('rejects %j with 403', async (headers, reason) => {
      const res = await get('/shutdown', headers);
      expect(res.status).toBe(403);
      expect(res.body).toContain(reason);
      expect((await get('/health')).status).toBe(200); // still running
    });

    it('allows a user clicking an OSC 8 link (top-level navigation, Sec-Fetch-Site: none)', async () => {
      await runCommand('ls');
      const res = await get(`/copy?id=${lastBlock().id}&type=cmd`, {
        Host: `localhost:${d.port}`,
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-Mode': 'navigate',
      });
      expect(res.status).toBe(200);
      expect(d.clipboard.last).toBe('ls');
    });
  });

  describe('/start and /end', () => {
    it('records a block and returns the OSC 8 buttons for it', async () => {
      const res = await runCommand('ls -la', { exitCode: 3 });
      expect(res.status).toBe(200);
      const block = lastBlock();
      expect(block).toMatchObject({ command: 'ls -la', pwd: '/home/u', exitCode: 3, inProgress: false, output: '' });
      // No output capture in this session: only [COPY CMD] [+], plus a one-time hint
      expect(res.body.startsWith(buildButtonsString(block, d.port, { withOutput: false }))).toBe(true);
      expect(res.body).toContain('clipcmd shell');
      const second = await runCommand('pwd');
      expect(second.body).toBe(buildButtonsString(lastBlock(), d.port, { withOutput: false }));
    });

    it('shows all the buttons when the session is captured (clipcmd shell)', async () => {
      fs.mkdirSync(d.sessionsDir, { recursive: true });
      fs.writeFileSync(path.join(d.sessionsDir, 'wrapped.log'), '');
      const res = await runCommand('ls', { sid: 'wrapped' });
      expect(res.body).toBe(buildButtonsString(lastBlock(), d.port, { withOutput: true, agent: true }));
    });

    it('shows all four buttons in VS Code only while its extension checks in', async () => {
      let now = 1_000_000;
      const vs = await startTestDaemon({ configDir: dir, now: () => now });
      try {
        const cmd = async () => {
          await request(vs.port, `/start?${qs({ cmd: 'ls', pwd: '/', sid: 'v1', term: 'vscode' })}`);
          return (await request(vs.port, '/end?exitCode=0&sid=v1')).body;
        };
        // Without the extension: a hint that says how to install it, with a Ctrl+click link to its page
        const hint = await cmd();
        const plain = hint.replace(/\x1b\]8;;[^\x07]*\x07/g, '');
        expect(plain).toContain('clipcmd: install the clipcmd VS Code extension to also copy command output here: code --install-extension djain912.clipcmd');
        expect(hint).toContain('\x1b]8;;https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd\x07clipcmd VS Code extension\x1b]8;;\x07');
        expect(plain.split('\n').filter((l) => l.includes('clipcmd:')).every((l) => /^(\x1b\[2m)?clipcmd: /.test(l))).toBe(true);
        expect((await request(vs.port, '/client?kind=vscode')).status).toBe(200);
        expect(await cmd()).toContain('[COPY OUTPUT]');
        now += 6 * 60 * 1000; // extension went away
        expect(await cmd()).not.toContain('[COPY OUTPUT]');
      } finally {
        await vs.stop();
      }
    });

    it('uses the link style chosen per command', async () => {
      let scheme: 'http' | 'clipcmd' = 'http';
      const ld = await startTestDaemon({ configDir: dir, linkScheme: () => scheme });
      try {
        await request(ld.port, `/start?${qs({ cmd: 'ls', pwd: '/' })}`);
        expect((await request(ld.port, '/end?exitCode=0')).body).toContain(`http://127.0.0.1:${ld.port}/copy?`);
        scheme = 'clipcmd';
        await request(ld.port, `/start?${qs({ cmd: 'ls', pwd: '/' })}`);
        expect((await request(ld.port, '/end?exitCode=0')).body).toContain(`${urlScheme()}://copy?id=`);
      } finally {
        await ld.stop();
      }
    });

    it('rejects an invalid term', async () => {
      expect((await get(`/start?${qs({ cmd: 'ls', pwd: '/', term: 'Bad Term' })}`)).status).toBe(400);
    });

    it('does not double-decode: %, +, & and = survive (regression)', async () => {
      for (const cmd of ["printf '%41 100%'", 'echo a+b', 'curl "x?a=1&b=2"', 'echo %E2%82%AC', '%']) {
        await runCommand(cmd);
        expect(lastBlock().command).toBe(cmd);
      }
    });

    it('stores any command string exactly (unicode, newlines, tabs, ANSI)', async () => {
      await fc.assert(
        fc.asyncProperty(fc.string({ minLength: 1, unit: 'grapheme' }), async (cmd) => {
          await runCommand(cmd);
          expect(lastBlock().command).toBe(cmd);
        }),
        { numRuns: 40 }
      );
    });

    it.each([
      [{ pwd: '/' }, 'cmd and pwd'],
      [{ cmd: 'ls' }, 'cmd and pwd'],
      [{ cmd: '', pwd: '/' }, 'cmd and pwd'],
      [{ cmd: 'ls', pwd: '/', sid: '../../etc' }, 'Invalid sid'],
      [{ cmd: 'ls', pwd: '/', sid: 'x'.repeat(65) }, 'Invalid sid'],
    ])('/start with %j → 400', async (params, message) => {
      const res = await get(`/start?${qs(params as Record<string, string>)}`);
      expect(res.status).toBe(400);
      expect(res.body).toContain(message);
    });

    it.each(['', 'abc', '1.5', '12abc', '0x1', ' 1', '99999999999'])('/end with exitCode=%j → 400', async (code) => {
      await get(`/start?${qs({ cmd: 'ls', pwd: '/' })}`);
      const res = await get(`/end?${qs({ exitCode: code })}`);
      expect(res.status).toBe(400);
    });

    it('/end without exitCode → 400', async () => {
      expect((await get('/end')).status).toBe(400);
    });

    it('accepts negative exit codes', async () => {
      await runCommand('x', { exitCode: -1 });
      expect(lastBlock().exitCode).toBe(-1);
    });

    it('/end with nothing in progress returns 200 with an empty body', async () => {
      const res = await get('/end?exitCode=0');
      expect(res.status).toBe(200);
      expect(res.body).toBe('');
      expect(d.ringBuffer.size).toBe(0);
    });

    it('a second /start finalizes the in-progress block with a null exit code (Req 3.6)', async () => {
      await get(`/start?${qs({ cmd: 'first', pwd: '/' })}`);
      await get(`/start?${qs({ cmd: 'second', pwd: '/' })}`);
      expect(d.ringBuffer.getAll().map((b) => [b.command, b.exitCode])).toEqual([['first', null]]);
      await get('/end?exitCode=0');
      expect(d.ringBuffer.getAll().map((b) => [b.command, b.exitCode])).toEqual([
        ['first', null],
        ['second', 0],
      ]);
    });

    it('keeps concurrent terminal sessions apart', async () => {
      await get(`/start?${qs({ cmd: 'in A', pwd: '/a', sid: 'A' })}`);
      await get(`/start?${qs({ cmd: 'in B', pwd: '/b', sid: 'B' })}`);
      await get(`/end?${qs({ exitCode: '1', sid: 'A' })}`);
      await get(`/end?${qs({ exitCode: '2', sid: 'B' })}`);
      expect(d.ringBuffer.getAll().map((b) => [b.command, b.exitCode])).toEqual([
        ['in A', 1],
        ['in B', 2],
      ]);
    });

    it('handles many sessions in parallel', async () => {
      const big = await startTestDaemon({ configDir: dir, ringBufferSize: 100 });
      try {
        await Promise.all(
          Array.from({ length: 40 }, async (_, i) => {
            const sid = `s${i}`;
            await request(big.port, `/start?${qs({ cmd: `cmd ${i}`, pwd: '/', sid })}`);
            await request(big.port, `/end?${qs({ exitCode: String(i), sid })}`);
          })
        );
        const blocks = big.ringBuffer.getAll();
        expect(blocks).toHaveLength(40);
        for (const b of blocks) expect(b.command).toBe(`cmd ${b.exitCode}`);
      } finally {
        await big.stop();
      }
    });

    it('finalizes the oldest session when too many are in progress', async () => {
      const small = await startTestDaemon({ configDir: dir, maxActiveSessions: 2 });
      try {
        for (const sid of ['a', 'b', 'c']) {
          await request(small.port, `/start?${qs({ cmd: sid, pwd: '/', sid })}`);
        }
        expect(small.ringBuffer.getAll().map((b) => b.command)).toEqual(['a']);
        expect((await request(small.port, '/end?exitCode=0&sid=a')).body).toBe('');
        expect((await request(small.port, '/end?exitCode=0&sid=c')).body).toContain('[COPY CMD]');
      } finally {
        await small.stop();
      }
    });

    it('attaches the session capture output to the block', async () => {
      await runCommand('make', { sid: 'tty1', output: 'building...\n\x1b[32mdone\x1b[0m\n' });
      expect(lastBlock().output).toBe('building...\n\x1b[32mdone\x1b[0m\n');
      await runCommand('other', { sid: 'tty2', output: 'second session' });
      expect(lastBlock().output).toBe('second session');
    });
  });

  describe('/copy', () => {
    it('[COPY BOTH] copies "$ command" and the output together', async () => {
      await runCommand('git status', { output: 'On branch main\nnothing to commit\n' });
      const res = await get(`/copy?id=${lastBlock().id}&type=both`);
      expect(res.body).toBe('Copied command and output to clipboard');
      expect(d.clipboard.last).toBe('$ git status\nOn branch main\nnothing to commit\n');
    });

    it('answers a browser (http links) with a page that closes itself', async () => {
      await runCommand('ls');
      const res = await get(`/copy?id=${lastBlock().id}&type=cmd`, {
        Accept: 'text/html,application/xhtml+xml',
        'Sec-Fetch-Site': 'none',
      });
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.body).toContain('Copied command to clipboard');
      expect(res.body).toContain('window.close()');
      const missing = await get('/copy?id=nope&type=cmd', { Accept: 'text/html' });
      expect(missing.status).toBe(404);
      expect(missing.body).not.toContain('window.close()');
      expect(missing.body).not.toContain('<script>alert'); // escaped
    });

    it('copies the bare command and the raw output', async () => {
      await runCommand('echo hi', { output: 'hi\r\n' });
      const id = lastBlock().id;
      const cmd = await get(`/copy?id=${id}&type=cmd`);
      expect(cmd.status).toBe(200);
      expect(d.clipboard.last).toBe('echo hi');
      expect((await get(`/copy?id=${id}&type=output`)).status).toBe(200);
      expect(d.clipboard.last).toBe('hi\r\n');
    });

    it('responds within 50ms (Req 5.6 / 10.5)', async () => {
      await runCommand('ls');
      // Best of 5: other test files running in parallel can stall any single request
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const started = performance.now();
        await get(`/copy?id=${lastBlock().id}&type=cmd`);
        times.push(performance.now() - started);
      }
      expect(Math.min(...times)).toBeLessThan(50);
    });

    it('writes the output byte-for-byte', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ unit: fc.constantFrom('a', ' ', '\t', '\n', '\r', '\x1b[1;31m', '\x1b[0m', 'é', '🚀', '%', '"') }),
          async (output) => {
            await runCommand('cat f');
            lastBlock().output = output;
            await get(`/copy?id=${lastBlock().id}&type=output`);
            expect(d.clipboard.last).toBe(output);
          }
        ),
        { numRuns: 30 }
      );
    });

    it.each([
      ['/copy?type=cmd', 400],
      ['/copy?id=x', 400],
      ['/copy?id=x&type=html', 400],
      ['/copy?id=unknown&type=cmd', 404],
    ])('%s → %i and nothing copied', async (p, status) => {
      expect((await get(p)).status).toBe(status);
      expect(d.clipboard.writes).toEqual([]);
    });

    it('clipboard failure → 500, logged (Req 9.2)', async () => {
      await runCommand('ls');
      d.clipboard.fail = true;
      const res = await get(`/copy?id=${lastBlock().id}&type=cmd`);
      expect(res.status).toBe(500);
      expect(res.body).toContain('clipboard unavailable');
      expect(d.logs.some((l) => l.includes('Clipboard write failed'))).toBe(true);
    });
  });

  describe('/copy-last (the keyboard shortcut)', () => {
    /** Runs a command in a session that captures output (like `clipcmd shell`). */
    const captured = (cmd: string, output: string, sid = 'k1', exitCode = 0) => runCommand(cmd, { sid, output, exitCode });

    it("copies the newest output of the caller's terminal, skipping commands that printed nothing", async () => {
      await captured('npm test', 'FAIL src/a.test.ts\n', 'k1', 1);
      await captured('ls', 'other terminal\n', 'k2');
      await captured('clear', '');
      const res = await get('/copy-last?sid=k1&type=output');
      expect([res.status, res.body]).toEqual([200, 'Copied output of npm test']);
      expect(d.clipboard.last).toBe('FAIL src/a.test.ts\n');
      expect((await get('/copy-last?sid=k1')).status).toBe(200); // type defaults to output
      expect(d.clipboard.last).toBe('FAIL src/a.test.ts\n');
      await get('/copy-last?sid=k1&type=both');
      expect(d.clipboard.last).toBe('$ npm test\nFAIL src/a.test.ts\n');
      // The command itself is always the newest one
      await get('/copy-last?sid=k1&type=cmd');
      expect(d.clipboard.last).toBe('clear');
      await get('/copy-last?sid=k2');
      expect(d.clipboard.last).toBe('other terminal\n');
    });

    it('says why there is nothing to copy', async () => {
      const reason = async (path: string) => {
        const res = await get(path);
        expect(res.status).toBe(404);
        return res.body;
      };
      expect(await reason('/copy-last?sid=fresh')).toBe('No command has finished in this terminal yet.');
      await runCommand('cd src', { sid: 'plain' }); // no clipcmd shell: output is not captured
      expect(await reason('/copy-last?sid=plain')).toBe('This terminal does not capture command output.');
      await captured('cd src', '', 'quiet');
      expect(await reason('/copy-last?sid=quiet&type=both')).toBe('The recent commands in this terminal printed nothing.');
      expect(d.clipboard.writes).toEqual([]);
      // ...but the command can still be copied
      expect((await get('/copy-last?sid=plain&type=cmd')).status).toBe(200);
      expect(d.clipboard.last).toBe('cd src');
    });

    it('validates its input', async () => {
      expect((await get('/copy-last?sid=k1&type=all')).status).toBe(400);
      expect((await get('/copy-last?sid=../x')).status).toBe(400);
      expect((await request(d.port, '/copy-last', { method: 'POST' })).status).toBe(405);
    });

    it('reports a clipboard failure', async () => {
      await captured('ls', 'a\n');
      d.clipboard.fail = true;
      expect((await get('/copy-last?sid=k1')).status).toBe(500);
    });
  });

  describe('exit marker', () => {
    const plain = (body: string) => body.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;]*m/g, '');

    it('starts each button line with ✓ or ✗ exit N', async () => {
      expect(plain((await runCommand('true', { sid: 's1' })).body)).toMatch(/^\u2713 \[COPY CMD\]/);
      expect(plain((await runCommand('false', { sid: 's1', exitCode: 1 })).body)).toMatch(/^\u2717 exit 1 \[COPY CMD\]/);
    });

    it('can be turned off', async () => {
      const off = await startTestDaemon({ configDir: dir, exitMarker: false });
      try {
        await request(off.port, `/start?${qs({ cmd: 'false', pwd: '/', sid: 'o' })}`);
        const body = (await request(off.port, '/end?exitCode=1&sid=o')).body;
        expect(plain(body)).toMatch(/^\[COPY CMD\] \[\+\]/);
      } finally {
        await off.stop();
      }
    });

    it('is left out in VS Code while an extension that does not know it checks in', async () => {
      let now = 1_000_000;
      const vs = await startTestDaemon({ configDir: dir, now: () => now });
      try {
        const line = async (term?: string) => {
          await request(vs.port, `/start?${qs({ cmd: 'ls', pwd: '/', sid: 'v', ...(term ? { term } : {}) })}`);
          return plain((await request(vs.port, '/end?exitCode=0&sid=v')).body);
        };
        expect(await line('vscode')).toMatch(/^\u2713 /); // no extension at all: nothing is captured
        await request(vs.port, '/client?kind=vscode'); // clipcmd extension 0.0.3 or older
        expect(await line('vscode')).toMatch(/^\[COPY CMD\]/);
        expect(await line()).toMatch(/^\u2713 /); // other terminals are not affected
        await request(vs.port, '/client?kind=vscode&marker=1');
        expect(await line('vscode')).toMatch(/^\[COPY CMD\]/); // the old one may still be around
        now += 6 * 60 * 1000;
        await request(vs.port, '/client?kind=vscode&marker=1');
        expect(await line('vscode')).toMatch(/^\u2713 \[COPY CMD\] \[COPY OUTPUT\]/);
      } finally {
        await vs.stop();
      }
    });
  });

  describe('/select and /copy-selected', () => {
    it('[+] collects blocks and puts the whole collection on the clipboard right away', async () => {
      await runCommand('first', { output: 'one' });
      const a = lastBlock().id;
      await runCommand('second', { output: 'two\n' });
      const b = lastBlock().id;

      expect((await get(`/select?id=${b}`)).body).toBe('Added to collection: 1 command copied');
      expect(d.clipboard.last).toBe('$ second\ntwo\n\n\n');
      // Clicking an older block still keeps chronological order
      expect((await get(`/select?id=${a}`)).body).toBe('Added to collection: 2 commands copied');
      expect(d.clipboard.last).toBe('$ first\none\n\n$ second\ntwo\n\n\n');
      // Toggling off rewrites the clipboard without it
      expect((await get(`/select?id=${b}`)).body).toBe('Removed from collection: 1 command left');
      expect(d.clipboard.last).toBe('$ first\none\n\n');
      // Removing the last one leaves the clipboard alone
      const writes = d.clipboard.writes.length;
      expect((await get(`/select?id=${a}`)).body).toBe('Removed from collection: 0 commands left');
      expect(d.clipboard.writes.length).toBe(writes);
    });

    it('[+] reports a clipboard failure', async () => {
      await runCommand('a');
      d.clipboard.fail = true;
      expect((await get(`/select?id=${lastBlock().id}`)).status).toBe(500);
    });

    it('/select validates its input', async () => {
      expect((await get('/select')).status).toBe(400);
      expect((await get('/select?id=nope')).status).toBe(404);
      expect(d.queue.size).toBe(0);
    });

    it('copies selected blocks in chronological order with the exact format', async () => {
      await runCommand('one', { output: 'out1\n' });
      await runCommand('two', { output: '' });
      await runCommand('three', { output: 'out3' });
      const [b1, , b3] = d.ringBuffer.getAll();
      await get(`/select?id=${b3.id}`); // selected newest first
      await get(`/select?id=${b1.id}`);

      const res = await get('/copy-selected');
      expect(res.status).toBe(200);
      expect(res.body).toBe('Copied 2 blocks to clipboard');
      expect(d.clipboard.last).toBe('$ one\nout1\n\n\n$ three\nout3\n\n');
      expect(d.queue.size).toBe(0);
    });

    it('empty queue copies an empty string with 200 (Req 6.5)', async () => {
      const res = await get('/copy-selected');
      expect(res.status).toBe(200);
      expect(d.clipboard.writes).toEqual(['']);
    });

    it('keeps the queue when the clipboard write fails', async () => {
      await runCommand('a');
      await get(`/select?id=${lastBlock().id}`);
      d.clipboard.fail = true;
      expect((await get('/copy-selected')).status).toBe(500);
      expect(d.queue.size).toBe(1);
    });

    it('drops evicted blocks from the selection', async () => {
      await runCommand('oldest');
      const oldest = lastBlock().id;
      await get(`/select?id=${oldest}`);
      for (let i = 0; i < 5; i++) await runCommand(`cmd ${i}`); // capacity is 5
      expect(d.ringBuffer.get(oldest)).toBeUndefined();
      expect(d.queue.has(oldest)).toBe(false);
      expect((await get(`/copy?id=${oldest}&type=cmd`)).status).toBe(404);
    });
  });
});

describe('POST /output (output captured by clipcmd shell or the VS Code extension)', () => {
  let dir: string;
  let d: TestDaemon;
  const post = (p: string, body: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: d.port, path: p, method: 'POST', headers, agent: false }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
      req.on('error', reject);
      req.end(body);
    });

  beforeEach(async () => {
    dir = makeTempDir();
    d = await startTestDaemon({ configDir: dir, maxOutputBytes: 10 });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  it('attaches output by session and command counter, even before /end', async () => {
    await request(d.port, `/start?${qs({ cmd: 'ls', pwd: '/', sid: 's1', seq: '7' })}`);
    expect((await post('/output?sid=s1&seq=7', 'a.txt')).status).toBe(200); // before /end
    await request(d.port, '/end?exitCode=0&sid=s1');
    const block = d.ringBuffer.getAll()[0];
    expect(block).toMatchObject({ command: 'ls', output: 'a.txt', outputFromClient: true, seq: 7 });

    expect((await post('/output?sid=s1&seq=7', 'b.txt')).status).toBe(200); // after /end
    expect(d.ringBuffer.getAll()[0].output).toBe('b.txt');
    expect((await post('/output?sid=s1&seq=8', 'x')).status).toBe(404);
    expect((await post('/output?sid=other&seq=7', 'x')).status).toBe(404);
  });

  it('attaches output by command text for VS Code', async () => {
    await request(d.port, `/start?${qs({ cmd: 'npm test ', pwd: '/', sid: 'bash1', term: 'vscode' })}`);
    await request(d.port, '/end?exitCode=0&sid=bash1');
    // VS Code's terminal pid can differ from the hook's session (Git Bash launcher)
    expect((await post(`/output?${qs({ sid: '999', cmd: 'npm test' })}`, 'ok')).status).toBe(200);
    expect(d.ringBuffer.getAll()[0].output).toBe('ok');
    expect((await post(`/output?${qs({ cmd: 'something else' })}`, 'x')).status).toBe(404);
  });

  it('keeps only the last maxOutputBytes', async () => {
    await request(d.port, `/start?${qs({ cmd: 'ls', pwd: '/', sid: 's', seq: '1' })}`);
    await post('/output?sid=s&seq=1', '0123456789abcdef');
    await request(d.port, '/end?exitCode=0&sid=s');
    expect(d.ringBuffer.getAll()[0].output).toBe('6789abcdef');
  });

  it('validates its input and method', async () => {
    expect((await post('/output', 'x')).status).toBe(400);
    expect((await post('/output?seq=1', 'x')).status).toBe(400); // seq needs sid
    expect((await post('/output?sid=a&seq=abc', 'x')).status).toBe(400);
    expect((await post('/output?sid=../x&cmd=ls', 'x')).status).toBe(400);
    expect((await request(d.port, '/output?cmd=ls')).status).toBe(405);
    expect((await post('/copy?id=x&type=cmd', '')).status).toBe(405);
    expect((await post('/output?cmd=ls', 'x', { Origin: 'https://evil.example' })).status).toBe(403);
  });

  it('/client only accepts the VS Code extension', async () => {
    expect((await request(d.port, '/client?kind=vscode')).body).toBe('{"status":"ok"}');
    expect((await request(d.port, '/client?kind=other')).status).toBe(400);
  });
});

describe('Windows shortcut buttons and the click tip', () => {
  let dir: string;
  let d: TestDaemon;
  const calls: Array<[string, string, string]> = [];
  const forgotten: string[] = [];
  let linkFor: ((button: string) => string | undefined) | undefined;
  let tip: string | undefined;

  beforeEach(async () => {
    dir = makeTempDir();
    calls.length = 0;
    forgotten.length = 0;
    linkFor = (button) => `file:///C:/links/${button}.lnk`;
    tip = undefined;
    d = await startTestDaemon({
      configDir: dir,
      ringBufferSize: 2,
      linkScheme: () => 'clipcmd',
      buttonLinks: {
        urlFor: (blockId, button, link) => {
          calls.push([blockId, button, link]);
          return linkFor?.(button);
        },
        forget: (blockId) => forgotten.push(blockId),
      },
      clickTip: () => tip,
    });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  async function run(sid: string, term?: string): Promise<string> {
    await request(d.port, `/start?${qs({ cmd: `echo ${sid}`, pwd: '/', sid, ...(term ? { term } : {}) })}`);
    return (await request(d.port, `/end?exitCode=0&sid=${sid}`)).body;
  }

  it('links each Windows Terminal button to a shortcut for its clipcmd:// link', async () => {
    const body = await run('wt1', 'wt');
    const id = d.ringBuffer.getAll()[0].id;
    expect(calls).toEqual([
      [id, 'cmd', `${urlScheme()}://copy?id=${id}&type=cmd`],
      [id, 'select', `${urlScheme()}://select?id=${id}`],
    ]);
    expect(body).toContain('\x1b]8;;file:///C:/links/cmd.lnk\x07[COPY CMD]');
    expect(body).toContain('\x1b]8;;file:///C:/links/select.lnk\x07[+]');
    expect(body).not.toContain(`${urlScheme()}://`);
  });

  it('also uses shortcuts when the terminal is unknown (Windows Terminal adopting a Start menu window)', async () => {
    const body = await run('plain');
    expect(calls.map((c) => c[1])).toEqual(['cmd', 'select']);
    expect(body).toContain('\x1b]8;;file:///C:/links/cmd.lnk\x07[COPY CMD]');
    expect(body).not.toContain(`${urlScheme()}://`);
  });

  it('keeps clipcmd:// links in VS Code, and when no shortcut could be written', async () => {
    expect(await run('vs', 'vscode')).toContain(`${urlScheme()}://copy?id=`);
    expect(calls).toEqual([]);
    linkFor = () => undefined;
    expect(await run('wt2', 'wt')).toContain(`${urlScheme()}://copy?id=`);
    expect(await run('plain2')).toContain(`${urlScheme()}://copy?id=`);
  });

  it('gives the Claude desktop app web links, the only kind its terminal opens', async () => {
    const body = await run('cd1', 'claude-desktop');
    const id = d.ringBuffer.getAll()[0].id;
    expect(calls).toEqual([]);
    expect(body).toContain(`\x1b]8;;http://127.0.0.1:${d.port}/copy?id=${id}&type=cmd\x07[COPY CMD]`);
    expect(body).toContain(`\x1b]8;;http://127.0.0.1:${d.port}/select?id=${id}\x07[+]`);
    expect(body).not.toContain('file:///');
    expect(body).not.toContain(`${urlScheme()}://`);
    expect(body).toContain('for output buttons here, type `clipcmd shell`');

    // and a click on one copies
    const click = await request(d.port, `/copy?id=${id}&type=cmd`, {
      headers: { Accept: 'text/html', 'Sec-Fetch-Site': 'none' },
    });
    expect(click.status).toBe(200);
    expect(click.body).toContain('Copied command to clipboard');
    expect(d.clipboard.writes).toEqual(['echo cd1']);
  });

  it('removes the shortcuts of commands that fall out of the history', async () => {
    await run('a', 'wt');
    const first = d.ringBuffer.getAll()[0].id;
    await run('b', 'wt');
    expect(forgotten).toEqual([]);
    await run('c', 'wt'); // capacity 2: the first block is evicted
    expect(forgotten).toEqual([first]);
  });

  it('adds the click tip to a session’s first buttons only', async () => {
    tip = 'clipcmd: hold Ctrl and click a button to copy.';
    expect(await run('s1', 'wt')).toContain(tip);
    expect(await run('s1', 'wt')).not.toContain(tip);
    expect(await run('s2', 'wt')).toContain(tip);
    tip = undefined;
    expect(await run('s3', 'wt')).not.toContain('hold Ctrl');
  });

  it('asks for the click tip of the session’s terminal', async () => {
    const terms: Array<string | undefined> = [];
    await d.stop();
    d = await startTestDaemon({
      configDir: dir,
      clickTip: (term) => {
        terms.push(term);
        return undefined;
      },
    });
    await run('t1', 'claude-desktop');
    await run('t2');
    expect(terms).toEqual(['claude-desktop', undefined]);
  });
});

describe('copy confirmation', () => {
  let dir: string;
  let d: TestDaemon;
  const confirmed: string[] = [];

  beforeEach(async () => {
    dir = makeTempDir();
    confirmed.length = 0;
    d = await startTestDaemon({ configDir: dir, onCopied: (message) => confirmed.push(message) });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  async function block(cmd: string): Promise<string> {
    await request(d.port, `/start?${qs({ cmd, pwd: '/', sid: cmd })}`);
    await request(d.port, `/end?exitCode=0&sid=${cmd}`);
    return d.ringBuffer.getAll().at(-1)!.id;
  }

  it('says what each click copied, after the copy', async () => {
    const a = await block('a');
    const b = await block('b');
    for (const type of ['cmd', 'output', 'both']) await request(d.port, `/copy?id=${a}&type=${type}`);
    await request(d.port, `/select?id=${a}`);
    await request(d.port, `/select?id=${b}`);
    await request(d.port, `/select?id=${a}`);
    await request(d.port, `/select?id=${a}`);
    await request(d.port, '/copy-selected');
    expect(confirmed).toEqual([
      'Copied command',
      'Copied output',
      'Copied command + output',
      'Collected: 1 command copied',
      'Collected: 2 commands copied',
      'Removed: 1 command left',
      'Collected: 2 commands copied',
      'Copied 2 commands',
    ]);
  });

  it('names the command the keyboard shortcut copied from', async () => {
    fs.mkdirSync(d.sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(d.sessionsDir, 'k.log'), '');
    await request(d.port, `/start?${qs({ cmd: 'npm   run build --workspace packages/some-long-package-name', pwd: '/', sid: 'k' })}`);
    fs.appendFileSync(path.join(d.sessionsDir, 'k.log'), 'error TS2304\n');
    await request(d.port, '/end?exitCode=2&sid=k');
    await request(d.port, '/copy-last?sid=k');
    await request(d.port, '/copy-last?sid=k&type=both');
    await request(d.port, '/copy-last?sid=k&type=cmd');
    await request(d.port, '/copy-last?sid=nobody');
    expect(confirmed).toEqual([
      'Copied output: npm run build --workspace packages/some\u2026',
      'Copied command + output: npm run build --workspace packages/some\u2026',
      'Copied command: npm run build --workspace packages/some\u2026',
    ]);
  });

  it('says when the clipboard write failed, on every path that copies', async () => {
    const a = await block('a');
    await request(d.port, '/copy?id=nope&type=cmd');
    await request(d.port, `/copy?id=${a}&type=bogus`);
    expect(confirmed).toEqual([]);

    d.clipboard.fail = true;
    const paths = [`/copy?id=${a}&type=cmd`, '/copy-last?sid=a&type=cmd', `/select?id=${a}`, '/copy-selected', `/send?id=${a}`];
    for (const path of paths) expect((await request(d.port, path)).status, path).toBe(500);
    expect(confirmed).toEqual(paths.map(() => 'Copy failed: could not write to the clipboard'));
  });

  it('a failing confirmation does not fail the copy', async () => {
    await d.stop();
    d = await startTestDaemon({
      configDir: dir,
      onCopied: () => {
        throw new Error('no display');
      },
    });
    const b = await block('b');
    const res = await request(d.port, `/copy?id=${b}&type=cmd`);
    expect([res.status, res.body]).toEqual([200, 'Copied command to clipboard']);
    expect(d.logs.join('\n')).toContain('Copy confirmation failed: no display');
  });
});

describe('DaemonServer lifecycle', () => {
  let dir: string;
  const saved = process.env.CLIPCMD_CONFIG_DIR;

  beforeEach(() => {
    dir = makeTempDir();
    process.env.CLIPCMD_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLIPCMD_CONFIG_DIR;
    else process.env.CLIPCMD_CONFIG_DIR = saved;
    removeDir(dir);
  });

  function makeServer(port: number, onShutdown?: () => void): DaemonServer {
    return new DaemonServer(
      new RingBuffer(10),
      new MultiSelectQueue(),
      new FileTailCapture({ sessionsDir: () => dir }),
      new FakeClipboard(),
      port,
      { onShutdown }
    );
  }

  it('writes {port}:{pid} after binding to 127.0.0.1 only, and removes it on stop', async () => {
    const server = makeServer(0);
    await server.start();
    expect(readPortFile()).toEqual({ port: server.getPort(), pid: process.pid });
    await expect(server.start()).rejects.toThrow(/already started/);
    await server.stop();
    expect(fs.existsSync(path.join(dir, 'port'))).toBe(false);
    await server.stop(); // idempotent
  });

  it('does not delete a Port_File that now belongs to another daemon', async () => {
    const server = makeServer(0);
    await server.start();
    writePortFile(1234, process.pid + 1);
    await server.stop();
    expect(readPortFile()).toEqual({ port: 1234, pid: process.pid + 1 });
  });

  it('scans past busy ports (Req 1.2)', async () => {
    const probe = makeServer(0);
    await probe.start();
    const busy = probe.getPort();
    const second = makeServer(busy);
    try {
      await second.start();
      expect(second.getPort()).toBeGreaterThan(busy);
      expect(second.getPort()).toBeLessThanOrEqual(busy + 10);
    } finally {
      await second.stop();
      await probe.stop();
    }
  });

  it('fails clearly when every port in range is taken', async () => {
    const base = 47100 + Math.floor(Math.random() * 500);
    const held: net.Server[] = [];
    try {
      for (let p = base; p <= base + 10; p++) held.push(await occupyPort(p));
    } catch {
      held.forEach((s) => s.close());
      return; // environment already uses one of these ports; skip
    }
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarning);
    try {
      await expect(makeServer(base).start()).rejects.toThrow(`Failed to bind to any port in range ${base}–${base + 10}`);
      await new Promise((r) => setImmediate(r));
      // Regression: each failed attempt used to leak a 'listening' listener
      expect(warnings).not.toContain('MaxListenersExceededWarning');
    } finally {
      process.off('warning', onWarning);
      held.forEach((s) => s.close());
    }
  });

  it('/shutdown answers, closes the server and calls onShutdown', async () => {
    let shutdownCalled = false;
    const server = makeServer(0, () => (shutdownCalled = true));
    await server.start();
    const port = server.getPort();
    const res = await request(port, '/shutdown');
    expect(res.body).toBe('Shutting down');
    await new Promise((r) => setTimeout(r, 200));
    expect(shutdownCalled).toBe(true);
    await expect(request(port, '/health')).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'port'))).toBe(false);
  });
});

describe('the [→ AI] button, /send and /history', () => {
  let dir: string;
  let d: TestDaemon;
  let now: number;
  const get = (p: string, headers?: Record<string, string>) => request(d.port, p, { headers });
  const plain = (body: string) => body.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;]*m/g, '');

  /** Marks a session as running inside `clipcmd shell` (it has a capture file). */
  const wrap = (sid: string) => {
    fs.mkdirSync(d.sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(d.sessionsDir, `${sid}.log`), '');
  };
  const start = (cmd: string, sid: string, extra: Record<string, string> = {}) =>
    get(`/start?${qs({ cmd, pwd: extra.pwd ?? '/home/u/proj', sid, ...extra })}`);
  /** A finished command with output; returns its /end body. */
  async function finished(cmd: string, sid: string, output: string, exitCode = 0, extra: Record<string, string> = {}) {
    await start(cmd, sid, extra);
    const body = (await get(`/end?${qs({ exitCode: String(exitCode), sid })}`)).body;
    if (output !== '') {
      // As the VS Code extension sends it, right after /end
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: d.port, path: `/output?${qs({ sid, cmd })}`, method: 'POST', agent: false },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.end(output);
      });
      expect(status).toBe(200);
    }
    return body;
  }
  const inbox = (sid: string) => {
    const file = path.join(d.sessionsDir, `${sid}.send`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  };
  const idOf = (command: string) => d.ringBuffer.getAll().find((b) => b.command === command)!.id;

  beforeEach(async () => {
    dir = makeTempDir();
    now = 1_000_000;
    d = await startTestDaemon({ configDir: dir, now: () => now });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  describe('the button', () => {
    it('follows commands with output, links to /send, and matches the button-line pattern', async () => {
      wrap('w');
      const body = await finished('npm test', 'w', 'FAIL', 1);
      expect(body).toContain(`\x1b]8;;http://127.0.0.1:${d.port}/send?id=${idOf('npm test')}\x07[→ AI]\x1b]8;;\x07`);
      expect(BUTTONS_LINE.test(plain(body).trimEnd())).toBe(true);
    });

    it('is left out without output, after an agent session, and when turned off', async () => {
      expect(plain(await finished('ls', 'plain', ''))).not.toContain('AI]');
      wrap('w');
      expect(plain(await finished('claude', 'w', 'bye'))).not.toContain('AI]');
      const off = await startTestDaemon({ configDir: dir, agentButton: false });
      try {
        fs.writeFileSync(path.join(off.sessionsDir, 'w.log'), '');
        await request(off.port, `/start?${qs({ cmd: 'ls', pwd: '/', sid: 'w' })}`);
        expect(plain((await request(off.port, '/end?exitCode=0&sid=w')).body)).toMatch(/\[\+\]\s*$/);
      } finally {
        await off.stop();
      }
    });

    it('is left out in VS Code while an extension that does not know it checks in', async () => {
      const line = async () => plain(await finished('ls', 'v', 'x', 0, { term: 'vscode' }));
      await get('/client?kind=vscode&marker=1'); // clipcmd extension 0.0.4
      expect(await line()).toMatch(/\[\+\]\s*$/);
      await get('/client?kind=vscode&marker=1&agent=1');
      expect(await line()).toMatch(/\[\+\]\s*$/); // the old one may still be around
      now += 6 * 60 * 1000;
      await get('/client?kind=vscode&marker=1&agent=1');
      expect(await line()).toMatch(/\[\+\] \[→ AI\]\s*$/);
    });
  });

  describe('/send', () => {
    it('copies the command and output for AI when no agent is running', async () => {
      await finished('npm test', 'a', 'FAIL src/x.test.ts', 1);
      const res = await get(`/send?id=${idOf('npm test')}`);
      expect(res).toMatchObject({ status: 200, body: "Copied for AI: paste it into your agent's chat" });
      expect(d.clipboard.last).toBe(
        'I ran this in /home/u/proj and it failed with exit code 1:\n\n```\n$ npm test\nFAIL src/x.test.ts\n```\n'
      );
      expect(fs.existsSync(d.sessionsDir) ? fs.readdirSync(d.sessionsDir).filter((f) => f.endsWith('.send')) : []).toEqual([]);
    });

    it('pastes into a terminal agent that runs inside clipcmd shell', async () => {
      await finished('npm test', 'a', 'FAIL', 1);
      wrap('agent');
      await start('claude --resume', 'agent');
      const res = await get(`/send?id=${idOf('npm test')}`);
      expect(res.body).toBe('Sent to claude');
      expect(inbox('agent')).toEqual({ mode: 'paste', text: d.clipboard.last, at: now });
    });

    it('cannot reach an agent outside clipcmd shell and VS Code', async () => {
      await finished('npm test', 'a', 'FAIL', 1);
      await start('claude', 'unwrapped');
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toMatch(/^Copied for AI/);
      expect(inbox('unwrapped')).toBeUndefined();
    });

    it('prefers the agent working in the folder of the command, then the newest', async () => {
      await finished('make', 'a', 'error', 2, { pwd: '/home/u/proj/sub' });
      wrap('far');
      wrap('near');
      wrap('newest');
      await start('codex', 'near', { pwd: '/home/u/proj' });
      now += 1000;
      await start('gemini', 'newest', { pwd: '/elsewhere' });
      expect((await get(`/send?id=${idOf('make')}`)).body).toBe('Sent to codex');
      expect(inbox('near')?.mode).toBe('paste');

      await finished('ls', 'b', 'x', 0, { pwd: '/tmp' });
      expect((await get(`/send?id=${idOf('ls')}`)).body).toBe('Sent to gemini');
      expect(inbox('newest')?.mode).toBe('paste');
    });

    it('skips an agent whose terminal was closed (its clipcmd shell session file is gone)', async () => {
      await finished('npm test', 'a', 'FAIL', 1);
      wrap('older');
      await start('claude', 'older');
      now += 1000;
      wrap('closed');
      await start('codex', 'closed');
      fs.rmSync(path.join(d.sessionsDir, 'closed.log'));
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toBe('Sent to claude');
      expect(inbox('closed')).toBeUndefined();

      fs.rmSync(path.join(d.sessionsDir, 'older.log'));
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toMatch(/^Copied for AI/);
      // Even when a new session reuses the id later, the old command is gone
      wrap('closed');
      expect(JSON.parse((await get('/history')).body).running).toEqual([]);
    });

    it('reaches agents in VS Code terminals, and else VS Code’s chat, while the extension can take them', async () => {
      await finished('npm test', 'v1', 'FAIL', 1, { term: 'vscode' });
      await start('claude', 'v2', { term: 'vscode' });
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toMatch(/^Copied for AI/); // no extension
      await get('/client?kind=vscode&marker=1&agent=1');
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toBe('Sent to claude');
      expect(inbox('v2')?.mode).toBe('paste');

      await get(`/end?exitCode=0&sid=v2`); // the agent quit
      expect((await get(`/send?id=${idOf('npm test')}`)).body).toBe('Sent to the chat in VS Code');
      expect(inbox('v1')).toMatchObject({ mode: 'chat', text: expect.stringContaining('$ npm test\nFAIL') });
    });

    it('hides secrets and says how many', async () => {
      await finished('env', 'a', 'GITHUB_TOKEN=abcdef123456\nAPI_KEY=zyxwvu987', 0);
      expect((await get(`/send?id=${idOf('env')}`)).body).toBe("Copied for AI: paste it into your agent's chat (2 secrets hidden)");
      expect(d.clipboard.last).toContain('GITHUB_TOKEN=[REDACTED]\nAPI_KEY=[REDACTED]');
      const raw = await startTestDaemon({ configDir: dir, hideSecrets: false });
      try {
        await request(raw.port, `/start?${qs({ cmd: 'echo GITHUB_TOKEN=abcdef123456', pwd: '/', sid: 'r' })}`);
        await request(raw.port, '/end?exitCode=0&sid=r');
        await request(raw.port, `/send?id=${raw.ringBuffer.getAll()[0].id}`);
        expect(raw.clipboard.last).toContain('GITHUB_TOKEN=abcdef123456');
      } finally {
        await raw.stop();
      }
    });

    it('sends the newest command with output of a session (the VS Code command)', async () => {
      await finished('npm test', 's', 'FAIL', 1);
      await finished('cd src', 's', '');
      expect((await get('/send?sid=s')).status).toBe(200);
      expect(d.clipboard.last).toContain('$ npm test\nFAIL');
      expect((await get('/send?sid=other')).status).toBe(404);
    });

    it('rejects bad requests and web pages', async () => {
      expect((await get('/send')).status).toBe(400);
      expect((await get('/send?id=nope')).status).toBe(404);
      await finished('ls', 'a', 'x');
      expect((await get(`/send?id=${idOf('ls')}`, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
      expect(d.clipboard.writes).toEqual([]);
    });
  });

  describe('/history', () => {
    it('lists finished commands newest first, and the running ones', async () => {
      await finished('npm test', 'a', 'FAIL', 1);
      await finished('ls', 'a', 'x y');
      await start('claude', 'b', { term: 'wt' });
      const res = await get('/history');
      expect(res.headers['content-type']).toMatch(/application\/json/);
      const { commands, running } = JSON.parse(res.body);
      expect(commands.map((c: { command: string }) => c.command)).toEqual(['ls', 'npm test']);
      expect(commands[1]).toEqual({
        id: idOf('npm test'),
        command: 'npm test',
        pwd: '/home/u/proj',
        exitCode: 1,
        finishedAt: now,
        session: 'a',
        terminal: null,
        outputChars: 4,
      });
      expect(running).toEqual([
        { id: expect.any(String), command: 'claude', pwd: '/home/u/proj', startedAt: now, session: 'b', terminal: 'wt', agent: 'claude' },
      ]);
    });

    it('never loses a command that is ending: /history and /output wait until it is filed as finished', async () => {
      wrap('w');
      await start('npm run build', 'w', { seq: '1' });
      const [{ id }] = JSON.parse((await get('/history')).body).running;
      // Its last output takes a moment to be read
      const endCapture = d.capture.endCapture.bind(d.capture);
      let reading!: () => void;
      const started = new Promise<void>((resolve) => (reading = resolve));
      d.capture.endCapture = async (block: string) => {
        reading();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return endCapture(block);
      };
      const ending = get('/end?exitCode=1&sid=w');
      await started;
      const sent = new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: d.port, path: '/output?sid=w&seq=1', method: 'POST', agent: false },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.end('built');
      });
      const res = await get(`/history?id=${id}`);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).commands[0]).toMatchObject({ id, exitCode: 1 });
      expect(await sent).toBe(200);
      await ending;
      expect(d.ringBuffer.getAll()[0].output).toBe('built');
    });

    it('does not list `exit` (it ends the shell, so it never finishes) or commands of ended clipcmd shell sessions', async () => {
      for (const [cmd, sid] of [['exit', 'e1'], ['  logout ', 'e2'], ['exit 3;', 'e3'], ['Exit', 'e4']]) await start(cmd, sid);
      await start('exit-code-checker', 'e5');
      wrap('w');
      await start('npm run dev', 'w');
      const running = async () => JSON.parse((await get('/history')).body).running.map((r: { command: string }) => r.command);
      expect(await running()).toEqual(['exit-code-checker', 'npm run dev']);
      fs.rmSync(path.join(d.sessionsDir, 'w.log'));
      expect(await running()).toEqual(['exit-code-checker']);
      // An `exit` that did not end the shell (bash: "There are stopped jobs") shows no buttons
      expect(await get('/end?exitCode=1&sid=e1')).toMatchObject({ status: 200, body: '' });
    });

    it('gives the output so far of a command still running in clipcmd shell', async () => {
      wrap('w');
      fs.appendFileSync(path.join(d.sessionsDir, 'w.log'), 'earlier prompt\n');
      await start('npm run dev', 'w');
      fs.appendFileSync(path.join(d.sessionsDir, 'w.log'), 'listening on 3000\n');
      const [server] = JSON.parse((await get('/history')).body).running;
      expect(server.output).toBeUndefined(); // only for ?id=
      const one = JSON.parse((await get(`/history?id=${server.id}`)).body);
      expect(one).toMatchObject({ commands: [], running: [{ id: server.id, command: 'npm run dev', output: 'listening on 3000\n' }] });
      fs.appendFileSync(path.join(d.sessionsDir, 'w.log'), 'GET / 200\n');
      expect(JSON.parse((await get(`/history?id=${server.id}`)).body).running[0].output).toBe('listening on 3000\nGET / 200\n');
    });

    it('asks the session’s clipcmd shell for the screen, and falls back to the raw bytes when it does not answer', async () => {
      wrap('w');
      await start('npm run build', 'w', { seq: '3' });
      fs.appendFileSync(path.join(d.sessionsDir, 'w.log'), 'raw 10%\rraw 100%');
      const [build] = JSON.parse((await get('/history')).body).running;
      const output = async () => JSON.parse((await get(`/history?id=${build.id}`)).body).running[0].output;
      // A wrapper from before clipcmd 0.1.3 never answers: the raw capture, after a second
      expect(await output()).toBe('raw 10%\rraw 100%');
      // A current wrapper answers with what its terminal shows
      let seq = 3;
      const wrapper = setInterval(() => answerRunningOutput(d.sessionsDir, 'w', () => ({ seq, text: 'raw 100%' })), 10);
      try {
        expect(await output()).toBe('raw 100%');
        // It answers for another command (vim has the screen, or it just finished): nothing, not raw bytes
        seq = 4;
        expect(await output()).toBe('');
      } finally {
        clearInterval(wrapper);
      }
      expect(fs.readdirSync(d.sessionsDir).sort()).toEqual(['w.log']);
    });

    it('filters, limits, and includes output when asked', async () => {
      await finished('a', 's', 'out a', 1);
      await finished('b', 's', 'out b', 0);
      await finished('c', 's', 'out c', 2);
      const list = async (q: string) => JSON.parse((await get(`/history?${q}`)).body).commands;
      expect((await list('failed=1')).map((c: { command: string }) => c.command)).toEqual(['c', 'a']);
      expect((await list('limit=1')).map((c: { command: string }) => c.command)).toEqual(['c']);
      expect((await list('limit=1'))[0].output).toBeUndefined();
      expect((await list('failed=1&limit=1&output=1'))[0].output).toBe('out c');
      expect((await list('limit=11&output=1'))[0].output).toBeUndefined(); // too many to include output
      expect((await list(`id=${idOf('b')}`))).toMatchObject([{ command: 'b', output: 'out b' }]);
      expect((await get('/history?id=nope')).status).toBe(404);
      expect((await get('/history?limit=-1')).status).toBe(400);
      expect((await get('/history', { Origin: 'https://evil.example' })).status).toBe(403);
    });

    it('asks for the key when the daemon has one', async () => {
      const keyed = await startTestDaemon({ configDir: dir, historyKey: 'k'.repeat(32) });
      try {
        const res = (headers: Record<string, string>) => request(keyed.port, '/history', { headers });
        expect((await res({})).status).toBe(403);
        expect((await res({ 'X-Clipcmd-Key': 'wrong' })).status).toBe(403);
        expect((await res({ 'X-Clipcmd-Key': 'k'.repeat(32) })).status).toBe(200);
      } finally {
        await keyed.stop();
      }
    });
  });
});
