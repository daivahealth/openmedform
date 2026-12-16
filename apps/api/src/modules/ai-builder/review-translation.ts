/**
 * Review translation for the API (ADR-007).
 *
 * Mirrors @openmedform/form-core's `i18n/review-translation.ts`, reimplemented
 * here because the NestJS (CommonJS) backend cannot cleanly consume that ESM
 * package — the same reason the scoring, validation and observation services
 * are self-contained. `review-translation.test.ts` runs BOTH implementations
 * over the same fixtures and fails if they ever disagree. Change form-core
 * first, then port here; never the reverse.
 *
 * `localizeDefinition` is not ported: localizing for display is a client
 * concern; the server only collects, merges and checks staleness.
 */

// --- contracts (structural copies of @openmedform/form-schema-types) ---------

export type LanguageCode = string;
export type TranslationEntry = Record<LanguageCode, string>;
export interface TranslationBundle {
  defaultLanguage: LanguageCode;
  languages: LanguageCode[];
  entries: Record<string, TranslationEntry>;
}

/** What kind of string a translatable item is — shown to the translator as context. */
export type TranslatableKind = 'title' | 'description' | 'option' | 'label' | 'text';

export interface TranslatableString {
  /** Bundle key: `data:<pointer>` or `ui:<pointer>`. */
  key: string;
  /** The current source-language text at that pointer. */
  text: string;
  kind: TranslatableKind;
  /**
   * A short hint for the translator — the field an option belongs to, or the
   * property key — so "Ναι" under "Αλλεργίες" is translated in context.
   */
  context?: string;
}

/** The slice of a form definition this module reads. */
export interface TranslatableDefinition {
  dataSchema?: unknown;
  uiSchema?: unknown;
}

export const DATA_KEY_PREFIX = 'data:';
export const UI_KEY_PREFIX = 'ui:';

/** True for the pointer-keyed entries this module owns. */
export function isReviewTranslationKey(key: string): boolean {
  return key.startsWith(DATA_KEY_PREFIX) || key.startsWith(UI_KEY_PREFIX);
}

/** Data-schema keys whose string value is display text. */
const DATA_TEXT_KEYS = new Set(['title', 'description']);
/** Data-schema subtrees that hold values or validation, never display text. */
const DATA_SKIP_KEYS = new Set(['const', 'enum', 'default', 'examples', 'required', '$ref', '$id', '$schema', '$comment', 'pattern', 'format']);

/** UI-schema keys whose string value is display text. */
const UI_TEXT_KEYS = new Set([
  'label',
  'text',
  'title',
  'description',
  'placeholder',
  'instanceLabel',
  'addLabel',
  'countLabel',
  'emptyLabel',
  'removeConfirm',
]);
/**
 * UI subtrees that are not display text: rule conditions (they carry schema
 * consts), terminology bindings (their `display` is the code system's own
 * official text and must stay verbatim), history and units.
 */
const UI_SKIP_KEYS = new Set(['scope', 'rule', 'coding', 'optionCoding', 'history', 'unit', 'type', 'path', 'key']);

const HAS_LETTER = /\p{L}/u;

function encodeSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isTranslatableText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && HAS_LETTER.test(value);
}

function uiLayoutOf(uiSchema: unknown): unknown {
  return isObject(uiSchema) && 'layout' in uiSchema ? uiSchema.layout : uiSchema;
}

function collectData(schema: unknown, out: TranslatableString[]): void {
  const walk = (node: unknown, pointer: string, propertyName: string | undefined, fieldTitle: string | undefined) => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${pointer}/${i}`, propertyName, fieldTitle));
      return;
    }
    if (!isObject(node)) return;

    const ownTitle = typeof node.title === 'string' ? node.title : undefined;
    // An entry of oneOf/anyOf is an answer option of the enclosing field.
    const isOption = /\/(oneOf|anyOf)\/\d+$/.test(pointer) && 'const' in node;

    for (const [key, value] of Object.entries(node)) {
      if (DATA_SKIP_KEYS.has(key)) continue;
      const childPointer = `${pointer}/${encodeSegment(key)}`;
      if (DATA_TEXT_KEYS.has(key) && isTranslatableText(value)) {
        out.push({
          key: `${DATA_KEY_PREFIX}${childPointer}`,
          text: value,
          kind: isOption && key === 'title' ? 'option' : (key as 'title' | 'description'),
          ...(isOption
            ? fieldTitle || propertyName
              ? { context: `answer option of "${fieldTitle ?? propertyName}"` }
              : {}
            : key === 'description'
              ? ownTitle
                ? { context: `help text of "${ownTitle}"` }
                : {}
              : propertyName
                ? { context: `field "${propertyName}"` }
                : {}),
        });
        continue;
      }
      if (key === 'properties' && isObject(value)) {
        for (const [prop, child] of Object.entries(value)) {
          walk(child, `${childPointer}/${encodeSegment(prop)}`, prop, undefined);
        }
        continue;
      }
      if (typeof value === 'object' && value !== null) {
        // oneOf/anyOf/items/allOf… inherit the current field as context.
        walk(value, childPointer, propertyName, ownTitle ?? fieldTitle);
      }
    }
  };
  walk(schema, '', undefined, undefined);
}

function collectUi(layout: unknown, out: TranslatableString[]): void {
  const walk = (node: unknown, pointer: string, elementType: string | undefined, inOptionLabels: boolean) => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${pointer}/${i}`, elementType, false));
      return;
    }
    if (!isObject(node)) return;
    const type = typeof node.type === 'string' ? node.type : elementType;

    for (const [key, value] of Object.entries(node)) {
      const childPointer = `${pointer}/${encodeSegment(key)}`;
      if (inOptionLabels) {
        if (isTranslatableText(value)) {
          out.push({ key: `${UI_KEY_PREFIX}${childPointer}`, text: value, kind: 'option', context: `option ${key}` });
        }
        continue;
      }
      if (UI_SKIP_KEYS.has(key)) continue;
      if (key === 'optionLabels' && isObject(value)) {
        walk(value, childPointer, type, true);
        continue;
      }
      if (UI_TEXT_KEYS.has(key) && isTranslatableText(value)) {
        out.push({
          key: `${UI_KEY_PREFIX}${childPointer}`,
          text: value,
          kind: key === 'text' ? 'text' : 'label',
          ...(type ? { context: `${type} ${key}` } : {}),
        });
        continue;
      }
      if (typeof value === 'object' && value !== null) walk(value, childPointer, type, false);
    }
  };
  walk(layout, '', undefined, false);
}

/**
 * Every human-readable string of a definition, in document order, each with
 * its pointer key. Codes, rules, bindings and units are never included.
 */
export function collectTranslatableStrings(definition: TranslatableDefinition): TranslatableString[] {
  const out: TranslatableString[] = [];
  collectData(definition.dataSchema, out);
  collectUi(uiLayoutOf(definition.uiSchema), out);
  return out;
}

export interface ReviewTranslationStatus {
  /** The form's own language — the bundle's `defaultLanguage`. */
  sourceLanguage: LanguageCode;
  language: LanguageCode;
  /** Every translatable string the definition has now. */
  total: number;
  /** Strings with a current translation. */
  translated: number;
  /** No translation yet. */
  missing: TranslatableString[];
  /** Translated, but the source text has changed since (e.g. after a refine). */
  stale: TranslatableString[];
}

/** A translation is current when it was made from the text the form has now. */
function currentTranslation(
  entry: TranslationEntry | undefined,
  item: TranslatableString,
  sourceLanguage: LanguageCode,
  language: LanguageCode,
): string | undefined {
  const translated = entry?.[language];
  if (typeof translated !== 'string' || !translated.trim()) return undefined;
  return entry?.[sourceLanguage] === item.text ? translated : undefined;
}

/** How complete the translation into `language` is, and what needs (re)translating. */
export function reviewTranslationStatus(
  definition: TranslatableDefinition,
  bundle: TranslationBundle | undefined,
  language: LanguageCode = 'en',
): ReviewTranslationStatus {
  const sourceLanguage = bundle?.defaultLanguage ?? 'en';
  const items = collectTranslatableStrings(definition);
  const missing: TranslatableString[] = [];
  const stale: TranslatableString[] = [];
  let translated = 0;
  for (const item of items) {
    const entry = bundle?.entries?.[item.key];
    if (currentTranslation(entry, item, sourceLanguage, language) !== undefined) translated++;
    else if (typeof entry?.[language] === 'string' && entry[language].trim()) stale.push(item);
    else missing.push(item);
  }
  return { sourceLanguage, language, total: items.length, translated, missing, stale };
}

/**
 * Merge translated strings into a bundle. Each entry stores the source text it
 * was made from beside the translation, which is what staleness is measured
 * against. Entries for pointers that no longer exist in the definition are
 * dropped, so the bundle does not accumulate dead keys across refines;
 * non-pointer (hand-authored) entries are left alone.
 */
export function mergeReviewTranslations(
  definition: TranslatableDefinition,
  bundle: TranslationBundle | undefined,
  sourceLanguage: LanguageCode,
  language: LanguageCode,
  translations: Record<string, string>,
): TranslationBundle {
  const items = collectTranslatableStrings(definition);
  const live = new Map(items.map((item) => [item.key, item]));
  const entries: Record<string, TranslationEntry> = {};

  for (const [key, entry] of Object.entries(bundle?.entries ?? {})) {
    if (!isReviewTranslationKey(key) || live.has(key)) entries[key] = { ...entry };
  }
  for (const [key, value] of Object.entries(translations)) {
    const item = live.get(key);
    if (!item || typeof value !== 'string' || !value.trim()) continue;
    entries[key] = { ...(entries[key] ?? {}), [sourceLanguage]: item.text, [language]: value.trim() };
  }

  const languages = Array.from(new Set([sourceLanguage, ...(bundle?.languages ?? []), language]));
  return { defaultLanguage: sourceLanguage, languages, entries };
}

/**
 * The pointer-keyed review entries of a bundle, removed. Used to keep the
 * (potentially large) review translation out of AI refine prompts; it is
 * carried over separately and re-synced afterwards.
 */
export function withoutReviewTranslations(bundle: TranslationBundle | undefined): TranslationBundle | undefined {
  if (!bundle?.entries) return bundle;
  const entries: Record<string, TranslationEntry> = {};
  for (const [key, entry] of Object.entries(bundle.entries)) {
    if (!isReviewTranslationKey(key)) entries[key] = entry;
  }
  return { ...bundle, entries };
}

/** The review entries of `from` laid over `onto` (which wins for non-review keys). */
export function carryReviewTranslations(
  onto: TranslationBundle | undefined,
  from: TranslationBundle | undefined,
): TranslationBundle {
  const base: TranslationBundle = onto?.entries
    ? onto
    : { defaultLanguage: from?.defaultLanguage ?? 'en', languages: from?.languages ?? ['en'], entries: {} };
  const entries: Record<string, TranslationEntry> = { ...base.entries };
  for (const [key, entry] of Object.entries(from?.entries ?? {})) {
    if (isReviewTranslationKey(key)) entries[key] = entry;
  }
  const hasReview = Object.keys(entries).some(isReviewTranslationKey);
  return {
    // A review translation is anchored to the source language it was made from;
    // a refine that echoes 'en' back by default must not silently relabel it.
    defaultLanguage: hasReview && from?.defaultLanguage ? from.defaultLanguage : base.defaultLanguage,
    languages: Array.from(new Set([...(base.languages ?? []), ...(hasReview ? from?.languages ?? [] : [])])),
    entries,
  };
}

/** Unicode scripts whose language is unambiguous enough to infer from text alone. */
const SCRIPT_LANGUAGES: Array<[RegExp, LanguageCode]> = [
  [/\p{Script=Greek}/u, 'el'],
  [/\p{Script=Arabic}/u, 'ar'],
  [/\p{Script=Hebrew}/u, 'he'],
  [/\p{Script=Cyrillic}/u, 'ru'],
  [/\p{Script=Devanagari}/u, 'hi'],
  [/\p{Script=Bengali}/u, 'bn'],
  [/\p{Script=Tamil}/u, 'ta'],
  [/\p{Script=Telugu}/u, 'te'],
  [/\p{Script=Kannada}/u, 'kn'],
  [/\p{Script=Malayalam}/u, 'ml'],
  [/\p{Script=Gujarati}/u, 'gu'],
  [/\p{Script=Gurmukhi}/u, 'pa'],
  [/\p{Script=Thai}/u, 'th'],
  [/\p{Script=Hangul}/u, 'ko'],
  [/[\p{Script=Hiragana}\p{Script=Katakana}]/u, 'ja'],
  [/\p{Script=Han}/u, 'zh'],
];

/**
 * Best-effort source language from the script most strings are written in.
 * Returns undefined for Latin-script text (English, German, French… cannot be
 * told apart this way) or when no non-Latin script is in the majority.
 */
export function detectScriptLanguage(texts: string[]): LanguageCode | undefined {
  const counts = new Map<LanguageCode, number>();
  let considered = 0;
  for (const text of texts) {
    if (!HAS_LETTER.test(text)) continue;
    considered++;
    for (const [pattern, language] of SCRIPT_LANGUAGES) {
      if (pattern.test(text)) {
        counts.set(language, (counts.get(language) ?? 0) + 1);
        break;
      }
    }
  }
  let best: [LanguageCode, number] | undefined;
  for (const entry of counts) if (!best || entry[1] > best[1]) best = entry;
  return best && considered > 0 && best[1] / considered >= 0.3 ? best[0] : undefined;
}
