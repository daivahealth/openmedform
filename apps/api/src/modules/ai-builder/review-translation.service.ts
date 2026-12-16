import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { AiUsageService } from './ai-usage.service';
import { ProviderRegistry } from './providers/provider-registry';
import type { LlmProvider, TokenUsage } from './providers/llm-provider.interface';
import {
  buildReviewTranslationUserPrompt,
  getReviewTranslationSystemPrompt,
  type ReviewTranslationItem,
} from './prompts/review-translation-prompt';
import {
  collectTranslatableStrings,
  detectScriptLanguage,
  mergeReviewTranslations,
  reviewTranslationStatus,
  type TranslatableDefinition,
  type TranslatableString,
  type TranslationBundle,
} from './review-translation';

/** Unique strings per LLM call — keeps each reply well inside the output budget. */
const CHUNK_SIZE = 150;
const MAX_TOKENS = 8192;

export interface ReviewTranslationRequest {
  tenantId: string;
  userId?: string | null;
  /** The form being translated, when it exists already (usage attribution). */
  formId?: string | null;
  /** Create flows: collect usage row ids to attribute once the form exists. */
  collectRowIds?: bigint[];
  providerName?: string;
  /** Usage operation label, e.g. 'designer.translate'. */
  operation: string;
  definition: TranslatableDefinition;
  bundle: unknown;
  targetLanguage?: string;
  /** Re-translate every string, not just the missing and stale ones. */
  force?: boolean;
}

export interface ReviewTranslationResult {
  bundle: TranslationBundle;
  sourceLanguage: string;
  targetLanguage: string;
  /** Strings sent for translation (before de-duplication). */
  requested: number;
  /** Strings that came back translated and were stored. */
  translated: number;
  /** Why no AI call was needed. */
  skipped?: 'same-language' | 'up-to-date';
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Generates the English (or other target-language) review translation of a
 * form's display strings — see ADR-007. Shared by conversion (runs it right
 * after a non-English form is generated) and the designer (button, refine
 * re-sync).
 *
 * The source-language schemas are never modified: the result is a
 * TranslationBundle that only ever adds display text.
 */
@Injectable()
export class ReviewTranslationService {
  private readonly logger = new Logger(ReviewTranslationService.name);

  constructor(
    private readonly providerRegistry: ProviderRegistry,
    private readonly aiUsage: AiUsageService,
  ) {}

  /** A stored bundle, coerced into shape. */
  static normalizeBundle(value: unknown): TranslationBundle {
    const t = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    return {
      defaultLanguage: typeof t.defaultLanguage === 'string' && t.defaultLanguage ? t.defaultLanguage : 'en',
      languages: Array.isArray(t.languages) ? (t.languages.filter((l) => typeof l === 'string') as string[]) : ['en'],
      entries:
        t.entries && typeof t.entries === 'object' && !Array.isArray(t.entries)
          ? (t.entries as TranslationBundle['entries'])
          : {},
    };
  }

  /**
   * The form's source language, from the strongest evidence available: the
   * script the strings are written in (Greek, Arabic, Devanagari… are
   * unambiguous), else the bundle's declared default when it is not the
   * target. Undefined means "ask the model" (Latin-script text).
   */
  static inferSourceLanguage(
    definition: TranslatableDefinition,
    bundle: TranslationBundle,
    targetLanguage: string,
  ): string | undefined {
    const detected = detectScriptLanguage(collectTranslatableStrings(definition).map((s) => s.text));
    if (detected) return detected;
    return bundle.defaultLanguage !== targetLanguage ? bundle.defaultLanguage : undefined;
  }

  async translate(request: ReviewTranslationRequest): Promise<ReviewTranslationResult> {
    const targetLanguage = request.targetLanguage ?? 'en';
    const bundle = ReviewTranslationService.normalizeBundle(request.bundle);
    let sourceLanguage = ReviewTranslationService.inferSourceLanguage(request.definition, bundle, targetLanguage);

    const empty = { inputTokens: 0, outputTokens: 0 };
    if (sourceLanguage === targetLanguage) {
      return { bundle, sourceLanguage, targetLanguage, requested: 0, translated: 0, skipped: 'same-language', ...empty };
    }

    // Staleness is measured against the source text stored under the SOURCE
    // language, so evaluate with the source we now believe in.
    const status = reviewTranslationStatus(
      request.definition,
      { ...bundle, defaultLanguage: sourceLanguage ?? bundle.defaultLanguage },
      targetLanguage,
    );
    const todo: TranslatableString[] = request.force
      ? collectTranslatableStrings(request.definition)
      : [...status.missing, ...status.stale];
    if (todo.length === 0) {
      return {
        bundle,
        sourceLanguage: sourceLanguage ?? bundle.defaultLanguage,
        targetLanguage,
        requested: 0,
        translated: 0,
        skipped: 'up-to-date',
        ...empty,
      };
    }

    const providerSet = await this.providerRegistry.getProvidersForTenant(request.tenantId);
    const baseProvider = this.providerRegistry.getProvider(providerSet, request.providerName);
    if (!baseProvider) throw new BadRequestException('No AI providers are configured');
    const provider = this.aiUsage.meter(baseProvider, {
      tenantId: request.tenantId,
      userId: request.userId ?? null,
      operation: request.operation,
      formId: request.formId ?? null,
      collectRowIds: request.collectRowIds,
    });

    // De-duplicate: "Ναι"/"Όχι" appear dozens of times on a long form.
    const unique = new Map<string, ReviewTranslationItem>();
    for (const item of todo) {
      if (!unique.has(item.text)) {
        unique.set(item.text, { id: String(unique.size + 1), text: item.text, kind: item.kind, context: item.context });
      }
    }
    const items = [...unique.values()];

    const usage = { inputTokens: 0, outputTokens: 0, model: undefined as string | undefined };
    const onUsage = (u: TokenUsage) => {
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.model = u.model;
    };

    const byId = new Map<string, string>();
    for (let start = 0; start < items.length; start += CHUNK_SIZE) {
      const chunk = items.slice(start, start + CHUNK_SIZE);
      const reply = await this.translateChunk(provider, chunk, targetLanguage, sourceLanguage, onUsage);
      if (!sourceLanguage) {
        // Latin-script form with no declared language: the first reply decides.
        sourceLanguage = reply.sourceLanguage ?? bundle.defaultLanguage;
        if (sourceLanguage === targetLanguage) {
          return {
            bundle,
            sourceLanguage,
            targetLanguage,
            requested: todo.length,
            translated: 0,
            skipped: 'same-language',
            provider: provider.name,
            model: usage.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          };
        }
      }
      for (const [id, text] of Object.entries(reply.translations)) byId.set(id, text);
    }

    const textToTranslation = new Map<string, string>();
    for (const item of items) {
      const t = byId.get(item.id);
      if (t) textToTranslation.set(item.text, t);
    }
    const translations: Record<string, string> = {};
    for (const item of todo) {
      const t = textToTranslation.get(item.text);
      if (t) translations[item.key] = t;
    }

    const resolvedSource = sourceLanguage ?? bundle.defaultLanguage;
    const merged = mergeReviewTranslations(
      request.definition,
      // Entries recorded before the source was known carry the source text
      // under the old default; re-anchoring here keeps them comparable.
      { ...bundle, defaultLanguage: resolvedSource },
      resolvedSource,
      targetLanguage,
      translations,
    );

    const missed = todo.length - Object.keys(translations).length;
    if (missed > 0) {
      this.logger.warn(`Review translation left ${missed} of ${todo.length} string(s) untranslated`);
    }

    return {
      bundle: merged,
      sourceLanguage: resolvedSource,
      targetLanguage,
      requested: todo.length,
      translated: Object.keys(translations).length,
      provider: provider.name,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    };
  }

  private async translateChunk(
    provider: LlmProvider,
    chunk: ReviewTranslationItem[],
    targetLanguage: string,
    sourceLanguage: string | undefined,
    onUsage: (u: TokenUsage) => void,
  ): Promise<{ sourceLanguage?: string; translations: Record<string, string> }> {
    const raw = await provider.generate(
      buildReviewTranslationUserPrompt(chunk, sourceLanguage),
      getReviewTranslationSystemPrompt(targetLanguage),
      { temperature: 0, maxTokens: MAX_TOKENS, jsonMode: true, reasoningEffort: 'low', onUsage },
    );
    return parseReviewTranslationReply(raw, new Set(chunk.map((c) => c.id)));
  }
}

/** Parse the model's reply, keeping only string translations for ids we sent. */
export function parseReviewTranslationReply(
  raw: string,
  ids: Set<string>,
): { sourceLanguage?: string; translations: Record<string, string> } {
  const cleaned = raw
    .replace(/```(?:json|JSON)?\s*/g, '')
    .replace(/```\s*$/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new BadRequestException('The AI translation reply was not valid JSON. Nothing was changed; please try again.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new BadRequestException('The AI translation reply was not valid JSON. Nothing was changed; please try again.');
  }
  const obj = (parsed ?? {}) as { sourceLanguage?: unknown; translations?: unknown };
  const translations: Record<string, string> = {};
  if (obj.translations && typeof obj.translations === 'object' && !Array.isArray(obj.translations)) {
    for (const [id, value] of Object.entries(obj.translations as Record<string, unknown>)) {
      if (ids.has(id) && typeof value === 'string' && value.trim()) translations[id] = value.trim();
    }
  }
  const sourceLanguage =
    typeof obj.sourceLanguage === 'string' && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(obj.sourceLanguage.trim())
      ? obj.sourceLanguage.trim().slice(0, 2).toLowerCase()
      : undefined;
  return { sourceLanguage, translations };
}
