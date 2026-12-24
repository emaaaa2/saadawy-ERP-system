import qrcode from 'qrcode-generator';
import { useMemo, type CSSProperties } from 'react';

/** A typed address as it will be stored: https:// added, Arabic letters escaped (codes hold plain ASCII). Null = not an address. */
export function normalizeUrl(v: string) {
  const text = v.trim();
  try {
    const u = new URL(/^https?:/i.test(text) ? text : `https://${text}`);
    return u.hostname.includes('.') ? u.toString() : null;
  } catch {
    return null;
  }
}

/** The dark squares of a code as one SVG path, with the 4-square quiet zone scanners need. */
export function qrPath(text: string) {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
  return { d, size: n + 8 };
}

/** Always black on white, in dark mode too, so it scans from the screen as well as from paper. */
export function QrCode({ text, label, style, className }: { text: string; label?: string; style?: CSSProperties; className?: string }) {
  const { d, size } = useMemo(() => qrPath(text), [text]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={label ?? 'QR'} data-qr={text} style={style} className={className}>
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

function save(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** For design programs and posters (SVG, any size) or chat and documents (PNG). */
export function downloadQr(text: string, name: string, kind: 'svg' | 'png') {
  const { d, size } = qrPath(text);
  if (kind === 'svg') {
    save(new Blob([`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}"/></svg>`], { type: 'image/svg+xml' }), `${name}.svg`);
    return;
  }
  const scale = Math.ceil(1000 / size);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size * scale;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.scale(scale, scale);
  g.fillStyle = '#000';
  g.fill(new Path2D(d));
  canvas.toBlob((b) => b && save(b, `${name}.png`));
}
