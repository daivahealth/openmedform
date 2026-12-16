import { describe, expect, it, vi } from 'vitest';

import { TerminologyService } from './terminology.service';
import { CodingSuggestService } from './coding-suggest.service';
import type { DictionaryCandidate } from '../dictionary/dictionary.service';

const TENANT = '20000000-0000-0000-0000-000000000002';
const FORM_ID = '30000000-0000-0000-0000-000000000003';

type Entry = DictionaryCandidate & { system: 'LOINC' | 'SNOMED' };

/** A dictionary stub: exact label lookups per system, like a tiny curated set. */
const ENTRIES: Record<string, Entry[]> = {
  'heart rate': [{ system: 'LOINC', code: '8867-4', display: 'Heart rate', origin: 'global', match: 'exact' }],
  diabetes: [
    { system: 'SNOMED', code: '73211009', display: 'Diabetes mellitus', origin: 'global', match: 'strong' },
    { system: 'LOINC', code: '33248-6', display: 'Diabetes status', origin: 'global', match: 'strong' },
  ],
  yes: [{ system: 'SNOMED', code: '373066001', display: 'Yes', origin: 'global', match: 'exact' }],
  no: [
    { system: 'SNOMED', code: '373067005', display: 'No', origin: 'global', match: 'exact' },
    { system: 'SNOMED', code: '716186003', display: 'No known allergy', origin: 'global', match: 'strong' },
  ],
  pain: [{ system: 'LOINC', code: '72514-3', display: 'Pain severity', origin: 'global', match: 'partial' }],
};

function lookup(system: 'LOINC' | 'SNOMED', query: string) {
  return (ENTRIES[query.trim().toLowerCase()] ?? [])
    .filter((e) => e.system === system)
    .map(({ system: _s, ...c }) => c);
}

function dictionary(snomedRows = 3) {
  const count = { global: 3, tenant: 0 };
  return {
    summary: vi.fn().mockResolvedValue({
      LOINC: count,
      SNOMED: { global: snomedRows, tenant: 0 },
      ICD10: { global: 0, tenant: 0 },
      LOCAL: { global: 0, tenant: 0 },
    }),
    searchCandidates: vi.fn(async (_t: string, system: 'LOINC' | 'SNOMED', q: string) => lookup(system, q)),
    loadIndex: vi.fn(async (_t: string, system: 'LOINC' | 'SNOMED') => ({
      search: (q: string) => lookup(system, q),
    })),
  };
}

const DATA_SCHEMA = {
  type: 'object',
  properties: {
    hr: { type: 'integer', title: 'ഹൃദയമിടിപ്പ്' },
    diabetic: { type: 'string', title: 'Diabetes', enum: ['Y', 'N'] },
    flag: { type: 'boolean', title: 'Diabetes' },
    pain: { type: 'integer', title: 'Pain' },
  },
};
const UI_SCHEMA = {
  layout: {
    type: 'VerticalLayout',
    elements: [
      { type: 'Control', scope: '#/properties/hr' },
      {
        type: 'Control',
        scope: '#/properties/diabetic',
        options: { omf: { optionLabels: { Y: 'Yes', N: 'No' } } },
      },
      { type: 'Control', scope: '#/properties/flag' },
      { type: 'Control', scope: '#/properties/pain' },
    ],
  },
};
const TRANSLATIONS = { entries: { 'data:/properties/hr/title': { en: 'Heart rate' } } };

function harness(opts: { modelResponses?: string[]; snomedRows?: number; uiSchema?: unknown } = {}) {
  const version = {
    id: 'v1',
    version: 1,
    publishedAt: null,
    uiSchema: opts.uiSchema ?? UI_SCHEMA,
    dataSchema: DATA_SCHEMA,
    translations: TRANSLATIONS,
  };
  const writes: Array<Record<string, unknown>> = [];
  const prisma = {
    loincCode: {
      count: vi.fn().mockResolvedValue(0),
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    icd10Code: { count: vi.fn().mockResolvedValue(0) },
    tenant: { findUnique: vi.fn().mockResolvedValue({ settings: {} }) },
    form: { findFirst: vi.fn().mockResolvedValue({ id: FORM_ID, versions: [version] }) },
    formVersion: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        writes.push(data);
        return { id: 'v1' };
      }),
    },
  };
  const dict = dictionary(opts.snomedRows);
  const config = { get: vi.fn().mockReturnValue(undefined) };
  const terminology = new TerminologyService(prisma as never, config as never, dict as never);
  const responses = [...(opts.modelResponses ?? [JSON.stringify({ selections: [] })])];
  const generate = vi.fn(async () => responses.shift() ?? JSON.stringify({ selections: [] }));
  const provider = { name: 'p', generate };
  const svc = new CodingSuggestService(
    prisma as never,
    { record: vi.fn() } as never,
    { getProvidersForTenant: vi.fn().mockResolvedValue({}), getProvider: vi.fn().mockReturnValue(provider) } as never,
    { meter: vi.fn().mockReturnValue(provider) } as never,
    terminology,
    dict as never,
  );
  return { svc, generate, writes };
}

describe('CodingSuggestService.candidatesForForm — inline suggestions (no AI)', () => {
  it('suggests exact/strong dictionary matches, searching with the English review label', async () => {
    const { svc, generate } = harness();
    const { items } = await svc.candidatesForForm(TENANT, FORM_ID);
    const at = (scope: string, optionCode?: string) =>
      items.find((i) => i.scope === `#/properties/${scope}` && i.optionCode === optionCode);

    // Malayalam label, found through its English review translation.
    expect(at('hr')?.candidates[0]).toMatchObject({ system: 'loinc', code: '8867-4', match: 'exact' });
    // A yes/no box names a condition: SNOMED first.
    expect(at('flag')?.candidates.map((c) => c.system)).toEqual(['snomed', 'loinc']);
    // A question with answers: LOINC question first.
    expect(at('diabetic')?.candidates[0].system).toBe('loinc');
    // Answer options are SNOMED answer concepts.
    expect(at('diabetic', 'Y')?.candidates[0]).toMatchObject({ code: '373066001' });
    // With an exact match, near-misses are not offered ("No" is not "No known allergy").
    expect(at('diabetic', 'N')?.candidates.map((c) => c.code)).toEqual(['373067005']);
    // A partial word match is a search result, never a suggestion.
    expect(at('pain')).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
  });

  it('offers no SNOMED when the tenant has none available', async () => {
    const { svc } = harness({ snomedRows: 0 });
    const { items } = await svc.candidatesForForm(TENANT, FORM_ID);
    expect(items.flatMap((i) => i.candidates).every((c) => c.system === 'loinc')).toBe(true);
  });
});

describe('CodingSuggestService.suggestForForm — systems, scope and batching', () => {
  it('lets the model pick SNOMED for a yes/no condition and writes the SNOMED system', async () => {
    const { svc, generate, writes } = harness({
      modelResponses: [
        JSON.stringify({
          selections: [{ key: '#/properties/flag', system: 'SNOMED', code: '73211009', confidence: 0.9 }],
        }),
      ],
    });
    const result = await svc.suggestForForm(TENANT, FORM_ID, { scope: '#/properties/flag' });
    expect(result).toMatchObject({ suggested: 1, considered: 1 });
    const prompt = String((generate.mock.calls[0] as unknown[])[0]);
    expect(prompt).toContain('"fieldType": "boolean"');
    expect(prompt).toContain('"system": "SNOMED"');
    expect(prompt).not.toContain('#/properties/hr');
    expect(JSON.stringify(writes[0])).toContain('"system":"http://snomed.info/sct","code":"73211009"');
  });

  it('shows the model the English label alongside the original', async () => {
    const { svc, generate } = harness();
    await svc.suggestForForm(TENANT, FORM_ID, { scope: '#/properties/hr' });
    expect(String((generate.mock.calls[0] as unknown[])[0])).toContain('Heart rate (original: ഹൃദയമിടിപ്പ്)');
  });

  it('splits a large form into batches instead of silently cutting it', async () => {
    const elements = Array.from({ length: 85 }, (_, i) => ({
      type: 'Control',
      scope: '#/properties/hr',
      label: 'Heart rate',
    }));
    const { svc, generate } = harness({ uiSchema: { layout: { type: 'VerticalLayout', elements } } });
    const result = await svc.suggestForForm(TENANT, FORM_ID);
    expect(result.considered).toBe(85);
    expect(generate).toHaveBeenCalledTimes(3);
  });
});
