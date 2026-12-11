/** PDF 预览里一页「按哪个 doc、多宽」画过。 */
export interface PdfPageDrawn {
  doc: unknown;
  width: number;
}

/**
 * 这一页要不要（重）画。
 *
 * **doc 必须算进去** —— 原来只记宽度：文件一改，`PdfView` 换上新 doc 但不卸载旧页（保留滚动位置和
 * 放大页），宽度没变，于是每页都当作"画过了"，总览里留着旧那份的画面（放大图和切回会话才是新的）。
 */
export function pdfPageNeedsDraw(drawn: PdfPageDrawn | null, doc: unknown, width: number): boolean {
  if (!doc || !width) return false;
  return !drawn || drawn.doc !== doc || drawn.width !== width;
}
