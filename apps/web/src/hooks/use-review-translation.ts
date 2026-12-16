'use client';

/**
 * Review translation (ADR-007): the form's display strings in English so a
 * reviewer who cannot read the source language can check it. The source
 * schemas are never changed; the translation lives in the version's
 * `translations` bundle and is applied for display by form-core's
 * `localizeDefinition`.
 */

import { useMemo } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  detectScriptLanguage,
  collectTranslatableStrings,
  localizeDefinition,
  reviewTranslationStatus,
  type ReviewTranslationStatus,
} from '@openmedform/form-core';
import type { TranslationBundle } from '@openmedform/form-schema-types';
import api from '@/lib/api';

export const REVIEW_LANGUAGE = 'en';

export interface GenerateTranslationResult {
  version: number;
  sourceLanguage: string;
  translated: number;
  skipped?: 'same-language' | 'up-to-date';
}

export function useGenerateTranslation(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { force?: boolean } = {}) => {
      const { data } = await api.post<GenerateTranslationResult>(
        `/api/forms/${formId}/translations/generate`,
        { targetLanguage: REVIEW_LANGUAGE, ...(input.force ? { force: true } : {}) },
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
    },
  });
}

export function useUpdateTranslation(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { key: string; text: string | null }) => {
      const { data } = await api.patch(`/api/forms/${formId}/translations`, {
        ...input,
        targetLanguage: REVIEW_LANGUAGE,
      });
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
    },
  });
}

interface VersionLike {
  dataSchema?: unknown;
  uiSchema?: unknown;
  translations?: unknown;
}

function asBundle(value: unknown): TranslationBundle | undefined {
  const t = value as Partial<TranslationBundle> | undefined;
  return t && typeof t === 'object' && t.entries && typeof t.entries === 'object'
    ? (t as TranslationBundle)
    : undefined;
}

export interface ReviewTranslationView {
  /** The form's own language — from the text's script, else the bundle. */
  sourceLanguage: string;
  /** True when the form is not in the review language, so the feature applies. */
  applies: boolean;
  status: ReviewTranslationStatus;
  bundle?: TranslationBundle;
}

/**
 * Where a version stands: its source language, whether a review translation
 * is relevant at all, and how complete the current one is.
 */
export function useReviewTranslationView(version: VersionLike | undefined): ReviewTranslationView {
  return useMemo(() => {
    const definition = { dataSchema: version?.dataSchema, uiSchema: version?.uiSchema };
    const bundle = asBundle(version?.translations);
    const detected = detectScriptLanguage(collectTranslatableStrings(definition).map((s) => s.text));
    const sourceLanguage = detected ?? bundle?.defaultLanguage ?? REVIEW_LANGUAGE;
    const status = reviewTranslationStatus(
      definition,
      bundle ? { ...bundle, defaultLanguage: sourceLanguage } : undefined,
      REVIEW_LANGUAGE,
    );
    return { sourceLanguage, applies: sourceLanguage !== REVIEW_LANGUAGE, status, bundle };
  }, [version?.dataSchema, version?.uiSchema, version?.translations]);
}

/** The version's Data/UI schemas with the review translation applied. */
export function localizeVersion<T extends VersionLike>(version: T, sourceLanguage: string): T {
  const bundle = asBundle(version.translations);
  if (!bundle) return version;
  return localizeDefinition(version, { ...bundle, defaultLanguage: sourceLanguage }, REVIEW_LANGUAGE);
}

/** "Greek", "Arabic" — the language's name in English. */
export function languageLabel(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Ελληνικά", "العربية" — the language's name in itself. */
export function nativeLanguageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
    return name.charAt(0).toLocaleUpperCase(code) + name.slice(1);
  } catch {
    return code;
  }
}
