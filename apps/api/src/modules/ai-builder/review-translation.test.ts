import { describe, expect, it, vi } from 'vitest';
// Relative import reaches form-core's SOURCE so the parity check needs no
// workspace build (same approach as observation-projection.test.ts).
import * as core from '../../../../../packages/form-core/src/i18n/review-translation';
import * as api from './review-translation';
import { ReviewTranslationService, parseReviewTranslationReply } from './review-translation.service';

const greek = {
  dataSchema: {
    type: 'object',
    properties: {
      pulse: { type: 'number', title: 'Σφύξεις', description: 'Παλμοί ανά λεπτό' },
      avpu: {
        type: 'string',
        title: 'Επίπεδο συνείδησης',
        oneOf: [
          { const: 'ALERT', title: 'Σε εγρήγορση' },
          { const: 'PAIN', title: 'Ναι' },
        ],
      },
      meds: { type: 'array', items: { type: 'object', properties: { drug: { type: 'string', title: 'Φάρμακο' } } } },
    },
  },
  uiSchema: {
    schemaVersion: '1.0',
    layout: {
      type: 'VerticalLayout',
      elements: [
        { type: 'Group', label: 'Ζωτικά σημεία', elements: [{ type: 'Control', scope: '#/properties/pulse' }] },
        {
          type: 'Control',
          scope: '#/properties/meds',
          options: { omf: { recordTable: { addLabel: '+ Προσθήκη', columns: [{ label: 'Φάρμακο', path: 'drug' }] }, optionLabels: { YES: 'Ναι' } } },
        },
      ],
    },
  },
};

describe('API mirror matches form-core', () => {
  it('collects the same strings', () => {
    expect(api.collectTranslatableStrings(greek)).toEqual(core.collectTranslatableStrings(greek));
  });

  it('merges, reports status and detects language identically', () => {
    const t = { 'data:/properties/pulse/title': 'Pulse', 'ui:/elements/0/label': 'Vital signs' };
    const a = api.mergeReviewTranslations(greek, undefined, 'el', 'en', t);
    const c = core.mergeReviewTranslations(greek, undefined, 'el', 'en', t);
    expect(a).toEqual(c);
    expect(api.reviewTranslationStatus(greek, a, 'en')).toEqual(core.reviewTranslationStatus(greek, c, 'en'));
    expect(api.withoutReviewTranslations(a)).toEqual(core.withoutReviewTranslations(c));
    expect(api.carryReviewTranslations(undefined, a)).toEqual(core.carryReviewTranslations(undefined, c));
    const texts = api.collectTranslatableStrings(greek).map((s) => s.text);
    expect(api.detectScriptLanguage(texts)).toBe(core.detectScriptLanguage(texts));
  });
});

function harness(reply: (prompt: string) => string) {
  const generate = vi.fn(async (prompt: string) => reply(prompt));
  const provider = { name: 'claude', generate };
  const service = new ReviewTranslationService(
    { getProvidersForTenant: vi.fn().mockResolvedValue({}), getProvider: vi.fn().mockReturnValue(provider) } as never,
    { meter: vi.fn().mockReturnValue(provider) } as never,
  );
  return { service, generate };
}

/** Echo every sent id back as "EN:<text>". */
function echo(prompt: string, sourceLanguage = 'el'): string {
  const items = JSON.parse(prompt.slice(prompt.indexOf('['))) as Array<{ id: string; text: string }>;
  return JSON.stringify({ sourceLanguage, translations: Object.fromEntries(items.map((i) => [i.id, `EN:${i.text}`])) });
}

describe('ReviewTranslationService', () => {
  it('translates a Greek form, sending each distinct string once', async () => {
    const { service, generate } = harness((p) => echo(p));
    const result = await service.translate({ tenantId: 't', operation: 'test', definition: greek, bundle: {} });

    expect(generate).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(generate.mock.calls[0][0].slice(generate.mock.calls[0][0].indexOf('['))) as unknown[];
    // "Ναι" (×2) and "Φάρμακο" (×2) are de-duplicated.
    expect(sent).toHaveLength(api.collectTranslatableStrings(greek).length - 2);
    expect(result).toMatchObject({ sourceLanguage: 'el', targetLanguage: 'en', translated: 10 });
    expect(result.bundle.defaultLanguage).toBe('el');
    expect(result.bundle.entries['ui:/elements/1/options/omf/optionLabels/YES']).toEqual({ el: 'Ναι', en: 'EN:Ναι' });
    expect(api.reviewTranslationStatus(greek, result.bundle, 'en').translated).toBe(10);
  });

  it('only sends missing and stale strings on a second run', async () => {
    const { service } = harness((p) => echo(p));
    const first = await service.translate({ tenantId: 't', operation: 'test', definition: greek, bundle: {} });

    const edited = structuredClone(greek);
    edited.dataSchema.properties.pulse.title = 'Καρδιακή συχνότητα';
    const again = harness((p) => echo(p));
    const second = await again.service.translate({ tenantId: 't', operation: 'test', definition: edited, bundle: first.bundle });
    expect(second.requested).toBe(1);
    expect(second.bundle.entries['data:/properties/pulse/title']).toEqual({ el: 'Καρδιακή συχνότητα', en: 'EN:Καρδιακή συχνότητα' });

    const third = harness((p) => echo(p));
    const up = await third.service.translate({ tenantId: 't', operation: 'test', definition: edited, bundle: second.bundle });
    expect(up.skipped).toBe('up-to-date');
    expect(third.generate).not.toHaveBeenCalled();
  });

  it('stores nothing for an English form', async () => {
    const { service, generate } = harness((p) => echo(p, 'en'));
    const english = { dataSchema: { type: 'object', properties: { a: { type: 'string', title: 'Pulse' } } }, uiSchema: {} };
    const result = await service.translate({
      tenantId: 't',
      operation: 'test',
      definition: english,
      bundle: { defaultLanguage: 'en', languages: ['en'], entries: {} },
    });
    // Latin script and declared English: the model is asked, says English, nothing is stored.
    expect(result.skipped).toBe('same-language');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.bundle.entries).toEqual({});
  });

  it('lets the model identify a Latin-script source language', async () => {
    const { service } = harness((p) => echo(p, 'de'));
    const german = { dataSchema: { type: 'object', properties: { a: { type: 'string', title: 'Blutdruck' } } }, uiSchema: {} };
    const result = await service.translate({ tenantId: 't', operation: 'test', definition: german, bundle: {} });
    expect(result.sourceLanguage).toBe('de');
    expect(result.bundle.entries['data:/properties/a/title']).toEqual({ de: 'Blutdruck', en: 'EN:Blutdruck' });
  });
});

describe('parseReviewTranslationReply', () => {
  it('keeps only string translations for ids that were sent', () => {
    const out = parseReviewTranslationReply(
      '```json\n{"sourceLanguage":"el","translations":{"1":" Pulse ","2":3,"9":"x"}}\n```',
      new Set(['1', '2']),
    );
    expect(out).toEqual({ sourceLanguage: 'el', translations: { '1': 'Pulse' } });
  });
  it('rejects a reply that is not JSON', () => {
    expect(() => parseReviewTranslationReply('sorry', new Set())).toThrow(/not valid JSON/);
  });
});
