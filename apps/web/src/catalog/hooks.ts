import { useQuery } from '@tanstack/react-query';
import { api } from '@/api';
import type { Brand, CategoryNode, LabelSettings, Product } from './types';

export const useCategories = () => useQuery({ queryKey: ['categories'], queryFn: ({ signal }) => api.get<CategoryNode[]>('/categories', signal) });
export const useBrands = () => useQuery({ queryKey: ['brands'], queryFn: ({ signal }) => api.get<Brand[]>('/brands', signal) });
export const useProduct = (id: string | undefined) =>
  useQuery({ queryKey: ['product', id], queryFn: ({ signal }) => api.get<Product>(`/products/${id}`, signal), enabled: !!id });
export const useLabelSettings = () =>
  useQuery({
    queryKey: ['settings', 'printing.barcodeLabel'],
    queryFn: ({ signal }) => api.get<{ value: LabelSettings }>('/settings/printing.barcodeLabel', signal).then((r) => r.value),
  });
