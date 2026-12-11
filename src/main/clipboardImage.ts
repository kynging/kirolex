/** Read the clipboard's image as encoded bytes (PNG preferred).
 *
 *  Electron 44 dropped the synchronous `clipboard.readImage()`; the clipboard is now
 *  the async W3C-style `read()` → `ClipboardItem.getType(mime)` → Blob. Takes the
 *  clipboard as a parameter so this stays electron-free and testable. */

export interface ClipboardItemLike {
  readonly types: string[];
  getType(type: string): Promise<unknown>;
}

export interface ClipboardLike {
  read(): Promise<ClipboardItemLike[]>;
}

/** null when the clipboard holds no image. */
export async function readClipboardImageBytes(clipboard: ClipboardLike): Promise<Buffer | null> {
  const items = await clipboard.read();
  for (const item of items) {
    const types = item.types || [];
    const mime = types.includes('image/png') ? 'image/png' : types.find((t) => /^image\//.test(t));
    if (!mime) continue;
    const blob = await item.getType(mime) as { arrayBuffer?: () => Promise<ArrayBuffer> } | null;
    if (!blob || typeof blob.arrayBuffer !== 'function') continue;
    const buf = Buffer.from(await blob.arrayBuffer());
    if (buf.length > 0) return buf;
  }
  return null;
}
