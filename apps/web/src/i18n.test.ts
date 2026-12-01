import { describe, expect, it } from 'vitest';
import { directionOf, resources } from './i18n';

describe('i18n', () => {
  it('Arabic is RTL, English is LTR', () => {
    expect(directionOf('ar')).toBe('rtl');
    expect(directionOf('en')).toBe('ltr');
  });
  it('Arabic and English have the same keys', () => {
    expect(Object.keys(resources.ar.translation).sort()).toEqual(Object.keys(resources.en.translation).sort());
  });
});
