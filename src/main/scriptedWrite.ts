/**
 * **KiroLex 自己跑脚本改一份文件（python-pptx 改讲稿 / 版面）时，怎么证明结果是它写的**（测试 `tests/scriptedWrite.test.ts`）。
 *
 * 脚本写什么事先算不出来，事后读盘又证明不了来源（脚本跑的那几秒里别的编辑器也可能存了这份文件）。所以：
 *   1. 把目标复制一份工作副本（同一目录，换名字），脚本**改副本**；
 *   2. 脚本跑完读副本算哈希 —— 这就是 KiroLex 要写进去的内容，**先登记**（`onResult`）；
 *   3. 再把副本的内容**原地写回目标**（打开目标、截断、写入 —— 和脚本自己 `save(path)` 一样）：目标是符号链接就写进它指向的文件，
 *      硬链接的几个名字照样共享这次更新。不用 rename 换过去 —— 那会把链接本身换成一份普通文件，原文件反而没更新。
 * 盘上的目标只会出现「登记过的那一版」或者「别人写的、对不上的那一版」—— 后者照样按外部修改提示。
 * 脚本没改出东西（副本和原来一样，比如脚本报错）就不动目标，免得把别人这期间存的内容盖掉。
 * 复制不了副本（目录只读之类）就退回原地跑，不登记 —— 那次变化按外部修改提示，宁可多问一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { contentHash } from './writeOrigin.ts';

let seq = 0;

export async function writeViaCopy<T>(
  target: string,
  run: (workPath: string) => Promise<T>,
  onResult: (target: string, hash: string) => void,
): Promise<T> {
  const ext = path.extname(target);
  const work = path.join(path.dirname(target), `.${path.basename(target, ext)}.kirolex-${process.pid}-${++seq}${ext}`);
  let before: string;
  try {
    fs.copyFileSync(target, work);
    before = contentHash(fs.readFileSync(work));
  } catch {
    try { fs.unlinkSync(work); } catch { /* 没建出来 */ }
    return run(target);
  }
  try {
    const out = await run(work);
    const buf = fs.readFileSync(work);
    const hash = contentHash(buf);
    if (hash !== before) {
      onResult(target, hash);
      fs.writeFileSync(target, buf);
    }
    return out;
  } finally {
    try { fs.unlinkSync(work); } catch { /* 已经没了 */ }
  }
}
