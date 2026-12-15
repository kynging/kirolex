import { visit } from 'unist-util-visit';
/* micromark 自己解实体用的就是这两个 —— 对齐源文本时解出来的和 text 节点里的一字不差 */
import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import { decodeNumericCharacterReference } from 'micromark-util-decode-numeric-character-reference';

/**
 * 「这段文字是不是一条文件路径」—— PURE，两条正则住在一起。
 *
 * 从 `ChatArea.tsx` 抽出来的，理由有两条：
 *   ① `.tsx` 跑不了 `node:test`（这个库的约定），所以待在组件里的正则**只能靠手抄一份到测试里**去测 ——
 *      而手抄的那份和代码分岔了不会有任何人发现。抽成 `.ts` 之后测试 import 的就是真货。
 *   ② 判据有两个消费者（行内代码、散文里的裸路径），现在又多了第三个（围栏里整行是路径的那几行）。
 *      三处各写一条正则，迟早出现"行内认得、围栏不认"这种说不清的差别。
 */

/**
 * **整段文字就是一条路径**（行内代码、围栏里的一整行用它）。
 *
 * 两类：
 *   ① **绝对路径，有没有扩展名都算**：盘符（`C:\…`、`C:/…`）、UNC（`\\server\share\…`）、`~/…`、
 *      已知根目录下的 POSIX 路径（`/Users`、`/home`、`/tmp`…），结尾带 `\` / `/` 也行 ——
 *      「C 盘路径显示不对、点不开」：模型常给的是目录（`…\files\`），还有 `config.json.bak-20261126-graviton2`
 *      这种"扩展名"不像扩展名的文件。看起来像命令行的（` -m`、` --help`、`&&`）不算。
 *   ② **其余的要求以扩展名结尾**：`/update/delete` 那种句子里的斜杠、`files/drafts` 这种相对目录不该被当成路径。
 * 中文路径是匹配的（`[^\n\r\t<>|?*]+` 不限字符集）—— 实测 `…/devops-agent-rds-诊断配置指南.md` 通过。
 */
export const FILE_TOKEN_RE = /^(?:(?!.*\s-{1,2}[A-Za-z])(?!.*&&)(?:[A-Za-z]:[\\\/][^\n\r\t<>|?*"]*|\\\\[^\\\/\n\r\t<>|?*"]+\\[^\n\r\t<>|?*"]*|~\/[^\n\r\t<>|?*]*|\/(?:Users|home|tmp|var|etc|opt|usr|private|Applications|mnt|srv|root)(?:\/[^\n\r\t<>|?*]*)?)|(?:[A-Za-z]:\\[^\n\r\t<>|?*]+|~?\/[^\n\r\t<>|?*]+|[^\/\n\r\t<>|?*]+(?:\/[^\/\n\r\t<>|?*]+)+)\.[A-Za-z0-9]{1,8})$/u;

/**
 * **散文里的裸路径**（`remarkLinkifyPaths` 用它，全局匹配）。
 *
 * 比上面那条严：要么是 Windows 路径、要么在已知根目录下（`/Users`、`/tmp`…）、要么以扩展名结尾，
 * 而且后面得跟着空白/括号/引号/中英文标点或行尾 —— 收紧过一次，为的是别把 "/update/delete" 这种
 * 句子里的斜杠链接化。
 *
 * Windows 路径（盘符 / UNC）、`~/…`、已知根目录下**没有扩展名**的 POSIX 路径（目录）一律到空白、引号、`)`、
 * 中文标点（，。；：、）」』】》）为止，结尾的 `.,;:!?` 不算路径 —— 中文句子里没有空格，原来
 * 「在 C:\a\files\。下一句」整句都被并进了链接。前面紧挨着字母 / 点 / 斜杠的不算（`example.com/home/x`）。
 *
 * **以扩展名结尾、后面紧跟括号 / 标点**的（`…方案解读.pptx（加了演讲稿备注）`、`x.md【备注】`、`C:\a\b.docx（备注）`）
 * 到扩展名为止：已知根目录那支的后置断言、盘符 / `~/` 前面那个"到扩展名为止"的分支都认
 * `( （ ） 【 】 「 」 『 』 《 》 、 ！ ？ ! ? ]`。原来断言不认 `（`，带扩展名那支失败后落到目录那支，
 * 一路吞到 `）` 之前。文件名**中间**的全角括号（`报告（终版）.pptx`）不受影响：断言只看扩展名后面那一个字。
 */
export const PATH_RE = /(?:(?<![\w\\])[A-Za-z]:[\\\/](?:[^\s"'`)<>|，。；：、」』】》]*?\.[A-Za-z0-9]{1,8}(?=[\s()"'`,，。；;：（）【】「」『』《》、！？!?\]]|$)|(?:[^\s"'`)<>|，。；：、」』】》）]*[^\s"'`)<>|，。；：、」』】》）.,;:!?])?)|(?<![\w\\])\\\\[^\s"'`)<>|，。；：、」』】》）\\]+\\(?:[^\s"'`)<>|，。；：、」』】》）]*[^\s"'`)<>|，。；：、」』】》）.,;:!?])?|\/(?:Users|home|tmp|var|etc|opt|usr|private|Applications|mnt|srv|root)\/[^\n\r\t<>|"'`]*?\.[A-Za-z0-9]{1,8}(?=[\s()"'`,，。；;：（）【】「」『』《》、！？!?\]]|$)|(?<![\w.~\/:-])(?:~\/(?:[^\s"'`)<>|，。；：、」』】》]*?\.[A-Za-z0-9]{1,8}(?=[\s()"'`,，。；;：（）【】「」『』《》、！？!?\]]|$)|(?:[^\s"'`)<>|，。；：、」』】》）]*[^\s"'`)<>|，。；：、」』】》）.,;:!?])?)|\/(?:Users|home|tmp|var|etc|opt|usr|private|Applications|mnt|srv|root)(?![\p{L}\p{N}_])(?:\/(?:[^\s"'`)<>|，。；：、」』】》）]*[^\s"'`)<>|，。；：、」』】》）.,;:!?])?)?)|(?:\/[\p{L}\p{N}._\-]+)+\.[A-Za-z0-9]{1,8})/gu;

/**
 * **markdown 链接的 href → 本机路径**（`MD_COMPONENTS.a` 交给 FileRef 之前用它）。
 *
 * mdast-util-to-hast 生成 href 时走 `normalizeUri`，会把非 ASCII（中文文件名）、空格、反斜杠等
 * 百分号编码 —— `…/files/阿里云….md` 变成 `…/files/%E9%98%BF….md`，存在检查就查不到了。
 * 所以非 URL 的 href 先 `decodeURI` 还原；编码畸形（`%E9%9`）解不开就用原值，不抛错。
 * 真实 URL（http/https/mailto/tel）原样返回，不解码。
 */
export function hrefToLocalPath(href: string): string {
  if (/^(https?:|mailto:|tel:)/i.test(href)) return href;
  try {
    return decodeURI(href);
  } catch {
    return href;
  }
}

/** CommonMark 能用反斜杠转义的字符：ASCII 标点 */
const ASCII_PUNCT_RE = /[!-\/:-@\[-`{-~]/;
/** 以盘符 / UNC 打头 —— 这种路径里的反斜杠是分隔符，不是 Markdown 转义 */
const WINDOWS_PATH_RE = /^(?:[A-Za-z]:[\\\/]|\\\\)/;
/** 源文本里的一个字符引用（CommonMark 的三种写法） */
const CHAR_REF_RE = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));/y;
/** `source` 的 `j` 处是字符引用就返回它解出来的文字和源文本长度；不是（或名字不认识）返回 null */
function charRefAt(source: string, j: number): { text: string; len: number } | null {
  CHAR_REF_RE.lastIndex = j;
  const m = CHAR_REF_RE.exec(source);
  if (!m) return null;
  const text = m[1] ? decodeNumericCharacterReference(m[1], 10)
    : m[2] ? decodeNumericCharacterReference(m[2], 16)
      : decodeNamedCharacterReference(m[3]);
  return text ? { text, len: m[0].length } : null;
}

/**
 * **把 Markdown 吃掉的转义反斜杠还回去**：一个 text 节点渲染后的文字（`value`）+ 它在源文本里那一段（`source`）
 * → `raw`（转义字符前面的 `\` 补回来的文字）和 `toValue`（`raw` 每个位置对应 `value` 的哪个位置，末尾多一个哨兵）。
 *
 * 为什么要这个：CommonMark 把「`\` + ASCII 标点」当转义，`C:\Users\kyn06\.kirolex` 写在散文里，text 节点拿到的是
 * `C:\Users\kyn06.kirolex` —— 显示错、点了也找不到。转义在 mdast 里是合进 text 节点的，只能回源文本对。
 *
 * 逐字对齐：同一个字符就前进；源文本是 `\` + 这个标点就是一个转义；换行之后源文本里的缩进和引用块的 `>`
 * 跳过去；源文本是字符引用（`&amp;`、`&#20013;`、`&copy;`）而它解出来正是接下来那几个字，就整个吃掉 ——
 * 同一段里既有实体又有 Windows 路径很常见（审查实测 `A &amp; B 在 C:\…\.kirolex…`）。
 * **别的任何情况（对不上）都返回 null**，调用方退回原来按渲染文字找的做法。
 */
export function restoreEscapes(value: string, source: string): { raw: string; toValue: number[] } | null {
  let raw = '';
  const toValue: number[] = [];
  let j = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    const ref = source[j] === '&' ? charRefAt(source, j) : null;
    if (i > 0 && value[i - 1] === '\n') {
      while (j < source.length && source[j] !== c && /[ \t>]/.test(source[j])) j++;
    }
    if (source[j] === '\\' && source[j + 1] === c && ASCII_PUNCT_RE.test(c)) {
      raw += '\\' + c;
      toValue.push(i, i);
      j += 2;
    } else if (ref && value.startsWith(ref.text, i)) {
      /* 实体解出来的字（不是 `&amp;` 原文）进 raw：路径里的 `&` 就是 `&` */
      raw += ref.text;
      for (let k = 0; k < ref.text.length; k++) toValue.push(i + k);
      i += ref.text.length - 1;
      j += ref.len;
    } else if (source[j] === c) {
      raw += c;
      toValue.push(i);
      j++;
    } else {
      return null;
    }
  }
  toValue.push(value.length);
  return { raw, toValue };
}

export type PathSegment = { text: string; path?: string };

/**
 * **一段散文切成「普通文字 / 路径」**（`remarkLinkifyPaths` 用）。`source` 是这段文字在 Markdown 源里的原样；
 * 给了而且对得上（`restoreEscapes`），Windows 路径就按源文本原样显示和链接（反斜杠一个不少），路径以外的
 * 文字照旧是渲染后的（`\*` 还是 `*`）。没给 / 对不上就和原来一样按渲染后的文字找。
 */
export function pathSegments(value: string, source?: string | null): PathSegment[] {
  const aligned = source && source !== value && source.includes('\\') ? restoreEscapes(value, source) : null;
  const text = aligned ? aligned.raw : value;
  const toValue = (k: number) => (aligned ? aligned.toValue[k] : k);
  const out: PathSegment[] = [];
  const re = new RegExp(PATH_RE.source, PATH_RE.flags);
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    if (start > last) out.push({ text: value.slice(toValue(last), toValue(start)) });
    const shown = WINDOWS_PATH_RE.test(m[0]) ? m[0] : value.slice(toValue(start), toValue(end));
    out.push({ text: shown, path: shown });
    last = end;
  }
  if (last < text.length) out.push({ text: value.slice(toValue(last)) });
  return out;
}

/**
 * **散文里的裸路径变成链接**（remark 插件，`ChatArea` 的 `MD_REMARK` 用）。从 `ChatArea.tsx` 挪过来是为了能测：
 * 它要拿 text 节点的 `position` 回 `file.value`（源文本）取原样 —— 见 `pathSegments`。链接里面的文字不再处理。
 */
export function remarkLinkifyPaths() {
  return (tree: any, file?: { value?: unknown }) => {
    const src = typeof file?.value === 'string' ? file.value : '';
    // Cast: this visitor RETURNS a new index to skip the nodes it just spliced in,
    // which is valid unist-util-visit behaviour but does not fit the strict
    // BuildVisitor<'text'> overload (it types `index` as number, never null).
    visit(tree, 'text', ((node: any, index: number | null, parent: any) => {
      if (!parent || index == null || parent.type === 'link') return;
      const value: string = node.value || '';
      const s = node.position?.start?.offset;
      const e = node.position?.end?.offset;
      const source = src && typeof s === 'number' && typeof e === 'number' ? src.slice(s, e) : null;
      const segs = pathSegments(value, source);
      if (!segs.some((x) => x.path)) return;
      const kids = segs.map((x) => (x.path
        ? { type: 'link', url: x.path, children: [{ type: 'text', value: x.text }] }
        : { type: 'text', value: x.text }));
      parent.children.splice(index, 1, ...kids);
      return index + kids.length;
    }) as any);
  };
}

/** 主进程 `app:path-info` 的回答 */
export type PathInfo = { exists: boolean; isDir?: boolean; remoteHost?: string };
/**
 * 一条路径在界面上怎么显示、点了做什么：
 *   `plain` 普通文字（还没查完；或不存在的相对路径 —— 原来的规则）；`preview` 在 KiroLex 里预览；
 *   `open-folder` 在资源管理器 / Finder 里打开；`missing` 可点，点了提示「这台电脑上没有 …」；
 *   `remote` 本机没有、是远端那台机器上的（文件、目录都一样）：可点，点了提示「这是 <机器> 上的路径」；
 *   像文件的（`remoteFileOpensPreview`）提示之后照旧经 ssh 从那台机器读来预览（主进程 readRemoteFile）。
 */
export type PathRefMode = 'plain' | 'preview' | 'open-folder' | 'missing' | 'remote';

/** 绝对路径（盘符 / UNC / `~/` / 已知根目录）—— 不存在时也值得告诉用户一声；相对路径、`/b.md` 这种碎片不算 */
const STRONG_PATH_RE = /^(?:[A-Za-z]:[\\\/]|\\\\|~\/|\/(?:Users|home|tmp|var|etc|opt|usr|private|Applications|mnt|srv|root)(?:\/|$))/;

export function pathRefMode(path: string, info: PathInfo | null): PathRefMode {
  if (!info) return 'plain';
  if (info.exists) return info.isDir ? 'open-folder' : 'preview';
  /* 远端那台机器上的：一律先说清楚在哪台（「这是 <机器> 上的路径」），不当本机路径打开 */
  if (info.remoteHost) return 'remote';
  return STRONG_PATH_RE.test(path) ? 'missing' : 'plain';
}

/** 远端路径点了、提示过「这是 <机器> 上的路径」之后，要不要再经 ssh 读来预览：像文件的（有扩展名、不以分隔符结尾）要，目录不要 */
export function remoteFileOpensPreview(path: string): boolean {
  return !/[\\\/]$/.test(path) && /\.[A-Za-z0-9]{1,8}$/.test(path);
}
