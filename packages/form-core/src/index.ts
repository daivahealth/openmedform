/**
 * @openmedform/form-core
 *
 * Framework-independent form engine core. It interprets the Data / UI / Print
 * contracts from @openmedform/form-schema-types; it never renders. Both the
 * React and Angular renderers (and the print engine) build on these primitives
 * so the same FormDefinition behaves identically across frameworks.
 *
 * Exposed capabilities:
 * - validation  — Ajv 2020-12 data validation
 * - schema      — scope/pointer + $ref resolution against the Data Schema
 * - binding     — read/write response values by data path or UI scope
 * - rules       — conditional SHOW/HIDE/ENABLE/DISABLE evaluation
 * - style       — accent-colour maths shared by both renderers and print
 * - i18n        — translation-bundle resolution; review translation (ADR-007)
 * - registry    — control-registry contract shared by both renderers
 * - serialization — empty-draft / prune / submit-payload helpers
 * - record-table  — summary-cell derivation shared by both renderers
 * - observation   — project a response into coded observations, align prior
 *                   observations to the current definition, trend prep, FHIR (ADR-005)
 */

export * from './validation/validate-data';
export * from './schema/pointer';
export * from './schema/enum-options';
export * from './terminology/coded-items';
export * from './binding/data-path';
export * from './rules/evaluate-rule';
export * from './style/accent';
export * from './i18n/translate';
export * from './i18n/review-translation';
export * from './registry/control-registry';
export * from './serialization/response';
export * from './scoring/score';
export * from './record-table/summary';
export * from './observation/project';
export * from './observation/align';
export * from './observation/trend';
export * from './observation/fhir';
export * from './observation/format';
export * from './observation/flowsheet';

export { rrtSbarReference } from './fixtures/rrt-sbar.reference';
export {
  rrtSbarSampleEmpty,
  rrtSbarSampleCompleted,
} from './fixtures/rrt-sbar.samples';
export {
  vitalsHistoryReference,
  vitalsHistoryV2,
  vitalsHistoryEntries,
} from './fixtures/vitals-history.fixture';
