---
publish: true
description: "Binding form fields and answer options to SNOMED CT, LOINC and ICD-10 codes, and the clinician review workflow."
---

# Clinical Terminology Bindings

Map form fields — and individual answer options — to standard clinical codes
(SNOMED CT, LOINC, ICD-10), review them in the **Dictionary** panel, and store
the bindings inside the form definition itself. Epic: issue #133.

## Where bindings live

On the UI element, under the omf namespace:

- `options.omf.coding: OmfCoding[]` — the field (the question).
- `options.omf.optionCoding: { [enumCode]: OmfCoding[] }` — per answer option,
  keyed by the stored code (same key space as `optionPoints`/`optionLabels`).

`OmfCoding` is FHIR `Coding` shape plus provenance:
`{ system, code, display?, source: 'ai'|'human', confidence?, verified }`.

Chosen over a dataSchema keyword deliberately: Ajv runs strict in every engine
(API validation, React, Angular), so a custom keyword would need registering in
all of them, while the omf bag already flows through assembly, refine and both
renderers untouched. Renderers ignore bindings entirely — codes never render on
the form; the dictionary is their only UI.

Because bindings ride in the definition and every submission is pinned to its
exact form version, submitted answers are codified data retroactively and
forever — the basis for cross-form queries, FHIR export (#79) and registry
reporting (#137).

Bindings are also the **identity of a reading over time**. When a form is
filled repeatedly (q2h vitals) the previous-value chip and the flowsheet line
readings up by `system` + `code` first, so a field that is renamed, moved to
another section, or captured on a different form altogether still forms one
series; an unbound field falls back to its data path and loses its history the
moment it moves. See [ADR-005](../ADR/005-observation-history.md) and the
`omf.history` / `omf.unit` keys in [Form Builder](FORM-BUILDER.md).

## The standard data dictionary (ADR-008)

The **data dictionary** is the set of preferred codes forms should bind to, so the same question
carries the same code in every form and for every customer. See
[ADR-008](../ADR/008-standard-data-dictionary.md) for the reasoning.

- **Standard (global) entries.** About 1,000 LOINC codes and about 1,000 SNOMED CT concepts,
  curated and checked as active against a FHIR terminology server. Every organization can read
  them; only super admins can change them. They are seeded by data migrations generated from
  `apps/api/prisma/dictionary/{loinc,snomed}.json`.
- **Organization entries.** An organization's own codes, visible only to that organization. They
  can be LOINC, SNOMED CT or ICD-10 codes, codes from a **Local** code system (the organization's
  own codes under its own system URI), or extra synonyms on a standard code. An entry on a code that
  is already standard keeps the standard display and only adds synonyms. Tenant admins and form
  designers add, edit and retire them.
- **Retire, don't delete.** A retired entry leaves search and suggestions but stays listed under
  "Retired", because forms may still be bound to it.
- **Validation.** LOINC codes must have a valid check digit. SNOMED CT ids must have a valid
  Verhoeff check digit and be concept ids. ICD-10 codes must match the ICD-10 pattern. When a
  LOINC or ICD-10 code is in the loaded table, its display is filled in automatically.

The **Dictionary** page (`/dictionary` in the sidebar) lets anyone browse and search the dictionary
by system, source (standard / organization), category and status, with code counts per system.
Editors get **Add code**, which can look a code up by name, plus edit and retire.

**How it shapes coding.** Inline suggestions, code search in the form designer and the AI
**Suggest codes** pass all offer dictionary entries first — the organization's, then the standard ones — and then the full
reference source (the LOINC/ICD-10 tables, or the SNOMED terminology server when licensed). The
search results mark each hit as **Standard** or **Org**. The AI can still only choose among the
codes it is offered, so offering the standard code first is what makes the same label end up with
the same code.

To add standard codes, a super admin can use the page, or a developer can extend the JSON and
generate a **new** migration:

    cd apps/api && npx tsx scripts/build-dictionary-seed.ts loinc <timestamp>_dictionary_loinc_more --only <code>,<code>

`--only` writes just the new codes into the migration (the whole JSON is still validated). Never
edit an applied migration. The inserts are idempotent and never overwrite an existing row.

## The Dictionary panel

On the form preview page, the side panel has two tabs: **Refine with AI** and
**Dictionary**. The dictionary lists every field (from form-core's
`collectCodedItems`, so exports and embeddings see exactly what the panel
shows), grouped by section, with per-option rows under enum controls.

**Getting to a code — cheapest first:**

- **Inline suggestions (no AI).** Under every unmapped field and answer option,
  dashed chips show its best matches from the data dictionary; one click binds
  the code as `source: 'human', verified: true`. Only *exact* matches (the code,
  the concept's name or one of the organization's learned labels equals the
  label) and *strong* matches (every word of the label is a word of the concept,
  or every word of the concept is in the label — "Thrombophilia" for "Known
  thrombophilia") are offered; when an exact match exists, near-misses are
  hidden ("No" is not "No known allergy"). The system searched depends on what
  the field holds — see [below](#what-the-suggestion-pass-codes-with-what). A
  non-English form is searched with its English review translation
  ([ADR-007](../ADR/007-review-translation.md)). Served by
  `GET /api/forms/:id/coding/candidates` in one request for the whole form.
- **Search.** **Find code** opens one search box over every terminology the
  organization can use, already filled with the field's label (English when
  translated). Results from all systems are merged into one list — exact and
  strong matches first, partial word matches under their own heading — each with
  its system and a **Standard** / **Org** badge. Arrow keys and Enter pick; a
  chip filter narrows to LOINC, SNOMED CT or ICD-10.
- **Enter a code manually.** For a code the reviewer already knows. The code is
  checked while typing (LOINC check digit — with the corrected code suggested —
  SNOMED CT Verhoeff check digit and concept partition, ICD-10 pattern), and its
  name fills in from the dictionary when the code is in it.
- **AI** (per field) and **Suggest codes** (whole form) — the retrieve-then-select
  pass below; picks arrive as amber unverified chips.

**Reviewing:**

- **Approve** — flips an unverified binding (amber, typically `source: 'ai'`)
  to verified (green). Provenance is kept: an approved AI suggestion stays
  `source: 'ai', verified: true`. **Approve all** approves every unverified AI
  suggestion at ≥ 90 % confidence in one write.
- **Remove** — deletes a binding.
- **Repeated answers** — answer labels that recur across questions ("Yes",
  "No", "Unknown") are listed once with their suggested code; **Bind all** binds
  every unbound occurrence in one write, or **Other code…** searches.
- **Progress and filters** — a bar shows verified (green) and unverified
  (amber) coverage over every field and answer; **All / Unmapped / Needs review**
  and a text filter (label, section, English gloss, option or code) narrow the list.
- **Previous values** — on each **section header**, whether the fields in that section show the
  patient's earlier readings while filling (Inline · Popover · Off), written as `omf.history` on the
  Group; on each **field row**, the same control showing the effective value ("Inherit (Inline)")
  with an override, and a **Unit** box (UCUM) for numeric fields. An amber warning marks a field whose
  previous values are on but whose binding is not verified — its history breaks the next time the
  field is renamed or moved. See [ADR-006](../ADR/006-section-level-history.md).

**The dictionary learns.** When a binding becomes verified (picked, accepted or
approved), the field's label — and its English review translation — is saved as
an **organization synonym** of that code: on the organization's extension row for
a standard code, or on a new organization entry for a code that was not in the
dictionary yet (picked from the full LOINC table). The next form that asks the
same thing, in the same words or the same language, gets that code as an exact
inline suggestion. Learning only ever writes the acting organization's rows, only
for roles that may edit the dictionary (super admin, tenant admin, form designer),
skips labels the code already carries, never re-learns onto a retired entry, and
is audited `dictionary.entry.learn`. Learned synonyms are visible and editable on
the `/dictionary` page.

**Suggest codes** — the retrieve-then-select AI pass (#135): for every uncoded
field and answer (or, from a row's **AI** button, one field and its answers),
retrieval produces candidates — data dictionary first, then the full reference
source — and the model may only choose among them or decline; it can never invent
a code, and anything it returns that was not offered is dropped. Candidate search
uses the label the panel displays (UI label, else the dataSchema `title`, else
the property key — #156), or its English review translation; the model is also
shown the section and the field type. Large forms are sent in batches of 40, up
to 400 items per run (the result says how many were left over). Suggestions land
as amber unverified chips (with confidence) for approval, never overwrite
existing bindings, and are skipped below a 0.5 confidence floor. Audited
`form.coding.suggest`, metered `coding.suggest`.

## Loading LOINC

A curated starter set of **65 common observation codes** ships as data
migrations (`20260805110000_seed_terminology_starters`, then
`20260916090000_loinc_observation_starter`; both idempotent `ON CONFLICT DO
NOTHING`), so every environment — including production, where migrations run
on API boot — has working search, suggestions and history alignment for the
fields clinicians chart most: heart rate (several methods), respiratory rate,
temperature by site, blood pressure by position, oxygen saturation, FiO2 and O2
flow, weight/height/BMI/head and waist circumference, pain scores, Glasgow
Coma Scale and AVPU, urine output, point-of-care glucose, peak flow, ETCO2,
capillary refill, fetal heart rate, Apgar and Morse fall risk. The rows live in
`apps/api/prisma/loinc-starter.json`, which the dev seed loads; each code was
verified ACTIVE against LOINC 2.82 via the public FHIR terminology server, and
carries LOINC's own names plus the ward abbreviations searches use (SpO2, GCS,
AVPU, GRBS). It is still a subset.

For real coverage, download the official "LOINC Table File (CSV)" from
https://loinc.org (free account; the license — which also bars redistributing
the table — is accepted there) and load it:

    cd apps/api && npx tsx scripts/import-loinc.ts /path/to/Loinc.csv

Re-running upserts, so new LOINC releases load over old ones. This material
contains content from LOINC (https://loinc.org), © Regenstrief Institute,
Inc. and the LOINC Committee, under https://loinc.org/license.

**Against production**: Cloud Run has no shell, but the database is directly
reachable (see docs/deployment/GCP-CLOUD-RUN.md). Run the import from a
workstation, pointing `DATABASE_URL` at the production connection string:

    cd apps/api && DATABASE_URL='<production connection string>' \
      npx tsx scripts/import-loinc.ts /path/to/Loinc.csv

The same pattern works for `scripts/import-icd10.ts`.

## ICD-10 (#136)

Same pattern as LOINC with a public-domain source: download the CMS
"ICD-10-CM Order File" from https://www.cms.gov/medicare/coding-billing/icd-10-codes
and load it:

    cd apps/api && npx tsx scripts/import-icd10.ts /path/to/icd10cm_order_2026.txt

A handful of common category codes (diabetes, hypertension, asthma, CKD, IHD,
COPD) ship as starters via the same data migration as LOINC. ICD-10 search is
available to every tenant once loaded — no licensing gate.

## SNOMED CT and the licensing gate (#136)

SNOMED CT is member-country licensed, so it is DOUBLY gated, server-side:

1. **Operator**: configure `SNOMED_FHIR_URL` — a FHIR terminology server that
   hosts SNOMED (Snowstorm or Ontoserver, self-hosted with your national
   release, or a licensed hosted endpoint). Search uses
   `ValueSet/$expand?url=http://snomed.info/sct?fhir_vs&filter=...`, which all
   of them support. A down server degrades to empty results, never errors.
2. **Per tenant**: set `snomedEnabled: true` in the tenant's `settings` JSON
   for organizations whose country/affiliate license covers them (India is a
   member country — the national license is free). Without it, SNOMED search
   and suggestions refuse for that tenant and the dictionary shows why.

**The curated dictionary is not gated.** The standard SNOMED CT rows in the data dictionary contain
only concept ids and US-English preferred terms from the International Edition. That is Global
Patient Set (GPS) content, which SNOMED International lets every country store and display. So every
organization can search those rows and get suggestions from them, while the full terminology server
stays behind the two gates above. If an organization has curated rows but no server, the systems
report shows SNOMED as available with `full: false`, and the reason says "Standard dictionary only".

**Licensing notes for deployers.** SNOMED CT® is a registered trademark of SNOMED International.
The curated rows come from GPS content, © SNOMED International. SNOMED International asks GPS users
to register their use and has described the GPS licence differently over time (CC BY 4.0; in 2026,
CC BY-ND 4.0), so confirm the current terms for your deployment. The SNOMED seed is its own migration
(`*_dictionary_snomed_seed`) so it can be withheld without affecting anything else. A deployment in a
SNOMED member country (India among them) may use the full national release on a terminology server
under its national licence.

`GET /api/terminology/systems` reports, for each system, whether it is available and why not; how
many dictionary entries it has (`dictionary`); and whether the full source is searchable (`full`).
The search UI shows the reason exactly as the server gives it.

## What the suggestion pass codes with what

Inline suggestions and the AI pass pick systems from what the field holds:

| Field holds | Searched | Why |
| --- | --- | --- |
| A number | LOINC | A measurement or score is a LOINC observation. |
| Yes/no (checkbox) | SNOMED CT, then LOINC | "Diabetes" or "Smoker" names a condition or finding. |
| A choice, text or date | LOINC, then SNOMED CT | A question first; the concept it asks about second. |
| An answer option | SNOMED CT | Qualifier and finding concepts ("Yes", "Alert"). |

SNOMED CT comes from the curated dictionary for every organization, plus the
terminology server when the organization's SNOMED gate is open. Option bindings
write `optionCoding[<code>]` and appear nested in the dictionary like any other
option binding. **ICD-10** is search-only: diagnosis-shaped fields are a judgment
call the reviewer makes with the search box.

## Write path

`PATCH /api/forms/:id/coding` with `{ scope, optionCode?, coding[] }` replaces
that target's binding list (empty clears it). `PATCH /api/forms/:id/coding/batch`
with `{ items: [...] }` (up to 500) does the same for many targets in **one**
version save and one audit row — the panel uses it for every write, so bulk
actions never race each other; one invalid target rejects the whole batch. Same immutability rule as
refine: drafts are edited in place, published versions fork a new draft — and the
published version stays what clinicians fill until that draft is published from
the preview page (the Publish button reappears while a draft is pending). Every
write is audited (`form.coding.update`) with the acting user and the
`system|code|verified` list.

## Verification gate

`verified` is the clinical gate. Nothing downstream should treat an
unverified binding as authoritative; exports (#137) will carry the flag and
default to verified-only.
