/**
 * **超大载荷不整段同步处理** ——「读 PDF 返回 20MB base64，主进程卡死 100 多秒，整段原文还被写进日志」（2026-12-21，Mac）。
 *
 * 那一次：代理一次读了 5 个 PDF，一个工具结果 2000 万字符（base64），后端回 422 时又把整段原样塞进错误消息。
 * 于是同一份 20MB 在主进程里被：逐块拼接 + 整段 split（acp-client 的 stdout 缓冲，块越小越慢 —— 平方级）、
 * 十几条正则分类、遮凭证（redact）、写进日志一行（日志涨到 21MB）、整段发给界面、再被界面带回来整份重写 transcript（42MB）。
 *
 * 这里是几个统一的「到这为止」：
 *   - `capText`：头 + 尾 + 一句「省略了多少、原长多少」—— 日志行、错误原文、诊断包都用它；
 *   - `promptErrorTexts`：一轮出错时的 err.message / err.data 先截到几 KB，后面所有分类、日志、重发判断都只看这份；
 *   - `shrinkToolUpdate`：发给界面 / 主进程记账之前，工具调用里超长的字符串截掉，完整文本落盘、只留路径。
 * 纯模块，不 import electron。
 *
 * **截断边界上的凭证**：先截再遮的话，`"password":"…"` 的键名可能落在被扔掉的中间、值却留在保留的尾部 ——
 * 遮凭证的规则认不出一个没有键名的值，整段密码就进了日志。所以截的时候，开头 / 结尾各多带 `REDACT_MARGIN` 字符的上下文
 * 先遮一遍、再切到要留的长度（`cutRedacted`）：处理量仍然有上限（几 KB + 余量），比余量还长的凭证才可能只剩一截。
 */

import { redactString } from './redact.ts';

/** 日志一行最多多少字符（含时间戳、scope）。 */
export const LOG_LINE_MAX = 8 * 1024;
/** 一轮出错时 err.message / err.data 各留多少字符（分类、日志、重发判断、界面报错都用这份）。 */
export const ERROR_TEXT_MAX = 8 * 1024;
/** 工具调用里单个字符串（输出文本、rawOutput 里的字段）发给界面前最多多少字符。 */
export const TOOL_UPDATE_STRING_MAX = 256 * 1024;

/** 截的时候开头 / 结尾各多带多少字符的上下文去遮凭证（见文件头）。 */
export const REDACT_MARGIN = 4096;

/**
 * 留开头 `head` + 结尾 `tail` 字符，**各自带上 `REDACT_MARGIN` 的上下文先遮凭证**，再切到要留的长度。
 * 遮过之后长度会变，所以开头从遮过的那段的开头切、结尾从遮过的那段的结尾切。
 */
export function cutRedacted(text: string, head: number, tail: number, redact: (s: string) => string = redactString): { head: string; tail: string } {
  const h = head > 0 ? redact(text.slice(0, head + REDACT_MARGIN)).slice(0, head) : '';
  const tw = tail > 0 ? redact(text.slice(Math.max(0, text.length - tail - REDACT_MARGIN))) : '';
  return { head: h, tail: tw.slice(Math.max(0, tw.length - tail)) };
}

/**
 * 超过 `max` 就留开头 2/3 + 结尾 1/3，中间换成一句「…[省略 N 字符，原长 L 字符]…」。不超过原样返回。
 * 截的时候头尾按 `cutRedacted` 遮过凭证（见文件头：截断边界上的凭证）。结果长度 ≤ max + 那句提示的长度（几十个字符）。
 */
export function capText(text: string, max: number): string {
  if (typeof text !== 'string' || text.length <= max) return text;
  const headLen = Math.floor((max * 2) / 3);
  const tailLen = max - headLen;
  const dropped = text.length - headLen - tailLen;
  const { head, tail } = cutRedacted(text, headLen, tailLen);
  return `${head}…[省略 ${dropped} 字符，原长 ${text.length} 字符]…${tail}`;
}

/**
 * 一轮出错时那两段文字：`message`（err.message）和 `detail`（` — ` + err.data，没有就是空串），都已截到 `ERROR_TEXT_MAX`。
 * err.data 是对象时先 JSON.stringify（一次，线性）再截 —— 之后十几处判断、日志、诊断包、界面都只碰截过的这份。
 */
export function promptErrorTexts(err: any, max = ERROR_TEXT_MAX): { message: string; detail: string } {
  const message = capText(String(err?.message || err || ''), max);
  let detail = '';
  try {
    if (err?.data) detail = ` — ${capText(typeof err.data === 'string' ? err.data : JSON.stringify(err.data), max)}`;
  } catch { /* 循环引用之类：不带 detail */ }
  return { message, detail };
}

/**
 * 错误对象的 `message` 原地截到 `max`（往后 `err.message` 被读、被拼、被重新抛给界面的每一处都只碰截过的）。
 * 改不了（冻结的对象、getter）就算了。返回同一个 err。
 */
export function capErrorMessage<T>(err: T, max = ERROR_TEXT_MAX): T {
  const e: any = err;
  if (e && typeof e === 'object' && typeof e.message === 'string' && e.message.length > max) {
    try { e.message = capText(e.message, max); } catch { /* 只读 */ }
  }
  return err;
}

/**
 * 要写进 transcript 的一条消息：每个工具调用的 `content`（输出文本）超过 `max` 的截成头 + 尾 + 原长。
 * 渲染层带回来整份重写（编辑重跑 / 打断后覆盖）时走这里 —— 主进程自己落盘的那条路本来就截过（index.ts 的 clampToolOutput）。
 * 没有超长的原样返回同一个对象。
 */
export function capStoredToolCalls<T extends { toolCalls?: any[] }>(m: T, max = TOOL_UPDATE_STRING_MAX): T {
  if (!m || !Array.isArray(m.toolCalls)) return m;
  let out: any[] | null = null;
  m.toolCalls.forEach((c: any, i: number) => {
    if (typeof c?.content !== 'string' || c.content.length <= max) return;
    out ??= m.toolCalls!.slice();
    out[i] = { ...c, content: capText(c.content, max) };
  });
  return out ? { ...m, toolCalls: out } : m;
}

/** 保存一段完整文本、返回路径（存不了返回 undefined）。 */
export type SaveFull = (text: string) => string | undefined;

/**
 * 工具调用的那条 update 里，被截的字符串那一处换成的样子。头 + 尾留 `max - 1024`，给提示（含路径）留出位置：
 * 截完的整段不超过 `max`，所以再走一遍不会被截第二次。
 */
function shrunkText(text: string, max: number, file: string | undefined): string {
  const keep = Math.max(0, max - 1024);
  const headLen = Math.floor((keep * 3) / 4);
  const tailLen = keep - headLen;
  const where = file ? `完整内容已存到 ${file}` : '完整内容没有保存';
  /* 截过的这份会被界面带回来写进 transcript（那里再遮一遍）：边界上的凭证先带着上下文遮掉（`cutRedacted`） */
  const { head, tail } = cutRedacted(text, headLen, tailLen);
  return `${head}\n…[这一段太长（${text.length} 字符），界面只显示开头和结尾，省略 ${text.length - headLen - tailLen} 字符；${where}]…\n${tail}`;
}

/**
 * 工具调用（`tool_call` / `tool_call_update`）里超过 `max` 的字符串截掉。
 *   - `content[].content.text`（工具输出）：完整的交给 `save` 落盘，提示里写路径；
 *   - 其他字段（rawOutput、`_meta` 里带回来的工具结果，比如整段 base64）：只截，不存；
 *   - `diff` 块和 `rawInput` 不动：文件审阅要完整的新旧内容，「这个文件是 KiroLex 写的」要按 rawInput 算写完的样子（writeOrigin）。
 * 返回 `maxText` = 原始工具输出文本里最长的那段的长度（截之前的，失败时要能说出是被哪一步撑死的）。
 * 没有超长的：原样返回同一个对象（`cut: false`）。只看字符串长度，不 stringify、不跑正则。
 */
export function shrinkToolUpdate(data: any, opts: { max?: number; save?: SaveFull } = {}): { data: any; cut: boolean; maxText: number } {
  const u = data?.update;
  if (!u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return { data, cut: false, maxText: 0 };
  const max = opts.max ?? TOOL_UPDATE_STRING_MAX;
  let maxText = 0;
  let cut = false;
  /* 只截，不存：递归，有变化才复制那一层 */
  const walk = (v: any, depth: number): any => {
    if (typeof v === 'string') {
      if (v.length <= max) return v;
      cut = true;
      return shrunkText(v, max, undefined);
    }
    if (!v || typeof v !== 'object' || depth > 12) return v;
    if (Array.isArray(v)) {
      let out: any[] | null = null;
      for (let i = 0; i < v.length; i++) {
        const n = walk(v[i], depth + 1);
        if (n !== v[i]) { out ??= v.slice(); out[i] = n; }
      }
      return out ?? v;
    }
    if (v.type === 'diff') return v;
    let out: any = null;
    for (const k of Object.keys(v)) {
      const n = walk(v[k], depth + 1);
      if (n !== v[k]) { out ??= { ...v }; out[k] = n; }
    }
    return out ?? v;
  };
  let content = u.content;
  if (Array.isArray(u.content)) {
    let changed: any[] | null = null;
    u.content.forEach((b: any, i: number) => {
      const text = b?.content?.text;
      if (typeof text !== 'string') return;
      if (text.length > maxText) maxText = text.length;
      if (text.length <= max) return;
      cut = true;
      let file: string | undefined;
      try { file = opts.save?.(text); } catch { file = undefined; }
      const next: any[] = (changed ??= u.content.slice());
      next[i] = { ...b, content: { ...b.content, text: shrunkText(text, max, file) } };
    });
    if (changed) content = changed;
  }
  /* 其余字段（rawOutput / _meta / content 里别的嵌套）只截不存 —— 上面截过的文本已经不超过 max，不会再动；rawInput 原样 */
  const { rawInput, ...others } = content === u.content ? u : { ...u, content };
  const walked = walk(others, 0);
  const update = walked === others && content === u.content ? u : { ...walked, ...(rawInput !== undefined ? { rawInput } : null) };
  if (!cut) return { data, cut: false, maxText };
  return { data: { ...data, update }, cut: true, maxText };
}
