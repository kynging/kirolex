/**
 * 右侧预览标签的**阅读位置** —— 切会话、关开预览栏、刷新窗口 / 重启之后标签开回来，还停在上次看到的那一段。
 *
 * 存的是**内容锚点**（第几页 + 页内比例 / 第几块 + 块内比例，`zoomAnchor.ts` 的 `ReadAnchor`），按（会话, 文件）记；
 * 恢复时等预览发出就绪事件（`PREVIEW_READY`）再按锚点定位（`restoreToAnchor`）。以前存的像素（`scrollTop`）只在旧存档里还有，
 * 读到了当作兼容回退（`restoreScroll`）。
 * PDF / PPT / Word 不在外层面板里滚，而是在 `PdfView` 自己的 `.rv-pdf-pages`（原始版本是 `.pv-rev-original`）里滚 —— 见 `scrollHostOf`。
 */

/** 存档里读出来的位置 —— 旧存档没有这一项、或者是乱的，都当作在顶部。 */
export function savedScrollOf(entry: unknown): number {
  const v = Number((entry as { scroll?: unknown } | null | undefined)?.scroll);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * 往 `target` 滚的这一步：能滚到就滚到（`reached`），内容还不够高就先滚到底（等它长上来）。
 * 文件变短了、位置超出末尾，最后停在底部就是这一步给的。
 */
export function scrollStep(target: number, scrollHeight: number, clientHeight: number): { top: number; reached: boolean } {
  const want = Math.max(0, Number.isFinite(target) ? target : 0);
  const max = Math.max(0, (Number(scrollHeight) || 0) - (Number(clientHeight) || 0));
  if (max >= want) return { top: want, reached: true };
  return { top: max, reached: false };
}

/**
 * 真正在滚的那个元素：PDF / PPT / Word 是里面那一列页（`.rv-pdf-pages`）；Word / PPT / PDF 的「原始版本」是它自己那一栏
 * （`.pv-rev-original`，显示的时候页那一列藏着，它真能滚才算）；其余是面板本身。
 */
export function scrollHostOf(body: HTMLElement): HTMLElement {
  /* 原始版本那一栏只在它自己真能滚的时候算（文本 / Markdown 的原始版本跟着面板滚，它自己不滚） */
  const original = body.querySelector('.pv-rev-original') as HTMLElement | null;
  if (original && original.scrollHeight > original.clientHeight + 1) return original;
  return (body.querySelector('.rv-pdf-pages') as HTMLElement | null) || body;
}

/**
 * **按内容锚点滚回去**：先试一次（内容已经在了就直接到位），之后每收到一次预览就绪事件（`PREVIEW_READY`，冒泡上来的）
 * 就按锚点此刻的实际位置再定一次 —— 前面的页一页页量出真实高度、修订视图排好分页和缩放，都会挪动目标，跟着补。
 * 用户自己动了（滚轮、按键、点、触摸）立刻停；`timeoutMs` 是兜底（就绪事件一直不来也不会永远占着）。
 * `apply` 返回 true = 这一次定到了（目标有真实高度）。返回取消函数；`onStop()` 停下时调。
 */
export function restoreToAnchor(
  body: HTMLElement,
  apply: (host: HTMLElement) => boolean,
  onStop?: () => void,
  timeoutMs = 15000,
  readyEvent = 'kx-preview-ready',
): () => void {
  let stopped = false;
  const userEvents = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const ev of userEvents) body.removeEventListener(ev, onUser, true);
    body.removeEventListener(readyEvent, onReady);
    onStop?.();
  };
  function onUser() { stop(); }
  function onReady() { if (!stopped) { try { apply(scrollHostOf(body)); } catch {} } }
  for (const ev of userEvents) body.addEventListener(ev, onUser, true);
  body.addEventListener(readyEvent, onReady);
  const timer = setTimeout(stop, timeoutMs);
  requestAnimationFrame(onReady);
  return stop;
}

/**
 * 把 `body` 里的内容滚回 `target` —— **内容是慢慢出来的**（Markdown 渲染、代码高亮、PDF 逐页画），
 * 第一帧设一次 `scrollTop` 时高度往往还不够。所以每隔一会儿再试，滚到位或超时就停；
 * 用户自己动了（滚轮、按键、点滚动条、触摸）立刻停，不再把人拉回去。
 *
 * 返回取消函数。`onStop()` 在停下时调 —— 不管是滚到了、超时、被用户打断还是被取消。
 */
export function restoreScroll(
  body: HTMLElement,
  target: number,
  onStop?: () => void,
  timeoutMs = 10000,
): () => void {
  let stopped = false;
  const started = Date.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  const userEvents = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearInterval(timer);
    for (const ev of userEvents) body.removeEventListener(ev, onUser, true);
    onStop?.();
  };
  function onUser() { stop(); }
  const tick = () => {
    if (stopped) return;
    const host = scrollHostOf(body);
    const step = scrollStep(target, host.scrollHeight, host.clientHeight);
    try { if (Math.abs(host.scrollTop - step.top) > 1) host.scrollTop = step.top; } catch {}
    if (step.reached || Date.now() - started >= timeoutMs) {
      stop();
    }
  };
  for (const ev of userEvents) body.addEventListener(ev, onUser, true);
  requestAnimationFrame(tick);
  /* 回顶部不用等内容 —— 一次就够 */
  if (target > 0) timer = setInterval(tick, 120);
  return stop;
}

/**
 * **什么时候记阅读位置、什么时候按它换算回去**（App 用，纯逻辑 + 一个定时器，时钟可注入便于测试）：
 *   - 用户在**滚**（滚轮、翻页键）或预览自己**跳**（逐处跳转、缩放补偿）：之后 1.5 秒内的滚动记成新位置；
 *   - 按住拖（在正文里按下 / 拖滚动条、触摸）是一个**手势**：从按下到松手（`gestureStart` → `gestureEnd`）期间多久都算在滚，
 *     松手之后照样再算 1.5 秒（惯性）；App 在松手那一刻把最终停住的位置记下来；
 *   - 用户点了界面上的东西（切「修订 | 最终效果」、切视图、拖栏宽、带 Alt / Ctrl / ⌘ 的快捷键）：之后的滚动**不记**
 *     （那是排版变了浏览器自己挪的、内容变短被夹住的），等就绪事件按锚点换算回去；
 *   - 就绪事件（布局变了）：用户此刻正在滚 / 刚跳（跳是平滑滚动，要多等一会）就**暂缓**，停下来之后补做；否则马上按锚点定。
 *     被暂缓的不会丢 —— 滚的时候锚点一直在跟着记，停下来补做的那一下就是停住的地方（布局变了也还是那一处）。
 */
export const READ_CAPTURE_MS = 1500;
export const READ_ACTIVE_MS = 200;
export const READ_JUMP_MS = 800;
export class ReadPositionKeeper {
  private lastScroll = -Infinity;
  private lastLayout = -Infinity;
  private jump = false;
  /** 正按住拖着（滚动条 / 正文 / 触摸），还没松手 */
  private holding = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private apply: () => void;
  private now: () => number;
  constructor(apply: () => void, now: () => number = Date.now) { this.apply = apply; this.now = now; }
  /** 用户在滚 / 预览自己跳（`jump`：平滑滚动，暂缓得久一点） */
  scrollInput(jump = false): void { this.lastScroll = this.now(); this.jump = jump; }
  /** 按下开始拖（滚动条 / 正文 / 触摸） */
  gestureStart(): void { this.holding = true; this.scrollInput(); }
  /** 松手（pointerup / 取消 / 窗口失焦）：之前在拖 → true（调用方这时把最终位置记下来） */
  gestureEnd(): boolean {
    if (!this.holding) return false;
    this.holding = false;
    this.scrollInput();
    return true;
  }
  get dragging(): boolean { return this.holding; }
  /** 用户点了界面上的东西（之后排版会变） */
  layoutAction(): void { this.lastLayout = this.now(); this.holding = false; }
  /** 这一下滚动要不要记成新的阅读位置 */
  shouldCapture(): boolean {
    if (this.lastScroll < this.lastLayout) return false;
    return this.holding || this.now() - this.lastScroll < READ_CAPTURE_MS;
  }
  /** 布局变了（就绪事件）：马上按锚点定，或者等用户停下来（拖着的松手、滚着的停住）再补做 */
  ready(): void {
    const wait = this.holding ? READ_ACTIVE_MS : (this.jump ? READ_JUMP_MS : READ_ACTIVE_MS) - (this.now() - this.lastScroll);
    if (wait <= 0) { this.cancel(); this.apply(); return; }
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.ready(); }, wait + 20);
  }
  /** 暂缓的那一次还没做 */
  get pending(): boolean { return this.timer !== null; }
  cancel(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

/**
 * **用户正在预览里打字**（框里的 textarea / input / 可编辑区域有焦点）—— 第 21 轮：「修改过程中会打断正在写的 comment」。
 * 这时文档重载发的就绪事件**不按阅读位置去滚**（不立刻滚、也不等用户停下来再补滚）：一滚，正在写的框就被挪走了。
 */
export function typingIn(root: { contains(node: Node | null): boolean } | null | undefined, active: Element | null | undefined): boolean {
  if (!root || !active || !root.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'TEXTAREA' || (tag === 'INPUT' && !/^(button|checkbox|radio|range|submit|reset|file|color)$/i.test((active as HTMLInputElement).type || ''))
    || (active as HTMLElement).isContentEditable === true;
}
