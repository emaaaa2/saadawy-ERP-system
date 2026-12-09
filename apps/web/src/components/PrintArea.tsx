import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api } from '@/api';

/**
 * What window.print() prints: only this, on its own page size. Hidden on screen; the rest of the app is hidden on
 * paper. One per page at a time (the id is shared).
 */
export function PrintArea({ size, margin = '10mm', children }: { size: string; margin?: string; children: ReactNode }) {
  const { i18n } = useTranslation();
  return createPortal(
    <div id="print-area" dir={i18n.dir()}>
      <style>{`
        @media screen { #print-area { display: none; } }
        @media print {
          @page { size: ${size}; margin: ${margin}; }
          html, body { background: #fff !important; }
          body > *:not(#print-area) { display: none !important; }
          #print-area { color: #000; font-size: 11px; }
          #print-area table { width: 100%; border-collapse: collapse; }
          #print-area th, #print-area td { border-bottom: 1px solid #bbb; padding: 3px 4px; text-align: start; }
          #print-area .num { text-align: end; font-variant-numeric: tabular-nums; }
        }
      `}</style>
      {children}
    </div>,
    document.body,
  );
}

export interface CompanyInfo {
  nameAr: string;
  nameEn: string | null;
  phone: string;
  address: string;
  taxNumber: string;
  commercialRegister: string;
  website: string;
}

/** Company details from Settings → General (readable by every signed-in user). */
export function useCompany() {
  return useQuery({
    queryKey: ['settings', 'general.company'],
    queryFn: ({ signal }) => api.get<{ value: CompanyInfo }>('/settings/general.company', signal).then((r) => r.value),
    staleTime: 10 * 60_000,
  });
}
