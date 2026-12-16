---
publish: true
description: "Why OpenMedForm ships a curated global SNOMED CT and LOINC dictionary that each organization can extend, and how search and AI coding suggestions prefer it so the same field gets the same code everywhere."
---

# ADR-008: Standard data dictionary — a global curated set, extended per organization

## Status
Accepted (2026-12-16).

## Context

Terminology bindings (`omf.coding`, `omf.optionCoding` — see
[Clinical Terminology Bindings](../features/CLINICAL-TERMINOLOGY.md)) were only as uniform as the
search that produced them. Code search and the AI suggestion pass drew from the full reference
sources: an operator-loaded LOINC table (up to ~100,000 codes), the ICD-10-CM order file, and for
SNOMED CT a licensed FHIR terminology server. With that much choice, "heart rate" was bound to
`8867-4` on one form, `8889-8` on another and `8893-0` on a third, depending on wording and on
what the model happened to pick. Data from different forms, and from different customers, did not
line up — which defeats the point of coding it.

Two further gaps:

- **No organization layer.** A hospital could not record "these are the codes we use", add its own
  local codes, or teach search its own abbreviations (GRBS, CBG, TLC).
- **SNOMED was all-or-nothing.** Without a licensed terminology server and a per-tenant
  entitlement, a tenant had no SNOMED at all — not even for "Yes", "No" or "Unknown" as answer
  options.

## Decision

Add a **standard data dictionary**: the preferred codes forms should bind to, in one table
(`dictionary_entry`) with two layers.

1. **Global dictionary** (`tenant_id` NULL) — about 1,000 LOINC codes (vital signs, anthropometry,
   common laboratory tests, assessment instruments and their items, social history) and about
   1,000 SNOMED CT concepts (answer-option qualifiers, common disorders, findings, procedures, body
   structures, allergies). Visible to every organization and managed by `SUPER_ADMIN` only. Seeded
   by data migrations generated from `apps/api/prisma/dictionary/*.json`. Every code was checked as
   active against a FHIR terminology server when it was curated.
2. **Organization extension** (`tenant_id` set) — an organization's own codes, including codes from
   a **LOCAL** code system identified by its own URI, or extra synonyms on a global code. Managed by
   `TENANT_ADMIN` and `FORM_DESIGNER` and never visible to other organizations. A row on a code that
   is already global only adds synonyms: the global display wins, so the code reads the same for
   every customer.

**Search and suggestions prefer the dictionary.** `GET /api/terminology/search` and the
suggestion pass (`POST /api/forms/:id/coding/suggest`) return the organization's entries and the
global entries first, tagged `origin: 'tenant' | 'global'`. The full reference source fills the
rest (`origin: 'reference'`). Because the AI still only chooses among the candidates it is offered,
offering the standard code first is what makes the same label converge on the same code.

**Entries are retired, never deleted.** Forms may still bind a code; retiring it only removes it from
search and suggestions.

**Codes are validated by shape.** LOINC codes need a valid Mod 10 check digit. SNOMED CT ids need a
valid Verhoeff check digit and the concept partition. ICD-10 codes must match the ICD-10 pattern.
For an organization's LOINC or ICD-10 code that is in the loaded table, the display is filled in from
the table.

**A page to browse and manage it.** `/dictionary` in the web app lists entries by system, source,
category and status, with search; editors can add, edit and retire entries.

### SNOMED CT licensing

SNOMED CT is licensed per member country, and this repository is public. The global SNOMED rows are
therefore limited to **concept ids and their US-English preferred terms from the International
Edition**. That is the content of the SNOMED CT Global Patient Set (GPS), which SNOMED International
publishes free of charge for use in every country — member or not — to store, display and exchange
coded data. On that basis:

- the curated SNOMED rows are searchable by **every** organization;
- the **full** SNOMED search (the FHIR terminology server) stays gated exactly as before, by
  `SNOMED_FHIR_URL` plus the per-tenant `snomedEnabled` setting, because it serves the whole
  terminology under the deployer's national licence.

The SNOMED seed is a separate migration from the LOINC seed, so it can be withheld from a deployment
without touching anything else. SNOMED International has described the GPS licence differently over
time (CC BY 4.0, and in 2026 CC BY-ND 4.0); deployers should confirm the current GPS terms, and
register their use with SNOMED International as the GPS asks. Attribution notices are in the seed
migration and on the dictionary page.

## Consequences

- The same concept gets the same code across forms and organizations, as long as reviewers accept the
  standard candidate. Uniformity is encouraged, not enforced: any code from the reference source can
  still be bound by hand.
- Every organization has basic SNOMED coding (answer options in particular) without a terminology
  server; full SNOMED still needs one.
- Adding to the global set is a `SUPER_ADMIN` action at runtime, or a new generated migration in the
  repository. Applied migrations are never edited, and the seed inserts are idempotent, so a runtime
  edit to a global row is not overwritten.
- Dictionary writes are audited (`dictionary.entry.create`, `.update`, `.retire`, `.restore`).
- Not covered by this decision: value sets per field and mappings between systems. The dictionary is
  the foundation those would build on. (Label → code memory was added later — see the amendment.)

## Amendment (2026-12-16): the dictionary learns from verified bindings

Reviewers kept re-mapping the same wording form after form, and a curated name rarely matches a
form's label word for word ("Personal history of VTE" vs "History of thromboembolism of vein"). So
when a binding becomes **verified** in the Dictionary panel, the field's label (and its English review
translation, [ADR-007](./007-review-translation.md)) is stored as an **organization synonym** of that
code:

- on the organization's extension row when the code is standard (the global row is never touched);
- on a new organization entry when the code was not in the dictionary (bound from the full LOINC
  table), so the organization's dictionary grows with the codes it actually uses.

A label that is a whole synonym ranks as an **exact** match, so the next form that asks the same
thing, in the same words or language, gets that code as a one-click inline suggestion. Learning is
per organization (it never leaks across tenants), only for roles that may edit the organization's
dictionary, skips labels the code already carries, never re-learns onto a retired entry, is
best-effort (a failure never fails the binding) and is audited `dictionary.entry.learn`. Learned
synonyms are ordinary synonyms: visible and editable on `/dictionary`, and retiring the entry stops
them.

The same change gave search results a `match` quality (`exact` / `strong` / `partial`) and made the
panel offer exact and strong dictionary matches inline, without AI, under every unmapped field —
see [Clinical Terminology](../features/CLINICAL-TERMINOLOGY.md#the-dictionary-panel).
