---
"@openmedform/form-core": minor
---

Add review translation helpers (ADR-007): `collectTranslatableStrings`, `localizeDefinition`, `reviewTranslationStatus`, `mergeReviewTranslations`, `withoutReviewTranslations`, `carryReviewTranslations` and `detectScriptLanguage`. A non-English form keeps its source language as the single source of truth; an English translation of its display strings, keyed by JSON pointer in the `translations` bundle, can be applied for review without touching codes, rules or scoring.
