/**
 * **✎ 直接改落盘的那一段**（`docx:replace-text` 用；替换本身是纯函数 `docxReplace.ts`）：
 *   · **同一份文件串行**：两次直接保存重叠时，后一次等前一次写完、在它的结果上再找原文（不会拿旧的整份覆盖掉前一次）；
 *   · **落盘前重核**：读 → 算出新的一份 → 备份 → **写之前再读一次盘**，和当初读到的那一份不是同一个字节（这中间会话 / 外部改过）
 *     就不写，回 `changed`（调用方保留框里的字、提示重试）；
 *   · 写完读回来核对那一段确实是新的样子。
 * 备份 / file-history 登记由调用方给（`backup` / `note`），这里不 import electron —— 测试 `tests/docxReplaceFile.test.ts` 用真文件跑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { replaceInDocx, verifyDocxReplace, type DocxAnchor, type DocxReplaceCode } from './docxReplace.ts';

export type DocxFileCode = DocxReplaceCode | 'read' | 'backup' | 'changed' | 'write' | 'written-unverified';
export type DocxFileResult = { ok: true } | { ok: false; code: DocxFileCode; detail?: string; error?: string };

const chains = new Map<string, Promise<unknown>>();
const keyOf = (file: string) => path.resolve(file).toLowerCase();

/** 同一个键（文件）上的活一个接一个跑；前一个失败不影响后一个 */
export function serializeByFile<T>(file: string, run: () => Promise<T>): Promise<T> {
  const key = keyOf(file);
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => undefined).then(run);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

export function replaceInDocxFile(
  file: string, anchor: DocxAnchor, text: string,
  hooks: { backup: (before: Buffer) => boolean; note: (next: Buffer) => void },
): Promise<DocxFileResult> {
  return serializeByFile(file, async () => {
    let before: Buffer;
    try { before = fs.readFileSync(file); } catch (err: any) { return { ok: false, code: 'read', error: String(err?.message || err) }; }
    const res = await replaceInDocx(before, anchor, text);
    if (!res.ok) return { ok: false, code: res.code, ...(res.detail ? { detail: res.detail } : {}) };
    if (!hooks.backup(before)) return { ok: false, code: 'backup' };
    /* 写之前再读一次盘：读的那一刻到现在，会话 / 外部写过这份文件 → 不写（不拿旧的那一份算出来的整份盖掉别人的改动） */
    let now: Buffer;
    try { now = fs.readFileSync(file); } catch (err: any) { return { ok: false, code: 'read', error: String(err?.message || err) }; }
    if (!now.equals(before)) return { ok: false, code: 'changed' };
    try {
      hooks.note(res.buf);
      fs.writeFileSync(file, res.buf);
    } catch (err: any) {
      return { ok: false, code: 'write', error: String(err?.message || err) };
    }
    let checked = false;
    try { checked = await verifyDocxReplace(fs.readFileSync(file), res.expect); } catch { checked = false; }
    return checked ? { ok: true } : { ok: false, code: 'written-unverified' };
  });
}
