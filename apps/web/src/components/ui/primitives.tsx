import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

const inputClass =
  'flex h-9 w-full rounded-md border border-stone-300 bg-surface px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-stone-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-red-600';

/** Today in Cairo as yyyy-mm-dd (the shop's day, whatever the computer's clock zone). */
export const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

/**
 * Every date field in the system gets a small "Today" link under it. It sets the value the same way typing does,
 * so each page's own onChange runs unchanged. Width classes given to the field apply to the whole block.
 */
const DateInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => {
  const { t } = useTranslation();
  const inner = React.useRef<HTMLInputElement>(null);
  React.useImperativeHandle(ref, () => inner.current!);
  const today = cairoToday();
  const allowed = !(props.min && today < String(props.min)) && !(props.max && today > String(props.max));
  const setToday = () => {
    const el = inner.current;
    if (!el) return;
    // React tracks the value itself: set it through the native setter so React sees a real change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, today);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return (
    <div className={cn('flex w-full flex-col items-start gap-0.5', className)}>
      <input ref={inner} type="date" className={inputClass} {...props} />
      {!props.disabled && !props.readOnly && allowed && (
        // Stays in place (only hidden) when the date is already today, so the page does not jump.
        <button type="button" tabIndex={-1} onClick={setToday} className={cn('px-1 text-xs leading-4 text-olive hover:underline dark:text-gold', props.value === today && 'invisible')}>
          {t('common.today')}
        </button>
      )}
    </div>
  );
});
DateInput.displayName = 'DateInput';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) =>
  props.type === 'date' ? <DateInput ref={ref} className={className} {...props} /> : (
  <input
    ref={ref}
    className={cn(inputClass, className)}
    {...props}
  />
));
Input.displayName = 'Input';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...props }, ref) => (
  <select
    ref={ref}
    className={cn(
      'flex h-9 w-full rounded-md border border-stone-300 bg-surface px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold',
      className,
    )}
    {...props}
  />
));
Select.displayName = 'Select';

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn('text-sm font-medium leading-none', className)} {...props} />;
}

export function Checkbox({ className, ...props }: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  return <input type="checkbox" className={cn('size-4 rounded border-stone-300 accent-olive dark:accent-gold', className)} {...props} />;
}

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('rounded-xl border border-stone-200 bg-surface shadow-sm', className)} {...props} />;
}

export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1.5 p-6 pb-3', className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn('text-lg font-semibold leading-none', className)} {...props} />;
}

export function CardDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm text-stone-500', className)} {...props} />;
}

export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('p-6 pt-3', className)} {...props} />;
}

const badgeTones = {
  default: 'bg-tint/70 text-ink',
  success: 'bg-sage/20 text-olive dark:text-sage',
  warning: 'bg-champagne/60 text-stone-800 dark:bg-gold/20 dark:text-champagne',
  danger: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  muted: 'bg-stone-100 text-stone-600',
} as const;

export function Badge({ tone = 'default', className, ...props }: React.HTMLAttributes<HTMLSpanElement> & { tone?: keyof typeof badgeTones }) {
  return (
    <span className={cn('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', badgeTones[tone], className)} {...props} />
  );
}

export function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="text-xs text-red-700 dark:text-red-400">{message}</p>;
}

/** Label + control + error/hint. The label is linked to the control automatically for screen readers and clicks. */
export function Field({
  label,
  error,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  htmlFor?: string;
  children: React.ReactElement<{ id?: string; 'aria-invalid'?: boolean }>;
}) {
  const autoId = React.useId();
  const id = htmlFor ?? children.props.id ?? autoId;
  const control = React.isValidElement(children) ? React.cloneElement(children, { id, 'aria-invalid': !!error || undefined }) : children;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {control}
      {error ? <FieldError message={error} /> : hint ? <p className="text-xs text-stone-500">{hint}</p> : null}
    </div>
  );
}

export function Table({ className, ...props }: React.TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-auto">
      <table className={cn('w-full caption-bottom text-sm', className)} {...props} />
    </div>
  );
}
export const Th = ({ className, ...props }: React.ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn('h-10 px-3 text-start align-middle font-medium text-stone-500', className)} {...props} />
);
export const Td = ({ className, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) => (
  <td className={cn('px-3 py-2.5 align-middle', className)} {...props} />
);
export const Tr = ({ className, ...props }: React.HTMLAttributes<HTMLTableRowElement>) => (
  <tr className={cn('border-b border-stone-200 transition-colors hover:bg-tint/20', className)} {...props} />
);
