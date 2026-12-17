import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { redactSecrets, SECRET_MASK } from '../redact';

const M = SECRET_MASK;

describe('redactSecrets', () => {
  it.each([
    ['ghp_' + 'a'.repeat(36), M],
    ['github_pat_' + 'A1_'.repeat(10), M],
    ['key AKIAIOSFODNN7EXAMPLE here', `key ${M} here`],
    ['sk-ant-api03-' + 'x'.repeat(40), M],
    ['OPENAI sk-proj-' + 'Ab1'.repeat(10), `OPENAI ${M}`],
    ['sk_live_' + 'a1'.repeat(12), M],
    ['xoxb-1234567890-abcdef', M],
    ['AIza' + 'b'.repeat(35), M],
    ['npm_' + 'c'.repeat(36), M],
    ['glpat-' + 'd'.repeat(20), M],
    ['hf_' + 'e'.repeat(34), M],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefghijklmnop', M],
  ])('hides the token in %s', (input, expected) => {
    expect(redactSecrets(input)).toEqual({ text: expected, count: 1 });
  });

  it('hides a private key block whole', () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
    expect(redactSecrets(`before\n${key}\nafter`)).toEqual({ text: `before\n${M}\nafter`, count: 1 });
  });

  it('hides values next to secret-sounding names', () => {
    const input = [
      'DB_PASSWORD=hunter22',
      'export GITHUB_TOKEN="abcdef123456"',
      '$env:API_KEY = \'q1w2e3r4t5\'',
      '"clientSecret": "s3cr3t-value",',
      'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG',
      '--password=correcthorse',
      'Password: letmein1',
    ].join('\n');
    const { text, count } = redactSecrets(input);
    expect(text).toBe(
      [
        `DB_PASSWORD=${M}`,
        `export GITHUB_TOKEN="${M}"`,
        `$env:API_KEY = '${M}'`,
        `"clientSecret": "${M}",`,
        `aws_secret_access_key = ${M}`,
        `--password=${M}`,
        `Password: ${M}`,
      ].join('\n')
    );
    expect(count).toBe(7);
  });

  it('hides Authorization headers and passwords in URLs', () => {
    const { text, count } = redactSecrets(
      'curl -H "Authorization: Bearer abc.def-123" https://api.example.com\n' +
        'postgres://app:pa55word@db.internal:5432/app\n'
    );
    expect(text).toBe(`curl -H "Authorization: Bearer ${M}" https://api.example.com\npostgres://app:${M}@db.internal:5432/app\n`);
    expect(count).toBe(2);
  });

  it('leaves ordinary output alone', () => {
    const input = [
      'max_tokens=4096',
      'tokenizer: bert-base-uncased',
      'PASSWORD_FILE=/run/secrets/db',
      'TOKEN_URL=https://auth.example.com/token',
      'password: true',
      'GITHUB_TOKEN=${GITHUB_TOKEN}',
      'API_KEY=<your key>',
      'http://localhost:8080/path',
      'git@github.com:Djain912/clipcmd.git',
      'npm ERR! code E404',
      'SyntaxError: Unexpected token \'export\'',
      'PWD=/home/me/project',
      'Copied 3 secrets? no',
    ].join('\n');
    expect(redactSecrets(input)).toEqual({ text: input, count: 0 });
  });

  it('is idempotent: hiding twice changes nothing more', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const once = redactSecrets(`TOKEN=${s} ghp_${'z'.repeat(36)} ${s}`).text;
        expect(redactSecrets(once)).toEqual({ text: once, count: 0 });
      })
    );
  });
});
