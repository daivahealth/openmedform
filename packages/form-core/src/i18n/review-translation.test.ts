import { describe, it, expect } from 'vitest';
import type { TranslationBundle } from '@openmedform/form-schema-types';
import {
  carryReviewTranslations,
  collectTranslatableStrings,
  detectScriptLanguage,
  localizeDefinition,
  mergeReviewTranslations,
  reviewTranslationStatus,
  withoutReviewTranslations,
} from './review-translation';
import { collectCodedItems } from '../terminology/coded-items';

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
          { const: 'PAIN', title: 'Σε πόνο' },
        ],
      },
      allergy: { type: 'string', enum: ['NO', 'YES'] },
      code: { type: 'string', title: '123' },
    },
    required: ['pulse'],
  },
  uiSchema: {
    schemaVersion: '1.0',
    layout: {
      type: 'VerticalLayout',
      elements: [
        {
          type: 'Group',
          label: 'Ζωτικά σημεία',
          elements: [
            {
              type: 'Control',
              scope: '#/properties/pulse',
              options: { omf: { unit: 'bpm', coding: [{ system: 'http://loinc.org', code: '8867-4', display: 'Heart rate' }] } },
            },
            { type: 'Control', scope: '#/properties/avpu', rule: { effect: 'SHOW', condition: { scope: '#/properties/pulse', schema: { const: 'X' } } } },
            { type: 'Control', scope: '#/properties/allergy', options: { omf: { optionLabels: { NO: 'Όχι', YES: 'Ναι' } } } },
          ],
        },
        { type: 'Label', text: 'Υπογραφή νοσηλευτή' },
      ],
    },
  },
};

describe('collectTranslatableStrings', () => {
  it('lists every display string by pointer, and nothing else', () => {
    const keys = collectTranslatableStrings(greek).map((s) => s.key);
    expect(keys).toEqual([
      'data:/properties/pulse/title',
      'data:/properties/pulse/description',
      'data:/properties/avpu/title',
      'data:/properties/avpu/oneOf/0/title',
      'data:/properties/avpu/oneOf/1/title',
      'ui:/elements/0/label',
      'ui:/elements/0/elements/2/options/omf/optionLabels/NO',
      'ui:/elements/0/elements/2/options/omf/optionLabels/YES',
      'ui:/elements/1/text',
    ]);
  });

  it('marks options and gives them their field as context', () => {
    const option = collectTranslatableStrings(greek).find((s) => s.key === 'data:/properties/avpu/oneOf/1/title');
    expect(option).toMatchObject({ kind: 'option', text: 'Σε πόνο' });
    expect(option?.context).toContain('Επίπεδο συνείδησης');
  });
});

const english: Record<string, string> = {
  'data:/properties/pulse/title': 'Pulse',
  'data:/properties/avpu/title': 'Level of consciousness',
  'data:/properties/avpu/oneOf/1/title': 'Responds to pain',
  'ui:/elements/0/label': 'Vital signs',
  'ui:/elements/0/elements/2/options/omf/optionLabels/YES': 'Yes',
};

describe('merge / localize / status', () => {
  const bundle = mergeReviewTranslations(greek, undefined, 'el', 'en', english);

  it('stores the source text beside each translation', () => {
    expect(bundle.defaultLanguage).toBe('el');
    expect(bundle.languages).toEqual(['el', 'en']);
    expect(bundle.entries['data:/properties/pulse/title']).toEqual({ el: 'Σφύξεις', en: 'Pulse' });
  });

  it('swaps in translations without touching codes, rules or bindings', () => {
    const en = localizeDefinition(greek, bundle, 'en');
    const props = (en.dataSchema as typeof greek.dataSchema).properties;
    expect(props.pulse.title).toBe('Pulse');
    expect(props.pulse.description).toBe('Παλμοί ανά λεπτό'); // untranslated keeps source
    expect(props.avpu.oneOf.map((o) => o.const)).toEqual(['ALERT', 'PAIN']);
    expect(props.avpu.oneOf[1].title).toBe('Responds to pain');
    expect(greek.dataSchema.properties.pulse.title).toBe('Σφύξεις'); // original untouched

    const rows = collectCodedItems(en.uiSchema as never, en.dataSchema);
    expect(rows[0]).toMatchObject({ label: 'Pulse', section: 'Vital signs' });
    expect(rows[0].coding[0].display).toBe('Heart rate');
    expect(rows[2].options?.map((o) => o.label)).toEqual(['Όχι', 'Yes']);
  });

  it('returns the definition itself for the source language', () => {
    expect(localizeDefinition(greek, bundle, 'el')).toBe(greek);
  });

  it('reports missing and stale strings', () => {
    const status = reviewTranslationStatus(greek, bundle, 'en');
    expect(status).toMatchObject({ sourceLanguage: 'el', total: 9, translated: 5 });
    expect(status.missing).toHaveLength(4);

    const edited = structuredClone(greek);
    edited.dataSchema.properties.pulse.title = 'Καρδιακή συχνότητα';
    const after = reviewTranslationStatus(edited, bundle, 'en');
    expect(after.stale.map((s) => s.key)).toEqual(['data:/properties/pulse/title']);
    // A stale translation is never shown.
    const en = localizeDefinition(edited, bundle, 'en');
    expect((en.dataSchema as typeof greek.dataSchema).properties.pulse.title).toBe('Καρδιακή συχνότητα');
  });

  it('drops entries whose pointer no longer exists, keeps hand-authored keys', () => {
    const withExtra: TranslationBundle = {
      ...bundle,
      entries: { ...bundle.entries, 'data:/properties/gone/title': { el: 'x', en: 'y' }, 'form.title': { el: 'Α', en: 'A' } },
    };
    const merged = mergeReviewTranslations(greek, withExtra, 'el', 'en', {});
    expect(merged.entries['data:/properties/gone/title']).toBeUndefined();
    expect(merged.entries['form.title']).toEqual({ el: 'Α', en: 'A' });
  });

  it('strips and carries review entries around a refine', () => {
    const withHand: TranslationBundle = { ...bundle, entries: { ...bundle.entries, 'form.title': { el: 'Α', en: 'A' } } };
    const stripped = withoutReviewTranslations(withHand)!;
    expect(Object.keys(stripped.entries)).toEqual(['form.title']);
    const refined = { defaultLanguage: 'en', languages: ['en'], entries: { 'form.title': { el: 'Β', en: 'B' } } };
    const carried = carryReviewTranslations(refined, withHand);
    expect(carried.defaultLanguage).toBe('el');
    expect(carried.entries['form.title']).toEqual({ el: 'Β', en: 'B' });
    expect(carried.entries['data:/properties/pulse/title']).toEqual({ el: 'Σφύξεις', en: 'Pulse' });
  });
});

describe('detectScriptLanguage', () => {
  it('detects non-Latin scripts', () => {
    expect(detectScriptLanguage(['Σφύξεις', 'Ναι', 'SpO2'])).toBe('el');
    expect(detectScriptLanguage(['ضغط الدم', 'نعم'])).toBe('ar');
    expect(detectScriptLanguage(['रक्तचाप'])).toBe('hi');
  });
  it('gives up on Latin script', () => {
    expect(detectScriptLanguage(['Blutdruck', 'Ja'])).toBeUndefined();
    expect(detectScriptLanguage([])).toBeUndefined();
  });
});
