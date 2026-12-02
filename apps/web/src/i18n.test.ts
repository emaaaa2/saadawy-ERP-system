import { describe, expect, it } from 'vitest';
import { directionOf, resources } from './i18n';

function keys(obj: object, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => (typeof v === 'object' && v ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
}

describe('i18n', () => {
  it('Arabic is RTL, English is LTR', () => {
    expect(directionOf('ar')).toBe('rtl');
    expect(directionOf('en')).toBe('ltr');
  });
  it('Arabic and English have exactly the same keys', () => {
    expect(keys(resources.ar.translation).sort()).toEqual(keys(resources.en.translation).sort());
  });
});
