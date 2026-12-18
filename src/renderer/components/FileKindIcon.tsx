/**
 * 文件类型图标（内联 SVG，默认 16×16，`size` 可改；viewBox 固定 16，按比例缩放）。分类在 `fileKindIcon.ts`（只回 kind）。
 * 现在只用在「📦 产出」浮层（OutputsPanel.tsx）。测试 `tests/fileKindIcon.test.ts`（esbuild 打包本文件后渲染）。
 *
 * 画法：一张右上角折起的纸；文档类在纸的左下角压一块彩色字母标签（W / MD / X / CSV / P / PDF / HTML / </> / { }），
 * 纯文本 = 纸内三条灰线、无标签；图片 = 纸内画山和太阳；压缩包 = 纸中间一条拉链；目录 = 文件夹；其余 = 无标签的白纸。
 */
import React from 'react';
import { fileKind, type FileKind } from '../fileKindIcon';

type Shape = 'label' | 'lines' | 'image' | 'archive' | 'folder' | 'blank';

/** 每一类的造型、颜色、标签字 */
export const FILE_KIND_STYLE: Record<FileKind, { shape: Shape; color: string; label?: string }> = {
  word: { shape: 'label', color: '#2B579A', label: 'W' },
  markdown: { shape: 'label', color: '#555555', label: 'MD' },
  text: { shape: 'lines', color: '#9AA0A6' },
  excel: { shape: 'label', color: '#217346', label: 'X' },
  csv: { shape: 'label', color: '#217346', label: 'CSV' },
  slides: { shape: 'label', color: '#D24726', label: 'P' },
  pdf: { shape: 'label', color: '#E2574C', label: 'PDF' },
  web: { shape: 'label', color: '#E44D26', label: 'HTML' },
  code: { shape: 'label', color: '#3B4A5A', label: '</>' },
  config: { shape: 'label', color: '#C98A00', label: '{ }' },
  image: { shape: 'image', color: '#2E9E8F' },
  archive: { shape: 'archive', color: '#8D6E4F' },
  folder: { shape: 'folder', color: '#E8B33A' },
  other: { shape: 'blank', color: '#9AA3AF' },
};

const PAPER = 'M3.5 1h6.5L13.5 4.5V14.5a.5.5 0 0 1-.5.5H3.5a.5.5 0 0 1-.5-.5V1.5a.5.5 0 0 1 .5-.5z';
const FOLD = 'M10 1v3a.5.5 0 0 0 .5.5h3';
const PAPER_FILL = '#FFFFFF';
const PAPER_EDGE = '#9AA3AF';
const FONT = 'Segoe UI, -apple-system, Helvetica, Arial, sans-serif';

const Paper: React.FC = () => (
  <>
    <path d={PAPER} fill={PAPER_FILL} stroke={PAPER_EDGE} strokeWidth={0.8} />
    <path d={FOLD} fill="#E3E7ED" stroke={PAPER_EDGE} strokeWidth={0.8} strokeLinejoin="round" />
  </>
);

/** 字母标签：越长字越小，从纸的左边伸出去一点（经典文件图标的样子） */
const Label: React.FC<{ text: string; color: string }> = ({ text, color }) => {
  const n = [...text].length;
  const w = n <= 1 ? 7 : n === 2 ? 9 : n === 3 ? 11 : 12;
  const fs = n <= 1 ? 5.6 : n === 2 ? 4.4 : n === 3 ? 3.7 : 3.1;
  return (
    <>
      <rect x={1} y={8} width={w} height={5.5} rx={1} fill={color} />
      <text x={1 + w / 2} y={10.85} fill="#FFFFFF" fontSize={fs} fontWeight={700} fontFamily={FONT} textAnchor="middle" dominantBaseline="central">{text}</text>
    </>
  );
};

function Body({ kind }: { kind: FileKind }): React.ReactElement {
  const s = FILE_KIND_STYLE[kind];
  switch (s.shape) {
    case 'label':
      return <><Paper /><Label text={s.label || ''} color={s.color} /></>;
    case 'lines':
      return (
        <>
          <Paper />
          {[6, 8.5, 11].map((y, i) => <rect key={y} x={5} y={y} width={i === 2 ? 4 : 6} height={1} rx={0.5} fill={s.color} />)}
        </>
      );
    case 'image':
      /* 折角纸里：太阳 + 山 */
      return (
        <>
          <Paper />
          <circle cx={6.3} cy={6.6} r={1.4} fill={s.color} />
          <path d="M4 13l3-3.6 1.8 2 1.6-1.6L12.5 13z" fill={s.color} />
        </>
      );
    case 'archive':
      /* 纸中间一条拉链 + 拉头 */
      return (
        <>
          <Paper />
          {[2, 4, 6, 8].map((y, i) => <rect key={y} x={i % 2 ? 8 : 7} y={y} width={1} height={1.6} fill={s.color} />)}
          <rect x={6.5} y={9.8} width={3} height={3.4} rx={0.8} fill={s.color} />
          <rect x={7.4} y={11} width={1.2} height={1.2} rx={0.3} fill={PAPER_FILL} />
        </>
      );
    case 'folder':
      return (
        <>
          <path d="M1.5 4a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill={s.color} opacity={0.75} />
          <path d="M1.5 6.5h13V13a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill={s.color} />
        </>
      );
    default:
      return <Paper />;
  }
}

export const FileKindIcon: React.FC<{ name: string; dir?: boolean; size?: number; className?: string }> = ({ name, dir, size = 16, className }) => {
  const kind = fileKind(name, { dir });
  return (
    <svg
      width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false" data-kind={kind}
      className={className ? `file-kind-icon ${className}` : 'file-kind-icon'} xmlns="http://www.w3.org/2000/svg"
    >
      <Body kind={kind} />
    </svg>
  );
};
