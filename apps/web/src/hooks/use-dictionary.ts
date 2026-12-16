'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';

export type DictionarySystem = 'LOINC' | 'SNOMED' | 'ICD10' | 'LOCAL';
export type DictionaryScope = 'global' | 'tenant';

/** One standard-dictionary row as the API returns it (ADR-008). */
export interface DictionaryEntry {
  id: string;
  scope: DictionaryScope;
  system: DictionarySystem;
  systemUri: string;
  code: string;
  display: string;
  synonyms: string | null;
  category: string | null;
  status: 'ACTIVE' | 'RETIRED';
  notes: string | null;
  /** A tenant row on a global code — it only adds the org's synonyms. */
  extendsGlobal?: boolean;
  /** Whether the current user may edit/retire it (server-computed). */
  editable: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DictionaryListParams {
  system?: DictionarySystem;
  q?: string;
  scope?: 'all' | DictionaryScope;
  status?: 'ACTIVE' | 'RETIRED' | 'all';
  category?: string;
  page?: number;
  pageSize?: number;
}

export type DictionarySummary = Record<DictionarySystem, { global: number; tenant: number }>;

export interface DictionaryEntryInput {
  system: DictionarySystem;
  code: string;
  display?: string;
  systemUri?: string;
  synonyms?: string;
  category?: string;
  notes?: string;
  scope?: DictionaryScope;
}

/** Drop empty params so the API's validators see only what was chosen. */
function clean<T extends object>(params: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== '' && v !== 'all'),
  ) as Partial<T>;
}

export function useDictionary(params: DictionaryListParams) {
  return useQuery<{ items: DictionaryEntry[]; total: number; page: number; pageSize: number }>({
    queryKey: ['dictionary', params],
    queryFn: async () => (await api.get('/api/dictionary', { params: clean(params) })).data,
    placeholderData: keepPreviousData,
  });
}

export function useDictionarySummary() {
  return useQuery<DictionarySummary>({
    queryKey: ['dictionary', 'summary'],
    queryFn: async () => (await api.get('/api/dictionary/summary')).data,
  });
}

export function useDictionaryCategories(system?: DictionarySystem) {
  return useQuery<string[]>({
    queryKey: ['dictionary', 'categories', system ?? 'all'],
    queryFn: async () =>
      (await api.get('/api/dictionary/categories', { params: system ? { system } : {} })).data,
    staleTime: 5 * 60_000,
  });
}

function useInvalidateDictionary() {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ['dictionary'] });
    // The designer's code search and system availability read the dictionary too.
    queryClient.invalidateQueries({ queryKey: ['terminology-search'] });
    queryClient.invalidateQueries({ queryKey: ['terminology-systems'] });
  };
}

export function useCreateDictionaryEntry() {
  const invalidate = useInvalidateDictionary();
  return useMutation({
    mutationFn: async (input: DictionaryEntryInput) =>
      (await api.post<DictionaryEntry>('/api/dictionary', clean(input))).data,
    onSuccess: invalidate,
  });
}

export function useUpdateDictionaryEntry() {
  const invalidate = useInvalidateDictionary();
  return useMutation({
    mutationFn: async ({
      id,
      ...input
    }: { id: string } & Pick<DictionaryEntryInput, 'display' | 'synonyms' | 'category' | 'notes'>) =>
      (await api.patch<DictionaryEntry>(`/api/dictionary/${id}`, input)).data,
    onSuccess: invalidate,
  });
}

export function useSetDictionaryEntryStatus() {
  const invalidate = useInvalidateDictionary();
  return useMutation({
    mutationFn: async ({ id, retire }: { id: string; retire: boolean }) =>
      (await api.post<DictionaryEntry>(`/api/dictionary/${id}/${retire ? 'retire' : 'restore'}`)).data,
    onSuccess: invalidate,
  });
}
