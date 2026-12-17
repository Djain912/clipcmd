/**
 * Hides secrets in command output before it goes to an AI agent (the
 * [→ AI] button and `clipcmd mcp`). Plain copy buttons copy exactly what
 * the terminal showed.
 *
 * Two kinds of matches:
 * - token formats that are secret wherever they appear (GitHub, AWS, OpenAI,
 *   Anthropic, Slack, Stripe, Google, npm, GitLab, Hugging Face, JWTs,
 *   private key blocks);
 * - values next to a secret-sounding name: `DB_PASSWORD=...`,
 *   `"apiKey": "..."`, `Authorization: Bearer ...`, and the password in
 *   `scheme://user:password@host`.
 */

export const SECRET_MASK = '[REDACTED]';

export interface Redaction {
  text: string;
  /** How many secrets were hidden. */
  count: number;
}

const TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** `Authorization: Bearer xyz`, `-H "Authorization: token xyz"` */
const AUTH_HEADER = /(\b(?:proxy-)?authorization\s*[:=]\s*["']?(?:bearer|basic|token|bot)\s+)([^\s"',;]+)/gi;

/** `https://user:password@host` */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)([^\s@/"']+)(@)/gi;

/** `NAME=value`, `NAME: value`, `"name": "value"`, `--name=value` */
const ASSIGNMENT = /(^|[^\w.])((?:export\s+|set\s+|\$env:)?)([A-Za-z_][\w.-]*)(["']?[ \t]*[:=][ \t]*)(["']?)([^\s"'`,;]+)/gm;

/** Words that make a name secret, checked on the name in lowercase without separators. */
const SECRET_NAME = /(?:secret|token|password|passwd|apikey|accesskey|privatekey|credential|sessionkey|signingkey)/;

/** Stand-ins people write instead of a real secret: ****, xxx, <token>, $TOKEN, ${TOKEN}, %TOKEN% */
const PLACEHOLDER = /^(?:\*+|x+|<[^>]*>|\$\{?\w+\}?|%\w+%|\$env:\w+)$/i;

/** Values that are clearly not secrets, even under a secret-sounding name. */
function looksSecret(value: string): boolean {
  if (value.length < 6) return false;
  if (/^\d+$/.test(value)) return false;
  if (/^(?:true|false|null|none|undefined|redacted)$/i.test(value) || PLACEHOLDER.test(value)) return false;
  return !value.includes(SECRET_MASK);
}

function isSecretName(name: string): boolean {
  const flat = name.toLowerCase().replace(/[_.-]/g, '');
  // max_tokens, tokenizer: model settings, not secrets
  if (/tokeni[sz]er|tokens/.test(flat)) return false;
  // PASSWORD_FILE=/run/secrets/db, TOKEN_URL=https://..., passwordless: about a secret, not one
  if (/(?:less|policy|length|file|path|dir|prompt|hint|expires|expiry|type|url|uri|name)$/.test(flat)) return false;
  return SECRET_NAME.test(flat);
}

export function redactSecrets(text: string): Redaction {
  let count = 0;
  let out = text;
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, () => {
      count++;
      return SECRET_MASK;
    });
  }
  out = out.replace(AUTH_HEADER, (whole, before: string, value: string) => {
    if (value === SECRET_MASK) return whole;
    count++;
    return before + SECRET_MASK;
  });
  out = out.replace(URL_PASSWORD, (whole, before: string, value: string, at: string) => {
    if (value === SECRET_MASK || PLACEHOLDER.test(value)) return whole;
    count++;
    return before + SECRET_MASK + at;
  });
  out = out.replace(
    ASSIGNMENT,
    (whole, lead: string, prefix: string, name: string, sep: string, quote: string, value: string) => {
      if (!isSecretName(name) || !looksSecret(value)) return whole;
      count++;
      return `${lead}${prefix}${name}${sep}${quote}${SECRET_MASK}`;
    }
  );
  return { text: out, count };
}
