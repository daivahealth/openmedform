/**
 * The codable items of a form definition — every Control and every answer
 * option — with the context terminology retrieval needs: the label, its
 * English review translation (ADR-007), the section it sits in, and what
 * KIND of field it is, which decides the code system to search first.
 *
 * Label resolution matches form-core's collectCodedItems (the Dictionary
 * panel): explicit UI label, then the dataSchema title, then the property
 * key. Options resolve oneOf title > omf.optionLabels > the stored code.
 */

/** What a field holds — steers the system choice (see SYSTEMS_BY_KIND). */
export type FieldKind = 'numeric' | 'boolean' | 'choice' | 'date' | 'text' | 'option';

export interface FieldTarget {
  scope: string;
  optionCode?: string;
  /** The label as the form shows it (any language). */
  label: string;
  /** Its English review translation, when the form has one and it differs. */
  english?: string;
  /** The enclosing Group/Category label, if any. */
  section?: string;
  /** For an option: the label of the field it belongs to. */
  fieldLabel?: string;
  kind: FieldKind;
  /** Whether it already carries at least one binding. */
  coded: boolean;
}

export type TargetSystem = 'loinc' | 'snomed';

/**
 * Which systems to search, in order. Measurements are LOINC observations;
 * a yes/no box ("Diabetes", "Smoker") names a condition or finding, which is
 * SNOMED; a question with answers is a LOINC question first; answer options
 * are SNOMED qualifier/finding concepts.
 */
export const SYSTEMS_BY_KIND: Record<FieldKind, TargetSystem[]> = {
  numeric: ['loinc'],
  boolean: ['snomed', 'loinc'],
  choice: ['loinc', 'snomed'],
  date: ['loinc', 'snomed'],
  text: ['loinc', 'snomed'],
  option: ['snomed'],
};

interface SchemaNode {
  type?: unknown;
  format?: unknown;
  title?: string;
  properties?: Record<string, unknown>;
  items?: unknown;
  enum?: unknown[];
  oneOf?: Array<{ const?: unknown; title?: string }>;
}

interface Bundle {
  entries?: Record<string, Record<string, string>>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function encodeSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** The dataSchema node a control scope points at, plus its JSON pointer. */
export function schemaNodeAt(
  dataSchema: unknown,
  scope: string,
): { node: SchemaNode; pointer: string } | undefined {
  let node = dataSchema as SchemaNode | undefined;
  if (!node || !scope.startsWith('#/')) return undefined;
  let pointer = '';
  for (const segment of scope.slice(2).split('/')) {
    if (!node) return undefined;
    if (segment === 'properties') continue;
    if (segment === 'items') {
      node = node.items as SchemaNode;
      pointer += '/items';
      continue;
    }
    node = (node.properties as Record<string, SchemaNode> | undefined)?.[segment];
    pointer += `/properties/${encodeSegment(segment)}`;
  }
  return node ? { node, pointer } : undefined;
}

function kindOf(node: SchemaNode | undefined): Exclude<FieldKind, 'option'> {
  if (!node) return 'text';
  const types = Array.isArray(node.type) ? node.type : [node.type];
  const valueNode =
    types.includes('array') && isObject(node.items) ? (node.items as SchemaNode) : node;
  if (Array.isArray(valueNode.enum) || Array.isArray(valueNode.oneOf)) return 'choice';
  if (types.includes('number') || types.includes('integer')) return 'numeric';
  if (types.includes('boolean')) return 'boolean';
  if (valueNode.format === 'date' || valueNode.format === 'date-time') return 'date';
  return 'text';
}

/** Enum options of a field node (or its array items), label-resolved. */
function optionsOf(
  node: SchemaNode,
  pointer: string,
  omf: Record<string, unknown>,
): Array<{ code: string; label: string; dataKey?: string }> {
  const isArray = (Array.isArray(node.type) ? node.type : [node.type]).includes('array');
  const valueNode = isArray && isObject(node.items) ? (node.items as SchemaNode) : node;
  const base = isArray && isObject(node.items) ? `${pointer}/items` : pointer;
  const labels = (isObject(omf.optionLabels) ? omf.optionLabels : {}) as Record<string, string>;
  if (Array.isArray(valueNode.oneOf) && valueNode.oneOf.length > 0) {
    return valueNode.oneOf.flatMap((o, i) =>
      typeof o?.const === 'string' || typeof o?.const === 'number'
        ? [
            {
              code: String(o.const),
              label: o.title || labels[String(o.const)] || String(o.const),
              ...(o.title ? { dataKey: `data:${base}/oneOf/${i}/title` } : {}),
            },
          ]
        : [],
    );
  }
  if (Array.isArray(valueNode.enum)) {
    return valueNode.enum
      .filter((v) => typeof v === 'string' || typeof v === 'number')
      .map((v) => ({ code: String(v), label: labels[String(v)] || String(v) }));
  }
  return [];
}

function lastSegment(scope: string): string {
  return scope.split('/').pop() ?? '';
}

/**
 * Every Control and answer option of the definition, in document order.
 * `translations` is the version's bundle; its English (`en`) entries give
 * each label's review translation.
 */
export function collectFieldTargets(
  uiSchema: unknown,
  dataSchema: unknown,
  translations?: unknown,
): FieldTarget[] {
  const entries = (isObject(translations) ? (translations as Bundle).entries : undefined) ?? {};
  const english = (key: string | undefined, original: string): string | undefined => {
    if (!key) return undefined;
    const text = entries[key]?.en?.trim();
    return text && text !== original ? text : undefined;
  };

  const out: FieldTarget[] = [];
  const layout = isObject(uiSchema) && 'layout' in uiSchema ? uiSchema.layout : uiSchema;

  const visit = (node: unknown, pointer: string, section: { label?: string; english?: string }) => {
    if (!isObject(node)) return;
    const el = node;
    const options = isObject(el.options) ? el.options : {};
    const omf = (isObject(options.omf) ? options.omf : {}) as Record<string, unknown>;

    if (el.type === 'Control' && typeof el.scope === 'string') {
      const at = schemaNodeAt(dataSchema, el.scope);
      const uiLabel = typeof el.label === 'string' && el.label ? el.label : undefined;
      const title = typeof at?.node.title === 'string' && at.node.title ? at.node.title : undefined;
      const label = uiLabel ?? title ?? lastSegment(el.scope);
      const labelKey = uiLabel
        ? `ui:${pointer}/label`
        : title && at
          ? `data:${at.pointer}/title`
          : undefined;
      const fieldEnglish = english(labelKey, label);
      out.push({
        scope: el.scope,
        label,
        ...(fieldEnglish ? { english: fieldEnglish } : {}),
        ...(section.label ? { section: section.english ?? section.label } : {}),
        kind: kindOf(at?.node),
        coded: Array.isArray(omf.coding) && omf.coding.length > 0,
      });

      if (at) {
        const optionCoding = (isObject(omf.optionCoding) ? omf.optionCoding : {}) as Record<string, unknown>;
        for (const option of optionsOf(at.node, at.pointer, omf)) {
          const uiKey = `ui:${pointer}/options/omf/optionLabels/${encodeSegment(option.code)}`;
          const optionEnglish =
            english(option.dataKey, option.label) ?? english(uiKey, option.label);
          out.push({
            scope: el.scope,
            optionCode: option.code,
            label: option.label,
            ...(optionEnglish ? { english: optionEnglish } : {}),
            ...(section.label ? { section: section.english ?? section.label } : {}),
            fieldLabel: fieldEnglish ?? label,
            kind: 'option',
            coded:
              Array.isArray(optionCoding[option.code]) &&
              (optionCoding[option.code] as unknown[]).length > 0,
          });
        }
      }
    }

    let childSection = section;
    if ((el.type === 'Group' || el.type === 'Category') && typeof el.label === 'string' && el.label) {
      childSection = { label: el.label, english: english(`ui:${pointer}/label`, el.label) };
    }
    if (Array.isArray(el.elements)) {
      el.elements.forEach((child, i) => visit(child, `${pointer}/elements/${i}`, childSection));
    }
  };

  visit(layout, '', {});
  return out;
}

/** The text to search a terminology with: English when there is one. */
export function retrievalText(target: FieldTarget): string {
  return target.english ?? target.label;
}

export function targetKey(t: { scope: string; optionCode?: string }): string {
  return t.optionCode !== undefined ? `${t.scope}::${t.optionCode}` : t.scope;
}
