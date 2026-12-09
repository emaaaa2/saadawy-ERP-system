import { AlertTriangle, Check, Inbox, Loader2 } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Tr } from './primitives';

/**
 * UX rule: every list shows one of four states — loading, error (with retry), empty (with the next useful action), or data.
 * Never a blank area that looks like "nothing happened".
 */
export function ListState({
  query,
  empty,
  emptyHint,
  emptyAction,
  children,
}: {
  query: { isLoading: boolean; isError: boolean; refetch: () => unknown; data?: unknown };
  empty: boolean;
  emptyHint?: string;
  emptyAction?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  if (query.isLoading) {
    return (
      <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 p-10 text-sm text-stone-500">
        <Loader2 className="size-4 animate-spin" />
        {t('common.loading')}
      </div>
    );
  }
  if (query.isError) {
    return (
      <div role="alert" className="flex flex-col items-center gap-3 p-10 text-sm text-red-700">
        <AlertTriangle className="size-6" />
        {t('common.error')}
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
          {t('ux.retry')}
        </Button>
      </div>
    );
  }
  if (empty) {
    return (
      <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-stone-500">
        <Inbox className="size-8 text-stone-300" />
        <div className="font-medium text-stone-600">{t('common.none')}</div>
        {emptyHint && <div className="max-w-sm">{emptyHint}</div>}
        {emptyAction && <div className="mt-2">{emptyAction}</div>}
      </div>
    );
  }
  return <>{children}</>;
}

/** A table row that opens something: clickable by mouse, Enter/Space by keyboard, announced as a link. */
export function LinkRow({ onOpen, className, children, label }: { onOpen: () => void; className?: string; children: ReactNode; label?: string }) {
  const onKeyDown = (e: KeyboardEvent<HTMLTableRowElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpen();
    }
  };
  return (
    <Tr
      role="link"
      tabIndex={0}
      aria-label={label}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      className={cn('cursor-pointer focus-visible:bg-tint/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gold', className)}
    >
      {children}
    </Tr>
  );
}

/** Where a document is in its life cycle: done steps, the current step, what comes next. */
export function Stepper({ steps, current, failed }: { steps: { key: string; label: string }[]; current: number; failed?: string | null }) {
  return (
    <ol className="flex flex-wrap items-center gap-y-2" aria-label="progress">
      {steps.map((s, i) => {
        const done = i < current;
        const active = i === current;
        return (
          <li key={s.key} className="flex items-center" aria-current={active ? 'step' : undefined}>
            <span
              className={cn(
                'flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium',
                done && 'bg-sage/20 text-olive dark:text-sage',
                active && !failed && 'bg-gold text-white',
                active && failed && 'bg-red-100 text-red-800',
                !done && !active && 'text-stone-400',
              )}
            >
              {done ? <Check className="size-3.5" /> : <span className="tabular">{i + 1}</span>}
              {active && failed ? failed : s.label}
            </span>
            {i < steps.length - 1 && <span className={cn('mx-1 h-px w-5', done ? 'bg-sage' : 'bg-stone-200')} />}
          </li>
        );
      })}
    </ol>
  );
}
