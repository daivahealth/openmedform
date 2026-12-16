/**
 * Shared query tokenizer for terminology search — the local LOINC/ICD-10
 * tables and the data dictionary rank with the same tokens, so a label finds
 * the same thing wherever it is searched.
 */

/** Lowercased word tokens, stopwords and unit noise dropped. */
const STOPWORDS = new Set([
  'the', 'of', 'in', 'on', 'a', 'an', 'and', 'or', 'for', 'to', 'by', 'with',
  'please', 'specify', 'other', 'others', 'value', 'level', 'score',
]);

export function tokenize(text: string): string[] {
  return (
    text
      // Split camelCase first, so a schema property key that arrives instead
      // of a human title ("heartRate") still searches as "heart rate" (#156).
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/[^a-z0-9%/]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
      .slice(0, 8)
  );
}
