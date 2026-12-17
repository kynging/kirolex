/**
 * **凭证脱敏**（2026-12-17：「KiroLex 自己的记录里不要留凭证明文」，但不能影响任何现有功能）。
 *
 * 纯函数，不 import electron，渲染端（记忆对话框的「这条像凭证」提示）也用。
 *
 * 用在哪：KiroLex **自己的记录落盘 / 落日志之前** —— transcript.jsonl、events.jsonl、history.md、last-injection.md、
 * logs/、failures/、pastes/、draft-pastes.json（调用点见 sessionStore / eventLog / logger / failureBundle / index.ts）。
 * **不用在**：发给模型的内容（这一轮模型要原值才能干活）、会话 files/、attachments/、工作目录、记忆 memory.md。
 *
 * 遮的时候保留能认出来的类型前缀（`AKIA…WXYZ[已遮]`、`Bearer [已遮]`、`sk-ant-[已遮]` …），
 * 所以诊断时 grep「这里曾经有一把 AK」照样找得到，只是拿不到值。
 *
 * 误伤要低：git sha、sha256、UUID、会话 id、普通长英文都不许被遮 —— 规则全部靠**固定的前缀 / 键名**认，
 * 不按「看起来像随机串」猜（tests/redact.test.ts 守着）。遮过的再遮一遍不变（幂等），存量清理可以反复跑。
 */

export const REDACTED = '[已遮]';

export interface RedactHit {
  /** 规则 id（`REDACT_RULE_IDS`） */
  rule: string;
  /** 遮前：从改动处起的前 6 个字符（预览用） */
  before: string;
  /** 遮后：同一位置起的前 6 个字符 */
  after: string;
}

export interface RedactOptions {
  /** 关掉哪些规则（config.json 的 `redaction.disabledRules`；缺省全开） */
  disabled?: readonly string[];
}

interface Rule {
  id: string;
  re: RegExp;
  /** 返回替换后的文字；返回和原文一样 = 这一处不算（已经遮过 / 不像凭证） */
  replace: (m: string, ...groups: string[]) => string;
}

/* ------------------------------------------------------------------ 键值类 */

/** 键名（不分大小写，前面可以带前缀：DB_PASSWORD、userPassword、--password） */
const KV_KEYS: Record<string, string> = {
  'aws-secret': '(?:aws_)?secret_access_key|secretaccesskey',
  'aws-session-token': '(?:aws_)?session_token|sessiontoken|x-amz-security-token',
  password: 'password|passwd|client_secret|clientsecret',
};

/** 不带引号的值里明显不是凭证的：类型名、空值、占位 */
const VALUE_STOP = new Set(['string', 'str', 'number', 'int', 'boolean', 'bool', 'any', 'null', 'none', 'undefined', 'true', 'false', 'nil', 'required', 'optional']);

/**
 * 不带引号的值里**整段**是占位 / 变量引用的（不是密码本身）：`${DB_PASSWORD}`、`$DB_PASSWORD`、`%DB_PASSWORD%`、
 * `{{ password }}`、`***`（`$VAR` / `%VAR%` 只认全大写的环境变量名）。只按首字符判断会把 `*strong123`、`$ecret` 这种真密码放过去（审查实测）。
 */
const PLACEHOLDER: readonly RegExp[] = [
  /^\$\{[A-Za-z_][\w.:-]*\}$/,
  /^\$[A-Z_][A-Z0-9_]*$/,
  /^%[A-Z_][A-Z0-9_]*%$/,
  /^\{\{\s*[\w.]+\s*\}\}$/,
  /^\*+$/,
];

/**
 * `sep` = 键和值之间的那段（只对不带引号的值有用）：两边带空格的 ` = ` 才是代码赋值的样子，只有那时 `getPassword()`、
 * `os.environ["X"]`、`self.password` 这种调用 / 点分引用才当成引用不遮；`password=foo.bar`、`password=abc(def`
 * （环境变量 / URL / 命令行）里它们就是密码本身，要遮。
 */
function plausibleValue(v: string, quoted: boolean, sep = ''): boolean {
  if (!v || v === REDACTED || v.startsWith(REDACTED)) return false;
  if (quoted) return true;
  if (PLACEHOLDER.some((re) => re.test(v))) return false;   // 整段就是占位 / 变量引用才放行；*strong123、$ecret 这种照遮
  if (VALUE_STOP.has(v.toLowerCase())) return false;
  if (/\s=\s/.test(sep)) {
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[([]/.test(v)) return false;   // password = getPassword()、os.environ["X"]
    if (/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$.]*$/.test(v)) return false;          // password = self.password
  }
  return true;
}

/** 不带引号的值：末尾没有配对的右括号 / 末尾的反斜杠不算值（属于外面的结构），其余整段都是值 */
function splitUnquotedTail(raw: string): { value: string; tail: string } {
  /* 末尾紧跟的 HTML 收尾标签（<code>password=x</code>）也不算值 */
  const close = /<\/[A-Za-z][\w-]*>$/.exec(raw);
  if (close && close.index > 0) {
    const r = splitUnquotedTail(raw.slice(0, close.index));
    return { value: r.value, tail: r.tail + close[0] };
  }
  let end = raw.length;
  let opens = 0;
  for (const c of raw) if (c === '(' || c === '[' || c === '{') opens++;
  while (end > 0) {
    const c = raw[end - 1];
    if (c === '\\') { end--; continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (opens > 0) { opens--; break; }
      end--;
      continue;
    }
    break;
  }
  return { value: raw.slice(0, end), tail: raw.slice(end) };
}

function kvRules(id: string, keys: string): Rule[] {
  const key = `[A-Za-z0-9_-]*?(?:${keys})`;
  return [
    /* JSON："key": "value"（值里可以有转义） */
    {
      id,
      re: new RegExp(`(?<![\\\\A-Za-z0-9_-])"(${key})"(\\s*:\\s*)"((?:\\\\.|[^"\\\\\\n]){1,4000})"`, 'gi'),
      replace: (m, k, sep, v) => (plausibleValue(v, true) ? `"${k}"${sep}"${REDACTED}"` : m),
    },
    /* 转义过一层的 JSON（日志里塞着的工具输出）：\"key\":\"value\" */
    {
      id,
      re: new RegExp(`\\\\"(${key})\\\\"(\\s*:\\s*)\\\\"(.{1,4000}?)\\\\"`, 'gi'),
      replace: (m, k, sep, v) => (plausibleValue(v, true) ? `\\"${k}\\"${sep}\\"${REDACTED}\\"` : m),
    },
    /* key=\"value\"（转义过一层的文本里：日志里塞着的命令 / JSON 字符串） */
    {
      id,
      re: new RegExp(`(?<![A-Za-z0-9_-])(${key})(?![A-Za-z0-9_])([ \\t]*[:=][ \\t]*)(\\\\["'])(.{1,2000}?)\\3`, 'gi'),
      replace: (m, k, sep, q, v) => (plausibleValue(v, true) ? `${k}${sep}${q}${REDACTED}${q}` : m),
    },
    /* key = "value" / key: 'value'（值里可以有另一种引号、转义的同种引号：password="foo'bar"、password="foo\"bar"；到没转义的同种引号为止） */
    {
      id,
      re: new RegExp(`(?<![A-Za-z0-9_-])(${key})(?![A-Za-z0-9_])([ \\t]*[:=][ \\t]*)(["'])((?:\\\\.|(?!\\3)[^\\\\\\n]){1,2000})\\3`, 'gi'),
      replace: (m, k, sep, q, v) => (plausibleValue(v, true) ? `${k}${sep}${q}${REDACTED}${q}` : m),
    },
    /*
      key=value / key: value（不带引号：非 ASCII 也算值，如 password=密码123；到空白 / & , ; / 全角标点为止）。
      括号、反斜杠都可能是密码的一部分（abc(def、abc)def、ab\cd），一起遮；只有**末尾**多出来的右括号
      （f(password=x) 的那个）和末尾的反斜杠（转义文本里 \" 的那个）留在外面，免得把外层结构弄坏。
    */
    {
      id,
      re: new RegExp(`(?<![A-Za-z0-9_-])(${key})(?![A-Za-z0-9_])([ \\t]*[:=][ \\t]*)([^\\s"'&,;\`，。；、）】」』]{1,2000})`, 'gi'),
      replace: (m, k, sep, raw) => {
        const { value, tail } = splitUnquotedTail(raw);
        return plausibleValue(value, false, sep) ? `${k}${sep}${REDACTED}${tail}` : m;
      },
    },
  ];
}

/* ------------------------------------------------------------------ 规则表（按顺序跑） */

const RULES: Rule[] = [
  /* 私钥块：BEGIN / END 行留着，中间整段遮掉。正文可以是真换行，也可以是 JSON 里的 \n */
  {
    id: 'private-key',
    re: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----([\s\S]{1,20000}?)-----END \1PRIVATE KEY-----/g,
    replace: (m, kind, body) => (body === REDACTED ? m : `-----BEGIN ${kind}PRIVATE KEY-----${REDACTED}-----END ${kind}PRIVATE KEY-----`),
  },
  /* 被截断、没有 END 的私钥：头后面跟着的 base64 行 */
  {
    id: 'private-key',
    re: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----((?:[ \t]*(?:\r?\n|\\r?\\n)[A-Za-z0-9+/=]+)+)/g,
    replace: (m, kind, body) => (body.replace(/\\[rn]|\s/g, '').length >= 40 ? `-----BEGIN ${kind}PRIVATE KEY-----${REDACTED}` : m),
  },
  /* 预签名 URL 的签名 / 凭证参数 */
  {
    id: 'presigned-url',
    re: /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)([^&\s"'#<>)\]\\]+)/gi,
    replace: (m, k, v) => (v.startsWith(REDACTED) ? m : `${k}${REDACTED}`),
  },
  ...kvRules('aws-secret', KV_KEYS['aws-secret']),
  ...kvRules('aws-session-token', KV_KEYS['aws-session-token']),
  ...kvRules('password', KV_KEYS.password),
  {
    id: 'bearer',
    re: /\b([Bb]earer)(\s+)([A-Za-z0-9._~+/=-]{30,})/g,
    replace: (_m, b, sp) => `${b}${sp}${REDACTED}`,
  },
  /* JWT：header 一定以 eyJ 开头（`{"` 的 base64）；三段、够长才算，短的点分串（版本号、域名）不碰 */
  {
    id: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g,
    replace: (m) => (m.length >= 60 ? `eyJ${REDACTED}` : m),
  },
  {
    id: 'aws-access-key-id',
    re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    replace: (_m, k) => `${k.slice(0, 4)}…${k.slice(-4)}${REDACTED}`,
  },
  {
    id: 'anthropic-key',
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
    replace: () => `sk-ant-${REDACTED}`,
  },
  {
    id: 'github-token',
    re: /\b(gh[pousr]_)[A-Za-z0-9]{30,}\b/g,
    replace: (_m, p) => `${p}${REDACTED}`,
  },
  {
    id: 'github-token',
    re: /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
    replace: () => `github_pat_${REDACTED}`,
  },
];

export const REDACT_RULE_IDS: readonly string[] = [...new Set(RULES.map((r) => r.id))];

/** 快速预检：一行里连这些字样都没有，就不用逐条规则跑（绝大多数行） */
const MAYBE = /AKIA|ASIA|PRIVATE KEY|bearer|sk-ant-|gh[pousr]_|github_pat_|eyJ|x-amz-|passw|secret|session_?token|security-token/i;

/** 按键名认的（结构化记录里 `{password: "..."}` 这种，值本身不带任何前缀） */
const SENSITIVE_KEY = new RegExp(`^[A-Za-z0-9_-]*?(?:${Object.values(KV_KEYS).join('|')})$`, 'i');

let defaults: RedactOptions = {};
/** index.ts 启动时按 config.json 的 `redaction` 设一次（`{ disabledRules: [...] }`） */
export function setRedactionConfig(opts: RedactOptions): void {
  defaults = { disabled: Array.isArray(opts?.disabled) ? opts.disabled.filter((s) => typeof s === 'string') : [] };
}

function preview(m: string, repl: string): { before: string; after: string } {
  let i = 0;
  while (i < m.length && i < repl.length && m[i] === repl[i]) i++;
  return { before: m.slice(i, i + 6), after: repl.slice(i, i + 6) };
}

export function mayContainSecret(text: string): boolean {
  return typeof text === 'string' && MAYBE.test(text);
}

/** 文本脱敏。返回遮后的文字和每一处的预览（没有命中 = 原样返回同一个字符串）。 */
/** 一个 JSON 字符串字面量（里面可以有转义，不跨行） */
const JSON_STRING_LIT = /"(?:\\.|[^"\\\n]){0,200000}"/g;

export function redactText(text: string, opts?: RedactOptions): { text: string; hits: RedactHit[] } {
  const hits: RedactHit[] = [];
  if (typeof text !== 'string' || !text || !MAYBE.test(text)) return { text, hits };
  const off = new Set((opts ?? defaults).disabled ?? []);
  /*
    **先拆开文字里转义过的 JSON 字符串**（logger 把对象 JSON.stringify 之后才落盘、工具输出里塞着 JSON）：
    带反斜杠的 "…" 字面量按 JSON 解开、对解开后的原文递归脱敏、再按 JSON 编回去。这样外层的结束引号和
    密码内部转义过的引号分得清（password="foo\"bar" 编码后是 password=\"foo\\\"bar\"，直接在转义文本上找
    「下一个 \"」会把 bar 漏在外面）。解不开的（不是合法 JSON 字符串）跳过，交给下面逐条规则。
  */
  let out = text.includes('\\') ? text.replace(JSON_STRING_LIT, (lit: string) => {
    if (!lit.includes('\\') || !MAYBE.test(lit)) return lit;
    let inner: unknown;
    try { inner = JSON.parse(lit); } catch { return lit; }
    if (typeof inner !== 'string') return lit;
    const r = redactText(inner, opts);
    if (!r.hits.length) return lit;
    hits.push(...r.hits);
    return JSON.stringify(r.text);
  }) : text;
  for (const rule of RULES) {
    if (off.has(rule.id)) continue;
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, (m: string, ...rest: any[]) => {
      const groups = rest.slice(0, -2).map((g) => (g === undefined ? '' : String(g)));
      const repl = rule.replace(m, ...groups);
      if (repl !== m) hits.push({ rule: rule.id, ...preview(m, repl) });
      return repl;
    });
  }
  return { text: hits.length ? out : text, hits };
}

/** 只要结果（落日志那种高频路径用） */
export function redactString(text: string, opts?: RedactOptions): string {
  return redactText(text, opts).text;
}

/**
 * 结构化记录（transcript 一条消息、events.jsonl 一个事件）：递归遮所有字符串值，键名是凭证类的（`password`、
 * `secretAccessKey`、`SessionToken` …）整个值换成 `[已遮]`。**不改传进来的对象**（这一轮发给引擎 / 渲染层的是它），
 * 没有命中时返回同一个引用。`id` 不碰（同步按它做行的 key）。
 */
export function redactDeep<T>(value: T, opts?: RedactOptions): { value: T; hits: RedactHit[] } {
  const hits: RedactHit[] = [];
  const off = new Set((opts ?? defaults).disabled ?? []);
  const walk = (v: any, key: string | null, depth: number): any => {
    if (depth > 64) return v;
    if (typeof v === 'string') {
      if (key === 'id') return v;
      if (key && SENSITIVE_KEY.test(key) && plausibleValue(v, true) && !off.has(ruleOfKey(key))) {
        hits.push({ rule: ruleOfKey(key), ...preview(v, REDACTED) });
        return REDACTED;
      }
      const r = redactText(v, opts);
      if (r.hits.length) hits.push(...r.hits);
      return r.text;
    }
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => { const y = walk(x, null, depth + 1); if (y !== x) changed = true; return y; });
      return changed ? out : v;
    }
    if (v && typeof v === 'object') {
      let out: any = null;
      for (const k of Object.keys(v)) {
        const x = v[k];
        const y = walk(x, k, depth + 1);
        if (y !== x) { out ??= { ...v }; out[k] = y; }
      }
      return out ?? v;
    }
    return v;
  };
  return { value: walk(value, null, 0), hits };
}

function ruleOfKey(key: string): string {
  for (const [id, keys] of Object.entries(KV_KEYS)) if (new RegExp(`(?:${keys})$`, 'i').test(key)) return id;
  return 'password';
}

/** transcript / events 追加一行：没有凭证时和 `JSON.stringify(obj)` 逐字节一样 */
export function redactRecordLine(obj: unknown, opts?: RedactOptions): string {
  const s = JSON.stringify(obj);
  if (!mayContainSecret(s)) return s;
  const r = redactDeep(obj, opts);
  return r.value === obj ? s : JSON.stringify(r.value);
}

/** 盘上已有的一行 JSON（存量清理）：没有命中的行逐字节不动；解析不了的按文本遮 */
export function redactJsonLine(line: string, opts?: RedactOptions): { text: string; hits: RedactHit[] } {
  if (!mayContainSecret(line)) return { text: line, hits: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return redactText(line, opts); }
  const r = redactDeep(parsed, opts);
  return r.hits.length ? { text: JSON.stringify(r.value), hits: r.hits } : { text: line, hits: [] };
}

/** 按文件类型遮整份文件：`.jsonl`（含轮转出来的 `.jsonl.1`）逐行、`.json` 整份解析、其余按文本 */
export function redactFileText(name: string, text: string, opts?: RedactOptions): { text: string; hits: RedactHit[] } {
  if (!mayContainSecret(text)) return { text, hits: [] };
  const base = name.toLowerCase();
  if (/\.jsonl(\.\d+)?$/.test(base)) {
    const hits: RedactHit[] = [];
    const lines = text.split('\n').map((raw) => {
      const cr = raw.endsWith('\r');
      const line = cr ? raw.slice(0, -1) : raw;
      if (!line.trim()) return raw;
      const r = redactJsonLine(line, opts);
      if (!r.hits.length) return raw;
      hits.push(...r.hits);
      return cr ? `${r.text}\r` : r.text;
    });
    return hits.length ? { text: lines.join('\n'), hits } : { text, hits };
  }
  if (base.endsWith('.json')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return redactText(text, opts); }
    const r = redactDeep(parsed, opts);
    if (!r.hits.length) return { text, hits: [] };
    const pretty = /^\s*[[{]\s*\n/.test(text);
    return { text: JSON.stringify(r.value, null, pretty ? 2 : undefined) + (text.endsWith('\n') ? '\n' : ''), hits: r.hits };
  }
  return redactText(text, opts);
}

/** 看一段文字里有没有像凭证的（不改它）—— 记忆对话框提示「这条像凭证」用 */
export function findSecrets(text: string): RedactHit[] {
  return redactText(text, { disabled: [] }).hits;
}
