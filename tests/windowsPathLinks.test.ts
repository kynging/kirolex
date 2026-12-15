/**
 * 回复里的 C 盘路径「显示不正常、打不开」—— 用户 2026-12-10，Windows kyn-workstation，会话 agent-board。
 *
 * 四个真实写法：
 *   `C:\Users\kyn06\.kirolex\sessions\s_1792550354705_bq53af\files\`（反引号，目录，结尾带 \）
 *   `C:\Users\kyn06\.kirolex\sessions\s_1792550354705_bq53af\files`（反引号，目录）
 *   `C:\Users\kyn06\.agent-board-client\settings.json`、`D:\ab\config.json.bak-20261126-graviton2`
 *
 * 四个毛病：① 目录没有扩展名 → 不认；② `.bak-20261126-graviton2` 不像扩展名 → 不认；
 * ③ 散文里 `\.` 被 CommonMark 当转义吃掉（`kyn06\.kirolex` 显示成 `kyn06.kirolex`）；
 * ④ 散文里 Windows 路径一路吞到行尾（「。下一句」也并进链接）。
 *
 * 测试 import 的是真正的 `filePaths.ts`（不手抄正则）。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  FILE_TOKEN_RE, PATH_RE, remarkLinkifyPaths, pathSegments, pathRefMode, remoteFileOpensPreview, hrefToLocalPath,
} from '../src/renderer/filePaths.ts';

const REAL = [
  String.raw`C:\Users\kyn06\.kirolex\sessions\s_1792550354705_bq53af\files\ `.trimEnd(),
  String.raw`C:\Users\kyn06\.kirolex\sessions\s_1792550354705_bq53af\files`,
  String.raw`C:\Users\kyn06\.agent-board-client\settings.json`,
  String.raw`D:\ab\config.json.bak-20261126-graviton2`,
];

/** 散文里找到的路径（和 remarkLinkifyPaths / withPathLinks 用的同一条正则） */
const prosePaths = (s: string) => [...s.matchAll(PATH_RE)].map((m) => m[0]);

/** 真实渲染一遍：返回 [链接 href 还原后的路径, 链接文字] 和整段纯文本 */
function render(md: string) {
  const links: { href: string; text: string }[] = [];
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, remarkLinkifyPaths],
    /* 和 ChatArea 的 mdUrlTransform 一样不过滤 —— 默认的会把 `C:` 当成不安全协议清空 */
    urlTransform: (u: string) => u,
    components: {
      a: ({ href, children }: any) => {
        links.push({ href: hrefToLocalPath(String(href)), text: React.Children.toArray(children).join('') });
        return React.createElement('a', null, children);
      },
    },
  }, md));
  const text = html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
  return { links, text };
}

describe('行内代码 / 围栏整行（FILE_TOKEN_RE）', () => {
  test('四个真实路径都认，原样不动', () => {
    for (const p of REAL) assert.equal(FILE_TOKEN_RE.test(p), true, p);
  });

  test('POSIX 绝对路径、~ 开头、UNC，有没有扩展名都认，结尾 / 也行', () => {
    for (const p of [
      '/home/ec2-user/kirolex/scratch', '/Users/keyinan/Downloads/', '~/Downloads', '~/.kirolex/config.json',
      String.raw`\\fileserver\share\报告`, 'C:/Users/kyn06/Desktop',
    ]) assert.equal(FILE_TOKEN_RE.test(p), true, p);
  });

  test('句子里的斜杠、命令行、相对目录仍然不认', () => {
    for (const s of [
      '/update/delete', 'cd /Users/keyinan/work && ls', 'cat /tmp/a.md | head', 'files/drafts',
      '/usr/bin/env -i bash', '~',
    ]) assert.equal(FILE_TOKEN_RE.test(s), false, s);
  });

  test('原来认的照样认：带扩展名的相对路径、中文文件名', () => {
    assert.equal(FILE_TOKEN_RE.test('files/blog-draft-v1.md'), true);
    assert.equal(FILE_TOKEN_RE.test('/Users/keyinan/Downloads/devops-agent-rds-诊断配置指南.md'), true);
  });
});

describe('散文（PATH_RE）', () => {
  test('四个真实路径写在句子里（后面跟空格）都整条认出来', () => {
    for (const p of REAL) assert.deepEqual(prosePaths(`在 ${p} 里`), [p], p);
  });

  test('中文标点截断：「在 C:\\a\\b\\files\\。下一句」只到 files\\', () => {
    assert.deepEqual(prosePaths(String.raw`在 C:\a\b\files\。下一句`), [String.raw`C:\a\b\files\ `.trimEnd()]);
    for (const tail of ['，然后', '；', '：', '、', '）', '」', '』', '】', '》']) {
      assert.deepEqual(prosePaths(String.raw`（见 C:\a\b.md${tail}`), [String.raw`C:\a\b.md`], tail);
    }
  });

  test('结尾的英文句号逗号不算路径', () => {
    assert.deepEqual(prosePaths(String.raw`Saved to C:\a\b\report.md.`), [String.raw`C:\a\b\report.md`]);
    assert.deepEqual(prosePaths(String.raw`see D:\ab\x, then`), [String.raw`D:\ab\x`]);
  });

  test('没有扩展名的 POSIX / ~ 目录也认，后面的中文标点不并进去', () => {
    assert.deepEqual(prosePaths('文件都在 /home/ec2-user/kirolex/scratch/。'), ['/home/ec2-user/kirolex/scratch/']);
    assert.deepEqual(prosePaths('看 ~/Downloads，里面'), ['~/Downloads']);
  });

  test('/update/delete、网址里的 /home、相对目录仍然不认', () => {
    assert.deepEqual(prosePaths('调用 /update/delete 接口'), []);
    assert.deepEqual(prosePaths('example.com/home/user 是个网页'), []);
    assert.deepEqual(prosePaths('files/drafts 目录'), []);
    assert.deepEqual(prosePaths('大约 ~5 分钟'), []);
  });

  test('原来的写法照旧：文件名里有空格、全角冒号打头', () => {
    assert.deepEqual(prosePaths('文件：/Users/keyinan/Documents/周报 2026-09-07.pptx\nKiroLex 落盘完成'),
      ['/Users/keyinan/Documents/周报 2026-09-07.pptx']);
  });
});

describe('散文里的反斜杠不被 Markdown 吃掉', () => {
  test('C:\\Users\\kyn06\\.kirolex\\sessions 渲染后文本仍含 \\.kirolex，链接指向原路径', () => {
    const p = String.raw`C:\Users\kyn06\.kirolex\sessions`;
    const { links, text } = render(`会话目录在 ${p}。下一句`);
    assert.ok(text.includes(String.raw`\.kirolex`), text);
    assert.deepEqual(links, [{ href: p, text: p }]);
    assert.ok(text.endsWith('。下一句'), text);
  });

  test('四个真实路径写在散文里都原样显示、原样链接', () => {
    for (const p of REAL) {
      const { links, text } = render(`路径：${p} 结束`);
      assert.deepEqual(links, [{ href: p, text: p }], p);
      assert.ok(text.includes(p), text);
    }
  });

  test('引用块、列表续行里也一样（源文本带 > 前缀）', () => {
    const p = String.raw`D:\ab\_backup\.cache`;
    const { links } = render(`> 第一行\n> 在 ${p} 里`);
    assert.deepEqual(links, [{ href: p, text: p }]);
    const r2 = render(`- 第一项\n  续行 ${p} 结束`);
    assert.deepEqual(r2.links, [{ href: p, text: p }]);
  });

  test('路径以外的转义照常生效（\\* 还是 *），反引号里的不受影响', () => {
    const { text, links } = render(String.raw`\*不是强调\* 在 C:\a\.b 里，代码 ` + '`x\\.y`');
    assert.ok(text.startsWith('*不是强调* 在 '), text);
    assert.ok(text.includes('x\\.y'), text);
    assert.deepEqual(links.map((l) => l.text), [String.raw`C:\a\.b`]);
  });

  test('同一段里有实体（&amp; &#20013; &copy;）和 \\. 转义：路径照样原样，实体照样解码', () => {
    const p = String.raw`C:\Users\kyn06\.kirolex\sessions`;
    const r = render(`A &amp; B 在 ${p}。`);
    assert.deepEqual(r.links, [{ href: p, text: p }]);
    assert.ok(r.text.startsWith('A & B 在 '), r.text);
    assert.ok(r.text.includes(String.raw`\.kirolex`), r.text);
    const r2 = render(`&#20013;&#x6587; &copy; 见 ${p} 和 D:\\ab\\x&amp;y\\.z`);
    assert.deepEqual(r2.links.map((l) => l.href), [p, String.raw`D:\ab\x&y\.z`]);
    assert.ok(r2.text.startsWith('中文 © 见 '), r2.text);
  });

  test('对不上源文本也不出错，退回按渲染后的文字找', () => {
    assert.deepEqual(pathSegments('在 C:\\a\\b.md 里', 'XYZ 完全不一样的源文本 \\'), [
      { text: '在 ' }, { text: 'C:\\a\\b.md', path: 'C:\\a\\b.md' }, { text: ' 里' },
    ]);
  });

  test('散文里正斜杠的 Windows 盘符路径（目录 / 文件）也认，整条交给链接', () => {
    for (const p of ['C:/Users/kyn06/Desktop', 'C:/Users/kyn06/Desktop/', 'D:/ab/config.json.bak-20261126-graviton2', 'C:/Users/kyn06/.kirolex/sessions']) {
      const { links, text } = render(`目录在 ${p}。下一句`);
      assert.deepEqual(links, [{ href: p, text: p }], p);
      assert.ok(text.endsWith('。下一句'), text);
    }
    /* 网址里的 "p:/" 不算盘符 */
    assert.deepEqual(prosePaths('看 http:/foo 和 xC:/a'), []);
  });

  test('pathSegments：没有源文本时和原来一样按渲染后的文字找', () => {
    assert.deepEqual(pathSegments('在 /Users/a/b.md 里'), [
      { text: '在 ' }, { text: '/Users/a/b.md', path: '/Users/a/b.md' }, { text: ' 里' },
    ]);
  });
});

describe('点了之后做什么（pathRefMode）', () => {
  const dir = String.raw`C:\Users\kyn06\.kirolex\sessions\s_1792550354705_bq53af\files`;
  test('目录 → 在系统文件管理器里打开；文件 → 预览', () => {
    assert.equal(pathRefMode(dir, { exists: true, isDir: true }), 'open-folder');
    assert.equal(pathRefMode(REAL[2], { exists: true, isDir: false }), 'preview');
  });

  test('还没查完 → 普通文字', () => {
    assert.equal(pathRefMode(dir, null), 'plain');
  });

  test('绝对路径不存在 → 可点，点了提示「这台电脑上没有」；相对路径不存在照旧是普通文字', () => {
    for (const p of [...REAL, '/home/ec2-user/x', '~/Downloads/a.md', '/Users/k/a']) {
      assert.equal(pathRefMode(p, { exists: false }), 'missing', p);
    }
    assert.equal(pathRefMode('files/a.md', { exists: false }), 'plain');
    assert.equal(pathRefMode('/b.md', { exists: false }), 'plain');
  });

  test('远程会话：本机没有、是那台机器上的路径 → 文件、目录一律提示「这是 <机器> 上的路径」', () => {
    for (const p of ['/home/ec2-user/kirolex/scratch', '/home/ec2-user/kirolex/scratch/', '/home/ec2-user/kirolex/a.md', 'files/notes.md']) {
      assert.equal(pathRefMode(p, { exists: false, remoteHost: 'graviton2' }), 'remote', p);
    }
    /* 提示之后：像文件的再经 ssh 读来预览，目录不 */
    assert.equal(remoteFileOpensPreview('/home/ec2-user/kirolex/a.md'), true);
    assert.equal(remoteFileOpensPreview('/home/ec2-user/kirolex/scratch'), false);
    assert.equal(remoteFileOpensPreview('/home/ec2-user/kirolex/scratch/'), false);
  });
});

describe('接线：FileRef / 主进程 app:path-info', () => {
  const CHAT = fs.readFileSync(new URL('../src/renderer/components/ChatArea.tsx', import.meta.url), 'utf8');
  const MAIN = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const PRELOAD = fs.readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8');
  const ref = CHAT.slice(CHAT.indexOf('const FileRef = '), CHAT.indexOf('function withPathLinks('));

  test('目录点击走打开文件夹的 IPC（openExternal → shell.openPath），文件走预览', () => {
    assert.match(ref, /if \(now === 'open-folder'\) \{[\s\S]{0,200}window\.kiroApi\.openExternal\?\.\(path, sessionId \|\| undefined\)/);
    assert.match(ref, /else if \(now === 'preview'\) \{\s*openPathInApp\(path, sessionId\);/);
  });

  test('不存在 / 远端：点了给提示，不静默；远端的提示在预览之前', () => {
    assert.match(ref, /else if \(now === 'remote'\) \{\s*showToast\(t\('This is a path on \{host\}, not on this computer: \{path\}'[^\n]*\n[^\n]*\n\s*if \(remoteFileOpensPreview\(path\)\) openPathInApp\(path, sessionId\);/);
    assert.match(ref, /showToast\(t\('This is a path on \{host\}, not on this computer: \{path\}'/);
    assert.match(ref, /showToast\(t\('This computer has no \{path\}', \{ path \}\)\)/);
  });

  test('散文插件用的是 filePaths.ts 里那份（能被测的那份）', () => {
    assert.match(CHAT, /import \{[^}]*remarkLinkifyPaths[^}]*\} from '\.\.\/filePaths';/);
    assert.doesNotMatch(CHAT, /function remarkLinkifyPaths\(/);
  });

  test('主进程 app:path-info 和 app:path-exists 同一套解析：resolveUserPath → remoteFileFor', () => {
    const at = MAIN.indexOf("ipcMain.handle('app:path-info'");
    assert.ok(at > 0);
    const h = MAIN.slice(at, at + 700);
    assert.match(h, /resolveUserPath\(filePath, sessionId\)/);
    assert.match(h, /isDir: st\.isDirectory\(\)/);
    assert.match(h, /remoteFileFor\(sessionId, filePath\)[\s\S]*remoteHost: remoteHostLabel\(remote\.target\)/);
    assert.match(PRELOAD, /pathInfo: \(filePath: string, sessionId\?: string\) =>\s*ipcRenderer\.invoke\('app:path-info', filePath, sessionId\)/);
  });
});

describe('带扩展名的路径后面紧跟括号 / 标点：不把括号和后面的中文并进链接（用户 2026-12-15）', () => {
  const B = String.fromCharCode(92);
  const CASES: [string, string][] = [
    ['/Users/keyinan/.kirolex/sessions/s_1796866606806_au27wx/files/Agentic反欺诈Workshop方案解读.pptx（加了演讲稿备注）这个会被识别',
      '/Users/keyinan/.kirolex/sessions/s_1796866606806_au27wx/files/Agentic反欺诈Workshop方案解读.pptx'],
    ['/Users/a/x.pptx（备注）', '/Users/a/x.pptx'],
    ['见 /Users/a/报告（终版）.pptx。', '/Users/a/报告（终版）.pptx'],
    ['/Users/a/x.md【备注】', '/Users/a/x.md'],
    ['~/a/b.pdf（见附件）', '~/a/b.pdf'],
    [`C:${B}a${B}b.docx（备注）`, `C:${B}a${B}b.docx`],
  ];

  test('用户消息气泡（withPathLinks 直接跑 PATH_RE）', () => {
    for (const [s, want] of CASES) assert.deepEqual(prosePaths(s), [want], s);
  });

  test('模型回复（Markdown 渲染 + remarkLinkifyPaths）', () => {
    for (const [s, want] of CASES) {
      const { links } = render(s);
      assert.deepEqual(links, [{ href: want, text: want }], s);
    }
  });

  test('其余括号和中英文标点同样截断', () => {
    for (const tail of ['(备注)', '）', '】', '「x」', '」', '『x』', '』', '《x》', '》', '、下一个', '！', '？', '!', '?', ']']) {
      assert.deepEqual(prosePaths(`/Users/a/x.md${tail}`), ['/Users/a/x.md'], tail);
      assert.deepEqual(prosePaths(`~/a/x.md${tail}`), ['~/a/x.md'], tail);
      assert.deepEqual(prosePaths(`C:${B}a${B}x.md${tail}`), [`C:${B}a${B}x.md`], tail);
    }
  });

  test('文件名中间带全角括号仍整条识别（POSIX / ~ / Windows）', () => {
    assert.deepEqual(prosePaths('见 ~/a/报告（终版）.pptx。'), ['~/a/报告（终版）.pptx']);
    assert.deepEqual(prosePaths(`见 C:${B}资料${B}报告（终版）.docx。`), [`C:${B}资料${B}报告（终版）.docx`]);
  });
});
