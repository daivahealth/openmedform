/**
 * Code-shape validation for dictionary entries (ADR-008). These check that a
 * code is WELL-FORMED for its system — check digits included — so a typo
 * cannot become a "standard" code. They do not prove the code exists; the
 * curated global set is verified against a terminology server at curation
 * time, and tenant entries are prefilled from the reference tables when the
 * code is there.
 */

export type DictionarySystemName = 'LOINC' | 'SNOMED' | 'ICD10' | 'LOCAL';

export const DICTIONARY_SYSTEM_URIS: Record<Exclude<DictionarySystemName, 'LOCAL'>, string> = {
  LOINC: 'http://loinc.org',
  SNOMED: 'http://snomed.info/sct',
  ICD10: 'http://hl7.org/fhir/sid/icd-10',
};

/**
 * LOINC's Mod 10 check digit, exactly as the LOINC Users' Guide specifies it:
 * odd positions from the right form a number that is doubled, even positions
 * are prefixed to it, and the digit sum is rounded up to the next ten.
 */
export function loincCheckDigit(body: string): number {
  const digits = body.split('').reverse();
  const odd = digits.filter((_, i) => i % 2 === 0).join('');
  const even = digits.filter((_, i) => i % 2 === 1).join('');
  const combined = even + String(Number(odd) * 2);
  const sum = combined.split('').reduce((acc, d) => acc + Number(d), 0);
  return (10 - (sum % 10)) % 10;
}

export function isValidLoinc(code: string): boolean {
  const match = /^(\d{1,7})-(\d)$/.exec(code);
  if (!match) return false;
  return loincCheckDigit(match[1]) === Number(match[2]);
}

// Verhoeff tables — SNOMED CT identifiers end in a Verhoeff check digit.
// P[k] is the base permutation P[1] applied k times (tested against real ids).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(num: string): boolean {
  let c = 0;
  const digits = num.split('').reverse();
  for (let i = 0; i < digits.length; i++) c = D[c][P[i % 8][Number(digits[i])]];
  return c === 0;
}

/**
 * A SNOMED CT CONCEPT id: 6–18 digits, Verhoeff-valid, and a concept
 * partition identifier ('00' international, '10' extension) in the two digits
 * before the check digit — so a description or relationship id is refused.
 */
export function isValidSctid(code: string): boolean {
  if (!/^[1-9]\d{5,17}$/.test(code)) return false;
  const partition = code.slice(-3, -1);
  if (partition !== '00' && partition !== '10') return false;
  return verhoeffValid(code);
}

/** ICD-10 / ICD-10-CM shape: letter, two alphanumerics, optional dot + 1–4. */
export function isValidIcd10(code: string): boolean {
  return /^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/.test(code);
}

/** A customer's own code: conservative token, no whitespace. */
export function isValidLocalCode(code: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:\-]{0,99}$/.test(code);
}

/** Normalizes then validates; returns the canonical code or an error message. */
export function normalizeCode(
  system: DictionarySystemName,
  raw: string,
): { code: string } | { error: string } {
  const code = raw.trim();
  switch (system) {
    case 'LOINC':
      return isValidLoinc(code)
        ? { code }
        : { error: `"${code}" is not a valid LOINC code (format 12345-6, check digit must match)` };
    case 'SNOMED':
      return isValidSctid(code)
        ? { code }
        : { error: `"${code}" is not a valid SNOMED CT concept id (Verhoeff check digit / concept partition)` };
    case 'ICD10': {
      const upper = code.toUpperCase();
      return isValidIcd10(upper)
        ? { code: upper }
        : { error: `"${code}" is not a valid ICD-10 code (e.g. E11 or E11.9)` };
    }
    case 'LOCAL':
      return isValidLocalCode(code)
        ? { code }
        : { error: 'Local codes are 1–100 characters: letters, digits, . _ : -' };
  }
}
