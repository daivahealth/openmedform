---
publish: true
description: "Why a non-English form keeps its own language as the single source of truth and gets an AI-generated English translation for reviewers, stored as display text keyed by JSON pointer."
---

# ADR-007: Review translation — English for reviewers, the source language stays the form

## Status
Accepted (2026-12-16). Scope: review screens only (designer preview and side panel). A
language switch on the fill screen and in the EMR renderers is a possible follow-up; see
Consequences.

## Context

Forms arrive in the language of the hospital that wrote them: a Greek nursing assessment, an
Arabic consent form, a German falls-risk score. Conversion keeps that language exactly — every
title, option and section heading is the source-language text — and that is correct: it is what
the clinicians who fill the form read.

The people who check a conversion are often somewhere else. A team in India or the Middle East
reviewing a Greek form cannot tell whether every field came through, whether an answer option was
lost, or whether "LOINC 8867-4 Heart rate" really fits a field labelled «Σφύξεις». The
terminology review in the dictionary is only as good as the reviewer's reading of the label.

Every form version already carried a `translations` bundle
(`{ defaultLanguage, languages, entries: { key: { lang: text } } }`), but nothing consumed it, no key
scheme was fixed, and conversion usually left it empty.

Three constraints shape the answer:

- **The source language is the form.** Saved data is codes, scoring is codes, rules compare codes.
  A translation must never change any of them, and must never replace the text clinicians read.
- **Both renderers must agree** (Form Engine Rules). A translation applied inside one renderer
  would need an equivalent in the other.
- **Published versions are immutable**, and every AI call is audited with provider, model and
  token usage.

## Decision

**1. The translation is display text in the existing bundle, keyed by JSON pointer.** Each
human-readable string of the definition has a key naming where it lives:

| Key | String |
|---|---|
| `data:/properties/pulse/title` | a field label (dataSchema `title`) |
| `data:/properties/avpu/oneOf/2/title` | an answer option |
| `data:/properties/pulse/description` | help text |
| `ui:/elements/0/label` | a section heading, Control label, column header, record-table text |
| `ui:/elements/0/text` | a Label element's text |
| `ui:/elements/3/options/omf/optionLabels/NO` | an option label given in the UI schema |

`data:` pointers are relative to the dataSchema and `ui:` pointers to `uiSchema.layout`. Codes,
rule conditions, terminology bindings (whose `display` is the code system's own text), units and
history settings are never collected. Pointer keys need no naming convention and cannot collide;
they also make localization mechanical — write the translation at the pointer.

**2. Each entry records the source text it was made from**:
`{ "el": "Σφύξεις", "en": "Pulse rate" }`, with `defaultLanguage` set to the source. When a refine
changes the source string, the stored `el` no longer matches and the entry is **stale**: it is not
shown (the form shows the source text there) and it is the only string re-translated.

**3. Localizing is a pure function in `form-core`.** `localizeDefinition(definition, bundle, 'en')`
returns a copy with every *current* translation swapped in. Neither renderer changes: they render
the localized copy exactly as they render any definition, so React, Angular and print agree by
construction. `collectTranslatableStrings`, `reviewTranslationStatus` (missing / stale) and
`mergeReviewTranslations` live beside it. The API, which cannot load the ESM package, carries a
mirror with a parity test (the same pattern as scoring, validation and observations).

**4. The AI translates strings, not the schema.** A dedicated prompt
(`ai-builder/prompts/review-translation-prompt.ts`) receives only de-duplicated strings with a
short context ("answer option of «Αλλεργίες»") and returns `{ sourceLanguage, translations }`.
The call is small and cannot alter structure, codes or scoring. It runs:

- **after conversion** (and prompt-based creation) when the form is not in English — a
  `TRANSLATING` stage between validating and saving. Failure never fails the conversion; it adds a
  warning instead;
- **on demand** from the designer (`POST /api/forms/:id/translations/generate`), for missing and
  stale strings, or all of them with `force`;
- **after a refine** of a form that already has a translation, for the strings the refine changed.
  The translation is kept *out* of the refine prompt (it can be hundreds of entries the model has
  no business rewriting) and carried over afterwards.

The source language comes from the script of the strings when it is unambiguous (Greek, Arabic,
Hebrew, Cyrillic, Devanagari and other Indic scripts, Thai, CJK), else from the bundle's declared
`defaultLanguage` (the conversion prompt now asks for it), else from the model's reply.

**5. Reviewers can correct any string** (`PATCH /api/forms/:id/translations`), and every write —
AI or manual — follows the designer's immutability rule: a draft is edited in place, a published
version forks a new draft. AI runs are audited as `form.translation.generate` with provider, model
and tokens; corrections as `form.translation.update`.

## Consequences

- A reviewer can switch the preview between the original and English, read English glosses
  under every label in the dictionary, and correct the English string by string in a Translation
  tab. Clinicians keep filling the original.
- The bundle grows by one entry per string (~100–300 on a typical form). It is excluded from
  refine prompts, so this costs no refine tokens.
- A translation can be wrong. It is labelled as a review aid everywhere it is shown and never
  feeds codes, scores or saved data, so an error misleads a reviewer at worst — the same exposure
  as reading a colleague's verbal translation — and is correctable in place.
- Pointer keys shift when a refine moves elements. Moved strings show as missing and are
  re-translated; their old entries are dropped on the next merge, so the bundle does not accumulate
  dead keys.
- **Not in scope:** clinicians filling a form in a language other than its source. The same
  `localizeDefinition` would serve the fill screen and both EMR renderers, but showing clinicians
  an AI translation is a clinical-safety decision of its own and is left to a follow-up.
