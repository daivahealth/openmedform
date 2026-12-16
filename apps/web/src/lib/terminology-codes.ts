/**
 * Client-side shape checks for a code typed by hand in the Dictionary panel —
 * the same rules the API's dictionary-codes.ts enforces (LOINC Mod 10 check
 * digit, SNOMED CT Verhoeff check digit + concept partition, ICD-10 pattern),
 * so a typo is caught before it is bound to clinical data.
 */

export const SYSTEM_URI = {
  loinc: 'http://loinc.org',
  snomed: 'http://snomed.info/sct',
  icd10: 'http://hl7.org/fhir/sid/icd-10',
} as const;

export type SystemKey = keyof typeof SYSTEM_URI;

export const SYSTEM_LABEL: Record<SystemKey, string> = {
  loinc: 'LOINC',
  snomed: 'SNOMED CT',
  icd10: 'ICD-10',
};

export function systemKeyOf(uri: string): SystemKey | undefined {
  return (Object.keys(SYSTEM_URI) as SystemKey[]).find((k) => SYSTEM_URI[k] === uri);
}

/** LOINC Mod 10, as the LOINC user guide specifies (identical to the API's). */
function loincCheckDigit(body: string): number {
  const digits = body.split('').reverse();
  const odd = digits.filter((_, i) => i % 2 === 0).join('');
  const even = digits.filter((_, i) => i % 2 === 1).join('');
  const combined = even + String(Number(odd) * 2);
  const sum = combined.split('').reduce((acc, d) => acc + Number(d), 0);
  return (10 - (sum % 10)) % 10;
}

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

function verhoeffValid(num: string): boolean {
  let c = 0;
  num
    .split('')
    .reverse()
    .forEach((d, i) => {
      c = D[c][P[i % 8][Number(d)]];
    });
  return c === 0;
}

/** A problem with a hand-typed code, or null when it is well-formed. */
export function codeProblem(system: SystemKey, raw: string): string | null {
  const code = raw.trim();
  if (!code) return null;
  if (system === 'loinc') {
    const m = /^(\d{1,7})-(\d)$/.exec(code);
    if (!m) return 'A LOINC code looks like 8867-4 (digits, a dash, one check digit).';
    return loincCheckDigit(m[1]) === Number(m[2])
      ? null
      : `Check digit does not match — did you mean ${m[1]}-${loincCheckDigit(m[1])}?`;
  }
  if (system === 'snomed') {
    if (!/^[1-9]\d{5,17}$/.test(code)) return 'A SNOMED CT concept id is 6–18 digits, no leading zero.';
    const partition = code.slice(-3, -1);
    if (partition !== '00' && partition !== '10') return 'That is not a concept id (it may be a description id).';
    return verhoeffValid(code) ? null : 'Check digit does not match — likely a typo.';
  }
  return /^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/.test(code.toUpperCase()) ? null : 'An ICD-10 code looks like E11 or E11.9.';
}
