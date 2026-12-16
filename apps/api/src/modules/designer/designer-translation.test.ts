import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { DesignerService } from './designer.service';
import { ReviewTranslationService } from '../ai-builder/review-translation.service';

const TENANT = 't1';
const FORM_ID = 'f1';

const definition = {
  dataSchema: { type: 'object', properties: { pulse: { type: 'number', title: 'Σφύξεις' } } },
  uiSchema: { layout: { type: 'VerticalLayout', elements: [{ type: 'Group', label: 'Ζωτικά', elements: [{ type: 'Control', scope: '#/properties/pulse' }] }] } },
};

function echo(prompt: string): string {
  const items = JSON.parse(prompt.slice(prompt.indexOf('['))) as Array<{ id: string; text: string }>;
  return JSON.stringify({ sourceLanguage: 'el', translations: Object.fromEntries(items.map((i) => [i.id, `EN:${i.text}`])) });
}

function harness(latest: Record<string, unknown>, refineOutput?: Record<string, unknown>) {
  const version = {
    id: 'v1',
    version: 1,
    publishedAt: null,
    printSchema: {},
    conversionMetadata: {},
    scoringRules: {},
    translations: {},
    ...definition,
    ...latest,
  };
  const prisma = {
    form: {
      findFirst: vi.fn().mockResolvedValue({ id: FORM_ID, versions: [version] }),
      update: vi.fn().mockResolvedValue({}),
    },
    formVersion: {
      create: vi.fn().mockResolvedValue({ id: 'v2', version: 2 }),
      update: vi.fn().mockResolvedValue({ id: 'v1', version: 1 }),
    },
    designerMessage: { create: vi.fn().mockResolvedValue({}) },
    aiMessage: { create: vi.fn().mockResolvedValue({}) },
  };
  const generate = vi.fn(async (prompt: string) => (prompt.includes('Strings to translate') ? echo(prompt) : '{}'));
  const provider = { name: 'claude', generate };
  const registry = { getProvidersForTenant: vi.fn().mockResolvedValue({}), getProvider: vi.fn().mockReturnValue(provider) };
  const usage = { meter: vi.fn().mockReturnValue(provider) };
  const audit = { record: vi.fn() };
  const assembled = {
    ...definition,
    printSchema: {},
    translations: { defaultLanguage: 'en', languages: ['en'], entries: {} },
    conversionMetadata: {},
    scoringRules: {},
    warnings: [],
    ...refineOutput,
  };
  const svc = new DesignerService(
    prisma as never,
    audit as never,
    registry as never,
    usage as never,
    { assemble: vi.fn().mockReturnValue(assembled) } as never,
    new ReviewTranslationService(registry as never, usage as never),
  );
  (svc as unknown as { recordMessage: () => Promise<void> }).recordMessage = vi.fn().mockResolvedValue(undefined);
  return { svc, prisma, audit, generate };
}

describe('generateTranslation', () => {
  it('stores the English translation on a draft and audits provider + tokens', async () => {
    const { svc, prisma, audit } = harness({});
    const out = await svc.generateTranslation(TENANT, FORM_ID, {}, '1.2.3.4', 'u1');

    expect(out).toMatchObject({ sourceLanguage: 'el', translated: 2 });
    const data = prisma.formVersion.update.mock.calls[0][0].data;
    expect(Object.keys(data)).toEqual(['translations']);
    expect(data.translations.entries['data:/properties/pulse/title']).toEqual({ el: 'Σφύξεις', en: 'EN:Σφύξεις' });
    const record = audit.record.mock.calls[0][0];
    expect(record.action).toBe('form.translation.generate');
    expect(record.details).toMatchObject({ provider: 'claude', sourceLanguage: 'el', translated: 2 });
  });

  it('forks a new draft when the latest version is published', async () => {
    const { svc, prisma } = harness({ publishedAt: new Date() });
    await svc.generateTranslation(TENANT, FORM_ID, {}, null, 'u1');
    expect(prisma.formVersion.update).not.toHaveBeenCalled();
    const data = prisma.formVersion.create.mock.calls[0][0].data;
    expect(data.version).toBe(2);
    expect(data.uiSchema).toEqual(definition.uiSchema);
    expect(data.dataSchema).toEqual(definition.dataSchema);
  });
});

describe('updateTranslation', () => {
  it('sets one string by hand', async () => {
    const { svc, prisma } = harness({});
    await svc.updateTranslation(TENANT, FORM_ID, { key: 'ui:/elements/0/label', text: 'Vital signs' }, null, 'u1');
    const t = prisma.formVersion.update.mock.calls[0][0].data.translations;
    expect(t.defaultLanguage).toBe('el');
    expect(t.entries['ui:/elements/0/label']).toEqual({ el: 'Ζωτικά', en: 'Vital signs' });
  });

  it('refuses a key the form does not have', async () => {
    const { svc } = harness({});
    await expect(
      svc.updateTranslation(TENANT, FORM_ID, { key: 'ui:/elements/9/label', text: 'x' }, null, 'u1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('refine keeps the review translation', () => {
  const translated = {
    defaultLanguage: 'el',
    languages: ['el', 'en'],
    entries: {
      'data:/properties/pulse/title': { el: 'Σφύξεις', en: 'Pulse' },
      'ui:/elements/0/label': { el: 'Ζωτικά', en: 'Vitals' },
    },
  };

  it('keeps it out of the prompt, carries it over and translates only what changed', async () => {
    const changed = structuredClone(definition);
    changed.uiSchema.layout.elements[0].label = 'Ζωτικά σημεία';
    const { svc, prisma, generate } = harness({ translations: translated }, changed);

    await svc.refine(TENANT, FORM_ID, 'rename the section', undefined, () => {}, null, 'u1');

    const refinePrompt = generate.mock.calls[0][0];
    expect(refinePrompt).not.toContain('data:/properties/pulse/title');
    const sent = generate.mock.calls[1][0];
    expect(sent).toContain('Ζωτικά σημεία');
    expect(sent).not.toContain('Σφύξεις');

    const t = prisma.formVersion.update.mock.calls[0][0].data.translations;
    expect(t.defaultLanguage).toBe('el');
    expect(t.entries['data:/properties/pulse/title']).toEqual({ el: 'Σφύξεις', en: 'Pulse' });
    expect(t.entries['ui:/elements/0/label']).toEqual({ el: 'Ζωτικά σημεία', en: 'EN:Ζωτικά σημεία' });
  });

  it('never fails the refine when the translation call fails', async () => {
    const changed = structuredClone(definition);
    changed.uiSchema.layout.elements[0].label = 'Ζωτικά σημεία';
    const { svc, prisma, generate } = harness({ translations: translated }, changed);
    generate.mockImplementation(async (prompt: string) => (prompt.includes('Strings to translate') ? 'oops' : '{}'));

    await svc.refine(TENANT, FORM_ID, 'rename the section', undefined, () => {}, null, 'u1');
    const t = prisma.formVersion.update.mock.calls[0][0].data.translations;
    expect(t.entries['data:/properties/pulse/title']).toEqual({ el: 'Σφύξεις', en: 'Pulse' });
    // The changed string stays stale (shown in Greek) until re-translated.
    expect(t.entries['ui:/elements/0/label']).toEqual({ el: 'Ζωτικά', en: 'Vitals' });
  });
});
