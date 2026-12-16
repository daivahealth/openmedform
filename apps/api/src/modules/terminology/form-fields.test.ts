import { describe, expect, it } from 'vitest';
import { collectFieldTargets, retrievalText, SYSTEMS_BY_KIND } from './form-fields';

const dataSchema = {
  type: 'object',
  properties: {
    hr: { type: 'integer', title: 'ഹൃദയമിടിപ്പ്' },
    diabetic: { type: 'boolean', title: 'Diabetes' },
    smoking: {
      type: 'string',
      title: 'Smoking status',
      oneOf: [
        { const: 'NEVER', title: 'Never' },
        { const: 'CURRENT', title: 'Current' },
      ],
    },
    seen: { type: 'string', format: 'date' },
    symptoms: { type: 'array', items: { type: 'string', enum: ['cough', 'fever'] } },
  },
};

const uiSchema = {
  layout: {
    type: 'VerticalLayout',
    elements: [
      {
        type: 'Group',
        label: 'ജീവാടയാളങ്ങൾ',
        elements: [
          { type: 'Control', scope: '#/properties/hr' },
          {
            type: 'Control',
            scope: '#/properties/diabetic',
            options: { omf: { coding: [{ system: 'http://snomed.info/sct', code: '73211009' }] } },
          },
        ],
      },
      {
        type: 'Control',
        scope: '#/properties/smoking',
        options: { omf: { optionCoding: { NEVER: [{ system: 'http://snomed.info/sct', code: '266919005' }] } } },
      },
      { type: 'Control', scope: '#/properties/seen', label: 'Date seen' },
      {
        type: 'Control',
        scope: '#/properties/symptoms',
        options: { omf: { optionLabels: { cough: 'Cough', fever: 'Fever' } } },
      },
    ],
  },
};

const translations = {
  defaultLanguage: 'ml',
  languages: ['ml', 'en'],
  entries: {
    'data:/properties/hr/title': { en: 'Heart rate' },
    'ui:/elements/0/label': { en: 'Vital signs' },
  },
};

describe('collectFieldTargets', () => {
  const targets = collectFieldTargets(uiSchema, dataSchema, translations);
  const by = (scope: string, optionCode?: string) =>
    targets.find((t) => t.scope === `#/properties/${scope}` && t.optionCode === optionCode)!;

  it('resolves English review labels and sections for retrieval', () => {
    expect(by('hr')).toMatchObject({ label: 'ഹൃദയമിടിപ്പ്', english: 'Heart rate', section: 'Vital signs', kind: 'numeric' });
    expect(retrievalText(by('hr'))).toBe('Heart rate');
  });

  it('classifies field kinds and marks coded items', () => {
    expect(by('diabetic')).toMatchObject({ kind: 'boolean', coded: true });
    expect(by('smoking')).toMatchObject({ kind: 'choice', coded: false });
    expect(by('seen')).toMatchObject({ kind: 'date', label: 'Date seen' });
    expect(by('symptoms')).toMatchObject({ kind: 'choice' });
  });

  it('lists answer options, including array items and optionLabels', () => {
    expect(by('smoking', 'NEVER')).toMatchObject({ kind: 'option', label: 'Never', coded: true, fieldLabel: 'Smoking status' });
    expect(by('smoking', 'CURRENT')).toMatchObject({ coded: false });
    expect(by('symptoms', 'fever')).toMatchObject({ label: 'Fever', kind: 'option' });
  });

  it('searches yes/no conditions in SNOMED first and measurements in LOINC only', () => {
    expect(SYSTEMS_BY_KIND.boolean[0]).toBe('snomed');
    expect(SYSTEMS_BY_KIND.numeric).toEqual(['loinc']);
    expect(SYSTEMS_BY_KIND.option).toEqual(['snomed']);
  });
});
