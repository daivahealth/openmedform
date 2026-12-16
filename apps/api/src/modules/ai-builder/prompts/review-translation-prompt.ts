/**
 * Review translation prompt (ADR-007).
 *
 * Translates a form's display strings — field labels, answer options, section
 * headings, help text — so a reviewer who cannot read the source language can
 * check the conversion and its terminology bindings. Only the strings are
 * sent, never the schema: the call is small, cheap, and cannot change the
 * form's structure, codes or scoring.
 *
 * Prompts live here rather than inline in service code, per the AI Builder
 * rules.
 */

export interface ReviewTranslationItem {
  /** Short id, echoed back as the key of the reply. */
  id: string;
  text: string;
  kind: string;
  context?: string;
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  el: 'Greek',
  ar: 'Arabic',
  hi: 'Hindi',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  tr: 'Turkish',
  ru: 'Russian',
  he: 'Hebrew',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  th: 'Thai',
  ml: 'Malayalam',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  bn: 'Bengali',
  gu: 'Gujarati',
  pa: 'Punjabi',
};

export function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

export function getReviewTranslationSystemPrompt(targetLanguage: string): string {
  const target = languageName(targetLanguage);
  return `You are a professional medical translator. You translate the display text of a clinical assessment form into ${target} so that a clinician who cannot read the original language can REVIEW the form: check every field, answer option and section came through correctly, and judge whether each field's terminology code (LOINC, SNOMED CT, ICD-10) matches what the field actually asks.

Translate faithfully, not freely:
- Keep the clinical meaning exact. Prefer the standard ${target} clinical term (e.g. "Σφύξεις" → "Pulse rate", "Κορεσμός O2" → "Oxygen saturation").
- Do not add, explain, expand or summarise. A short label stays a short label.
- Keep unchanged: abbreviations that are already international (SpO2, GCS, AVPU, BMI, mmHg), numbers, units, ranges, codes, symbols, and placeholders such as {n} and {s}.
- If a string is already in ${target}, return it unchanged.
- "context" says what the string is (an answer option of a named field, a section heading, help text); use it to choose the right sense, but translate only "text".

Also identify the language the strings are written in, as an ISO 639-1 code.

Reply with JSON and nothing else:
{ "sourceLanguage": "<ISO 639-1 code>", "translations": { "<id>": "<${target} text>", ... } }

Include every id you were given.`;
}

export function buildReviewTranslationUserPrompt(
  items: ReviewTranslationItem[],
  sourceLanguageHint?: string,
): string {
  return (
    (sourceLanguageHint
      ? `The form is believed to be in ${languageName(sourceLanguageHint)} (${sourceLanguageHint}).\n\n`
      : '') +
    'Strings to translate:\n' +
    JSON.stringify(
      items.map((i) => ({ id: i.id, text: i.text, kind: i.kind, ...(i.context ? { context: i.context } : {}) })),
    )
  );
}
