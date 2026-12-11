/**
 * 一组兄弟节点的 React key 去重 —— PURE。
 *
 * 两个兄弟 key 一样时，React 换列表会漏删其中一个节点，它留在 DOM 里、之后切到哪条会话都挂着
 * （「切会话后别的会话的消息残留在聊天区」，2026-12-11：transcript 里同一个用户消息 id 出现了两次）。
 * 读盘已经把同 id 的用户消息并成一条（main/transcriptParse.ts），这里是显示层的最后一道：
 * 第一个照旧，后面重复的依次加 `#2`、`#3`……（跳过已经被占用的），同一份列表每次算出来一样。
 */
export function uniqueKeys(keys: readonly string[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const k of keys) {
    let key = k;
    for (let n = 2; used.has(key); n++) key = `${k}#${n}`;
    used.add(key);
    out.push(key);
  }
  return out;
}
