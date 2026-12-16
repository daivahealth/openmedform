import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  isValidIcd10,
  isValidLoinc,
  isValidSctid,
  loincCheckDigit,
  normalizeCode,
} from './dictionary-codes';
import { DictionaryService } from './dictionary.service';
import { TerminologyService } from '../terminology/terminology.service';
import { tokenize } from '../terminology/search-text';

const TENANT_A = '10000000-0000-0000-0000-00000000000a';
const TENANT_B = '10000000-0000-0000-0000-00000000000b';

const designer = { userId: 'u-1', tenantId: TENANT_A, email: 'd@a', role: 'FORM_DESIGNER' };
const viewer = { userId: 'u-2', tenantId: TENANT_A, email: 'v@a', role: 'VIEWER' };
const superAdmin = { userId: 'u-3', tenantId: TENANT_A, email: 's@a', role: 'SUPER_ADMIN' };

describe('dictionary code validation', () => {
  it('computes the LOINC Mod 10 check digit as the LOINC guide specifies', () => {
    expect(loincCheckDigit('8867')).toBe(4);
    expect(loincCheckDigit('12345')).toBe(5);
    expect(isValidLoinc('8867-4')).toBe(true);
    expect(isValidLoinc('2345-7')).toBe(true);
    expect(isValidLoinc('59408-5')).toBe(true);
    expect(isValidLoinc('8867-5')).toBe(false);
    expect(isValidLoinc('8867')).toBe(false);
  });

  it('accepts real SNOMED concept ids and rejects typos and non-concept ids', () => {
    for (const id of ['38341003', '373066001', '373067005', '261665006', '716186003', '22298006']) {
      expect(isValidSctid(id)).toBe(true);
    }
    expect(isValidSctid('38341004')).toBe(false); // bad Verhoeff digit
    expect(isValidSctid('0838341003')).toBe(false); // leading zero
    // A description id (partition 01) is not a concept.
    expect(isValidSctid('59410011')).toBe(false);
  });

  it('normalizes ICD-10 to upper case', () => {
    expect(normalizeCode('ICD10', 'e11.9')).toEqual({ code: 'E11.9' });
    expect(isValidIcd10('E11')).toBe(true);
    expect(isValidIcd10('11E')).toBe(false);
  });

  it('refuses malformed codes with a message', () => {
    expect(normalizeCode('LOINC', '8867-5')).toHaveProperty('error');
    expect(normalizeCode('LOCAL', 'has space')).toHaveProperty('error');
    expect(normalizeCode('LOCAL', 'NURS-001')).toEqual({ code: 'NURS-001' });
  });
});

type Row = {
  id: string;
  tenantId: string | null;
  system: 'LOINC' | 'SNOMED' | 'ICD10' | 'LOCAL';
  systemUri: string | null;
  code: string;
  display: string;
  synonyms: string | null;
  category: string | null;
  status: 'ACTIVE' | 'RETIRED';
  notes: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function row(partial: Partial<Row> & Pick<Row, 'id' | 'system' | 'code' | 'display'>): Row {
  return {
    tenantId: null,
    systemUri: null,
    synonyms: null,
    category: null,
    status: 'ACTIVE',
    notes: null,
    createdBy: null,
    updatedBy: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...partial,
  };
}

/**
 * A minimal in-memory Prisma stand-in for dictionary_entry: just enough of
 * the where-clause shapes the service uses (AND / OR / tenantId / id /
 * system / status / code equals / contains) to test scoping for real.
 */
function matches(r: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [key, value] of Object.entries(where)) {
    if (key === 'AND') {
      if (!(value as Record<string, unknown>[]).every((w) => matches(r, w))) return false;
    } else if (key === 'OR') {
      if (!(value as Record<string, unknown>[]).some((w) => matches(r, w))) return false;
    } else if (value && typeof value === 'object') {
      const v = value as { equals?: string; contains?: string; in?: string[] };
      if (v.in !== undefined) {
        if (!v.in.includes(String((r as Record<string, unknown>)[key]))) return false;
        continue;
      }
      const field = String((r as Record<string, unknown>)[key] ?? '').toLowerCase();
      if (v.equals !== undefined && field !== v.equals.toLowerCase()) return false;
      if (v.contains !== undefined && !field.includes(v.contains.toLowerCase())) return false;
    } else if ((r as Record<string, unknown>)[key] !== value) {
      return false;
    }
  }
  return true;
}

function harness(rows: Row[]) {
  const store = [...rows];
  const prisma = {
    dictionaryEntry: {
      findMany: vi.fn(async ({ where, take }: { where?: Record<string, unknown>; take?: number }) =>
        store.filter((r) => matches(r, where)).slice(0, take ?? store.length),
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        store.find((r) => matches(r, where)) ?? null,
      ),
      count: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        store.filter((r) => matches(r, where)).length,
      ),
      create: vi.fn(async ({ data }: { data: Partial<Row> }) => {
        const dup = store.find(
          (r) =>
            r.tenantId === (data.tenantId ?? null) &&
            r.system === data.system &&
            r.code === data.code &&
            (r.systemUri ?? null) === (data.systemUri ?? null),
        );
        if (dup) {
          throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' });
        }
        const created = row({ id: `new-${store.length}`, ...(data as Row) });
        store.push(created);
        return created;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const r = store.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return r;
      }),
      groupBy: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        const groups = new Map<string, { system: Row['system']; tenantId: string | null; _count: { _all: number } }>();
        for (const r of store.filter((x) => matches(x, where))) {
          const k = `${r.system}|${r.tenantId}`;
          const g = groups.get(k) ?? { system: r.system, tenantId: r.tenantId, _count: { _all: 0 } };
          g._count._all += 1;
          groups.set(k, g);
        }
        return [...groups.values()];
      }),
    },
    loincCode: {
      findUnique: vi.fn(async ({ where }: { where: { code: string } }) =>
        where.code === '2345-7' ? { longCommonName: 'Glucose [Mass/volume] in Serum or Plasma' } : null,
      ),
    },
    icd10Code: { findUnique: vi.fn(async () => null) },
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  return { svc: new DictionaryService(prisma as never, audit as never), prisma, audit, store };
}

const SEED: Row[] = [
  row({ id: 'g-hr', system: 'LOINC', code: '8867-4', display: 'Heart rate', synonyms: 'HR pulse' }),
  row({ id: 'g-yes', system: 'SNOMED', code: '373066001', display: 'Yes', category: 'qualifier value' }),
  row({ id: 'g-htn', system: 'SNOMED', code: '38341003', display: 'Hypertensive disorder', synonyms: 'HTN' }),
  row({ id: 'a-local', tenantId: TENANT_A, system: 'LOCAL', systemUri: 'https://a.example/codes', code: 'NURS-1', display: 'Wound round done' }),
  row({ id: 'b-local', tenantId: TENANT_B, system: 'LOCAL', systemUri: 'https://b.example/codes', code: 'B-SECRET', display: 'Tenant B only' }),
  row({ id: 'b-snomed', tenantId: TENANT_B, system: 'SNOMED', code: '22298006', display: 'Myocardial infarction', synonyms: 'heart attack' }),
];

describe('DictionaryService — tenant isolation', () => {
  it('lists global entries plus the caller’s own, never another tenant’s', async () => {
    const { svc } = harness(SEED);
    const { items } = await svc.list(designer, {});
    const ids = items.map((i) => i.id).sort();
    expect(ids).toEqual(['a-local', 'g-hr', 'g-htn', 'g-yes']);
  });

  it('treats another tenant’s entry as not found', async () => {
    const { svc } = harness(SEED);
    await expect(svc.get(designer, 'b-local')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('never offers another tenant’s codes as search candidates', async () => {
    const { svc } = harness(SEED);
    expect(await svc.searchCandidates(TENANT_A, 'SNOMED', 'heart attack')).toEqual([]);
    expect(await svc.searchCandidates(TENANT_B, 'SNOMED', 'heart attack')).toEqual([
      { code: '22298006', display: 'Myocardial infarction', origin: 'tenant', match: 'exact' },
    ]);
  });

  it('summary counts only what the caller can see', async () => {
    const { svc } = harness(SEED);
    const summary = await svc.summary(TENANT_A);
    expect(summary.SNOMED).toEqual({ global: 2, tenant: 0 });
    expect(summary.LOCAL).toEqual({ global: 0, tenant: 1 });
  });
});

describe('DictionaryService — global set is SUPER_ADMIN-only', () => {
  it('marks global rows read-only for tenant users and editable for super admins', async () => {
    const { svc } = harness(SEED);
    expect((await svc.get(designer, 'g-hr')).editable).toBe(false);
    expect((await svc.get(viewer, 'a-local')).editable).toBe(false);
    expect((await svc.get(designer, 'a-local')).editable).toBe(true);
    expect((await svc.get(superAdmin, 'g-hr')).editable).toBe(true);
  });

  it('refuses a tenant user editing, retiring or adding to the global set', async () => {
    const { svc } = harness(SEED);
    await expect(svc.update(designer, 'g-hr', { display: 'HR' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.setStatus(designer, 'g-hr', 'RETIRED')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      svc.create(designer, { system: 'LOINC', code: '2345-7', scope: 'global' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a super admin add a global entry, audited', async () => {
    const { svc, audit } = harness(SEED);
    const created = await svc.create(superAdmin, { system: 'LOINC', code: '2345-7', scope: 'global' });
    expect(created).toMatchObject({ scope: 'global', display: 'Glucose [Mass/volume] in Serum or Plasma' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'dictionary.entry.create', details: expect.objectContaining({ scope: 'global' }) }),
    );
  });
});

describe('DictionaryService — tenant extension', () => {
  it('adds a tenant code with the display prefilled from the LOINC table', async () => {
    const { svc, store } = harness(SEED);
    const created = await svc.create(designer, { system: 'LOINC', code: '2345-7' });
    expect(created).toMatchObject({ scope: 'tenant', editable: true, display: 'Glucose [Mass/volume] in Serum or Plasma' });
    expect(store.at(-1)).toMatchObject({ tenantId: TENANT_A, createdBy: 'u-1' });
  });

  it('a tenant row on a global code keeps the standard display and only adds synonyms', async () => {
    const { svc } = harness(SEED);
    const created = await svc.create(designer, {
      system: 'LOINC',
      code: '8867-4',
      display: 'Pulse (our wording)',
      synonyms: 'PR',
    });
    expect(created).toMatchObject({ display: 'Heart rate', extendsGlobal: true, synonyms: 'PR' });
    await expect(svc.update(designer, created.id, { display: 'Pulse' })).rejects.toBeInstanceOf(BadRequestException);
    // Search via the org synonym finds ONE candidate with the standard display.
    expect(await svc.searchCandidates(TENANT_A, 'LOINC', 'PR')).toEqual([
      { code: '8867-4', display: 'Heart rate', origin: 'global', match: 'exact' },
    ]);
  });

  it('rejects malformed codes, missing display and duplicates', async () => {
    const { svc } = harness(SEED);
    await expect(svc.create(designer, { system: 'LOINC', code: '8867-5' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.create(designer, { system: 'LOINC', code: '1234-4' })).rejects.toThrow(/display is required/);
    await expect(svc.create(designer, { system: 'LOCAL', code: 'X1', display: 'x' })).rejects.toThrow(/systemUri/);
    await expect(
      svc.create(designer, { system: 'LOCAL', code: 'NURS-1', display: 'dup', systemUri: 'https://a.example/codes' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('retires instead of deleting, and retired codes leave search', async () => {
    const { svc, audit } = harness(SEED);
    const retired = await svc.setStatus(designer, 'a-local', 'RETIRED');
    expect(retired.status).toBe('RETIRED');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'dictionary.entry.retire' }));
    expect((await svc.list(designer, {})).items.map((i) => i.id)).not.toContain('a-local');
    expect((await svc.list(designer, { status: 'all' })).items.map((i) => i.id)).toContain('a-local');
  });
});

describe('DictionaryService.searchCandidates — ranking', () => {
  it('ranks a concept whose own words are all in a wordy label first, and suggests it', async () => {
    const rows = [
      row({ id: 'ka', system: 'SNOMED', code: '410516002', display: 'Known absent' }),
      row({ id: 'th', system: 'SNOMED', code: '234467004', display: 'Thrombophilia' }),
      row({ id: 'ow', system: 'SNOMED', code: '238131007', display: 'Overweight' }),
      row({ id: 'ob', system: 'SNOMED', code: '414916001', display: 'Obesity' }),
    ];
    const { svc } = harness(rows);
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'Known thrombophilia'))[0]).toMatchObject({
      code: '234467004',
      match: 'strong',
    });
    const obesity = await svc.searchCandidates(TENANT_A, 'SNOMED', 'Obesity (BMI over 30)');
    expect(obesity[0]).toMatchObject({ code: '414916001', match: 'strong' });
    // "over" is not "Overweight".
    expect(obesity.find((c) => c.code === '238131007')?.match ?? 'partial').toBe('partial');
    const { svc: loinc } = harness([row({ id: 'age', system: 'LOINC', code: '30525-0', display: 'Age' })]);
    expect((await loinc.searchCandidates(TENANT_A, 'LOINC', 'Age over 60'))[0]).toMatchObject({
      code: '30525-0',
      match: 'strong',
    });
  });

  it('ranks the condition above its family/past-history concepts, unless history is asked for', async () => {
    const rows = [
      row({ id: 'fh', system: 'SNOMED', code: '160357008', display: 'FH: Hypertension', synonyms: 'FH HTN' }),
      row({ id: 'ho', system: 'SNOMED', code: '161501007', display: 'H/O: hypertension' }),
      row({ id: 'dx', system: 'SNOMED', code: '38341003', display: 'Hypertensive disorder', synonyms: 'HTN high BP hypertension' }),
    ];
    const { svc } = harness(rows);
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'hypertension'))[0].code).toBe('38341003');
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'family history hypertension'))[0].code).toBe('160357008');
  });

  it('does not match letters buried inside another word ("yes" in "eyes")', async () => {
    const { svc } = harness([
      row({ id: 'eyes', system: 'SNOMED', code: '193699007', display: 'Blindness - both eyes' }),
      row({ id: 'yes', system: 'SNOMED', code: '373066001', display: 'Yes' }),
    ]);
    const out = await svc.searchCandidates(TENANT_A, 'SNOMED', 'yes');
    expect(out[0].code).toBe('373066001');
  });

  it('a whole-word synonym beats the same letters inside another abbreviation', async () => {
    const { svc } = harness([
      row({ id: 'hbs', system: 'LOINC', code: '4621-9', display: 'Hemoglobin S [Presence] in Blood', synonyms: 'HbS sickle' }),
      row({ id: 'hb', system: 'LOINC', code: '718-7', display: 'Hemoglobin [Mass/volume] in Blood', synonyms: 'Hb Hgb' }),
    ]);
    expect((await svc.searchCandidates(TENANT_A, 'LOINC', 'Hb'))[0].code).toBe('718-7');
  });

  it('an exact code wins, then a display match beats a synonym match', async () => {
    const { svc } = harness(SEED);
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', '38341003'))[0].code).toBe('38341003');
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'HTN'))[0].code).toBe('38341003');
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'yes'))[0]).toEqual({
      code: '373066001',
      display: 'Yes',
      origin: 'global',
      match: 'exact',
    });
  });
});

describe('TerminologyService.searchMerged — dictionary first (ADR-008)', () => {
  function merged(opts: { snomedUrl?: string; snomedEnabled?: boolean } = {}) {
    const { svc: dictionary } = harness(SEED);
    const prisma = {
      loincCode: {
        count: vi.fn().mockResolvedValue(2),
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([
          { code: '8867-4', component: 'Heart rate', longCommonName: 'Heart rate', shortName: null, relatedNames: 'HR', class: null },
          { code: '8893-0', component: 'Heart rate', longCommonName: 'Heart rate Peripheral artery by palpation', shortName: null, relatedNames: 'HR', class: null },
        ]),
      },
      icd10Code: { count: vi.fn().mockResolvedValue(0) },
      tenant: {
        findUnique: vi.fn().mockResolvedValue({ settings: { snomedEnabled: opts.snomedEnabled ?? false } }),
      },
    };
    const config = { get: vi.fn((k: string) => (k === 'SNOMED_FHIR_URL' ? opts.snomedUrl : undefined)) };
    return new TerminologyService(prisma as never, config as never, dictionary);
  }

  it('puts the standard entry first and does not repeat it from the reference table', async () => {
    const svc = merged();
    const out = await svc.searchMerged(TENANT_A, 'loinc', 'heart rate', 8);
    expect(out.map((c) => [c.code, c.origin])).toEqual([
      ['8867-4', 'global'],
      ['8893-0', 'reference'],
    ]);
  });

  it('offers curated SNOMED to an unlicensed tenant without calling the terminology server', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const svc = merged({ snomedUrl: 'https://tx.example', snomedEnabled: false });
    const systems = await svc.systemsForTenant(TENANT_A);
    expect(systems.find((s) => s.system === 'snomed')).toMatchObject({ available: true, full: false, dictionary: 2 });
    const out = await svc.searchMerged(TENANT_A, 'snomed', 'hypertensive', 8);
    expect(out).toEqual([{ code: '38341003', display: 'Hypertensive disorder', origin: 'global', match: 'strong' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('DictionaryService — match quality and the in-memory index', () => {
  it('labels exact, strong and partial matches', async () => {
    const { svc } = harness(SEED);
    const index = await svc.loadIndex(TENANT_A, 'LOINC');
    expect(index.search('Heart rate')[0]).toMatchObject({ code: '8867-4', match: 'exact' });
    // An abbreviation inside a curated synonym list is strong, not exact.
    expect(index.search('HR')[0]).toMatchObject({ code: '8867-4', match: 'strong' });
    expect(index.search('heart')[0]).toMatchObject({ code: '8867-4', match: 'strong' });
    expect(index.search('heart murmur grade')[0]).toMatchObject({ code: '8867-4', match: 'partial' });
  });

  it('never sees another tenant’s rows, and reports a global code with its standard display', async () => {
    const { svc } = harness(SEED);
    expect((await svc.loadIndex(TENANT_A, 'SNOMED')).search('heart attack')).toEqual([]);
    expect((await svc.loadIndex(TENANT_B, 'SNOMED')).search('heart attack')[0]).toMatchObject({
      code: '22298006',
      origin: 'tenant',
    });
  });

  it('finds a non-Latin label through a learned synonym', async () => {
    const rows = [
      ...SEED,
      row({ id: 'a-hr', tenantId: TENANT_A, system: 'LOINC', code: '8867-4', display: 'Heart rate', synonyms: 'ഹൃദയമിടിപ്പ്' }),
    ];
    const { svc } = harness(rows);
    expect((await svc.searchCandidates(TENANT_A, 'LOINC', 'ഹൃദയമിടിപ്പ്'))[0]).toMatchObject({
      code: '8867-4',
      origin: 'global',
      display: 'Heart rate',
      match: 'exact',
    });
    expect((await svc.loadIndex(TENANT_A, 'LOINC')).search('ഹൃദയമിടിപ്പ്')[0]).toMatchObject({ code: '8867-4' });
  });
});

describe('DictionaryService.learnFromBindings (ADR-008 learning)', () => {
  it('adds a new label as an org synonym on a global code, without touching the global row', async () => {
    const { svc, store, audit } = harness(SEED);
    const learned = await svc.learnFromBindings(TENANT_A, 'u-1', [
      { system: 'LOINC', code: '8867-4', labels: ['Pulse (apex beat)'] },
    ]);
    expect(learned).toBe(1);
    const own = store.find((r) => r.tenantId === TENANT_A && r.code === '8867-4')!;
    expect(own).toMatchObject({ display: 'Heart rate', synonyms: 'Pulse (apex beat)' });
    expect(store.find((r) => r.id === 'g-hr')!.synonyms).toBe('HR pulse');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'dictionary.entry.learn' }));
    // …and the next form with that label finds it as an exact match.
    expect((await svc.searchCandidates(TENANT_A, 'LOINC', 'Pulse (apex beat)'))[0]).toMatchObject({
      code: '8867-4',
      match: 'exact',
    });
    // Tenant B learned nothing.
    expect((await svc.searchCandidates(TENANT_B, 'LOINC', 'Pulse (apex beat)'))[0]?.match).not.toBe('exact');
  });

  it('skips labels the code already carries, numbers and duplicates; appends to an existing org row', async () => {
    const { svc, store } = harness(SEED);
    expect(
      await svc.learnFromBindings(TENANT_A, 'u-1', [
        { system: 'LOINC', code: '8867-4', labels: ['Heart rate', 'HR pulse', '1'] },
      ]),
    ).toBe(0);
    await svc.learnFromBindings(TENANT_A, 'u-1', [{ system: 'LOINC', code: '8867-4', labels: ['Pulse'] }]);
    await svc.learnFromBindings(TENANT_A, 'u-1', [{ system: 'LOINC', code: '8867-4', labels: ['Apex beat', 'pulse'] }]);
    expect(store.find((r) => r.tenantId === TENANT_A && r.code === '8867-4')!.synonyms).toBe('Apex beat; Pulse');
  });

  it('creates an org entry for a code outside the dictionary, and respects retired rows', async () => {
    const { svc, store } = harness([
      ...SEED,
      row({ id: 'a-ret', tenantId: TENANT_A, system: 'SNOMED', code: '22298006', display: 'MI', status: 'RETIRED' }),
    ]);
    await svc.learnFromBindings(TENANT_A, 'u-1', [
      { system: 'LOINC', code: '2345-7', labels: ['Blood sugar'] },
      { system: 'SNOMED', code: '22298006', display: 'Myocardial infarction', labels: ['Heart attack'] },
      { system: 'LOINC', code: '8867-5', labels: ['bad check digit'] },
    ]);
    expect(store.find((r) => r.tenantId === TENANT_A && r.code === '2345-7')).toMatchObject({
      display: 'Glucose [Mass/volume] in Serum or Plasma',
      synonyms: 'Blood sugar',
    });
    expect(store.find((r) => r.id === 'a-ret')!.synonyms).toBeNull();
    expect(store.some((r) => r.code === '8867-5')).toBe(false);
  });
});

describe('label tokenizing and one-word abbreviations', () => {
  it('splits camelCase keys but never a clinical abbreviation', () => {
    expect(tokenize('heartRate')).toEqual(['heart', 'rate']);
    expect(tokenize('SpO2')).toEqual(['spo2']);
    expect(tokenize('HbA1c')).toEqual(['hba1c']);
  });

  it('ranks the concept a one-word synonym belongs to above concepts merely containing the word', async () => {
    const rows = [
      row({ id: 'p', system: 'SNOMED', code: '34742003', display: 'Portal hypertension' }),
      row({ id: 'h', system: 'SNOMED', code: '38341003', display: 'Hypertensive disorder', synonyms: 'HTN high blood pressure hypertension' }),
      row({ id: 's', system: 'LOINC', code: '59408-5', display: 'Oxygen saturation in Arterial blood by Pulse oximetry', synonyms: 'SpO2 sats' }),
    ];
    const { svc } = harness(rows);
    expect((await svc.searchCandidates(TENANT_A, 'SNOMED', 'Hypertension'))[0].code).toBe('38341003');
    expect((await svc.searchCandidates(TENANT_A, 'LOINC', 'SpO2'))[0]).toMatchObject({ code: '59408-5', match: 'strong' });
  });
});
