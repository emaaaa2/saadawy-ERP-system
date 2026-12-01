export * from './money';
export * from './phone';
export * from './permissions';

export const APP_DEFAULTS = {
  locale: 'ar',
  currency: 'EGP',
  timeZone: 'Africa/Cairo',
  productCodeStart: 1000,
} as const;
