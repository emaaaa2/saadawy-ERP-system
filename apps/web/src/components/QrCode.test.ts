import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { normalizeUrl, qrPath } from './QrCode';

/** Draws the code's path as pixels and reads it back with an independent decoder, as a phone would. */
function scan(text: string) {
  const { d, size } = qrPath(text);
  const px = 4;
  const w = size * px;
  const img = new Uint8ClampedArray(w * w * 4).fill(255);
  for (const [, x, y] of d.matchAll(/M(\d+) (\d+)h/g)) {
    for (let j = 0; j < px; j++) for (let i = 0; i < px; i++) img.fill(0, ((Number(y) * px + j) * w + Number(x) * px + i) * 4, ((Number(y) * px + j) * w + Number(x) * px + i) * 4 + 3);
  }
  return jsQR(img, w, w)?.data;
}

describe('QR codes', () => {
  it('a printed code reads back as exactly the address', () => {
    for (const url of ['https://shop.example.com/', 'https://go.example.com/q/abc2345', `https://shop.example.com/${'a'.repeat(370)}`, normalizeUrl('https://shop.example.com/عروض رمضان?x=1&y=2')!]) expect(scan(url)).toBe(url);
  });
  it('typed addresses become what is stored', () => {
    expect(normalizeUrl('instagram.com/shop')).toBe('https://instagram.com/shop');
    expect(normalizeUrl('كلام')).toBeNull();
    expect(normalizeUrl('')).toBeNull();
  });
});
