'use client';

/**
 * The clinical dictionary — every field (and answer option) of the form beside
 * its terminology bindings, with approve / remove / manual add (#134).
 *
 * Lives as a tab in the preview page's side panel, next to the chat: mapping
 * review is the same look-adjust-look loop as refining, and the reviewer needs
 * the rendered form in view to judge whether "Oxygen saturation (LOINC
 * 59408-5)" really is what this field asks.
 *
 * Codes never render on the form itself; this panel is their only UI. Rows
 * come from form-core's collectCodedItems so an EMR embedding or an export
 * sees exactly the same mapping this panel shows.
 */

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';
import {
  collectCodedItems,
  collectHistoryFields,
  resolveSchemaAtScope,
  type CodedItemRow,
  type HistoryField,
} from '@openmedform/form-core';
import type { OmfCoding, OmfHistoryOptions } from '@openmedform/form-schema-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AlertTriangle, BookMarked, Check, History, Loader2, Plus, Sparkles, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { localizeVersion, type ReviewTranslationView } from '@/hooks/use-review-translation';

/** The systems offered for manual binding; P2/P3 add search over them. */
const SYSTEMS = [
  { uri: 'http://loinc.org', label: 'LOINC' },
  { uri: 'http://snomed.info/sct', label: 'SNOMED CT' },
  { uri: 'http://hl7.org/fhir/sid/icd-10', label: 'ICD-10' },
] as const;

function systemLabel(uri: string): string {
  return SYSTEMS.find((s) => s.uri === uri)?.label ?? uri.replace(/^https?:\/\//, '');
}

interface DictionaryPanelProps {
  formId: string;
  dataSchema: unknown;
  uiSchema: unknown;
  /**
   * The review translation, when the form is not in English (ADR-007). Each
   * label then carries its English gloss, so a reviewer who cannot read the
   * source can judge whether a code fits what the field asks.
   */
  review?: ReviewTranslationView;
}

/** The English under an original label — omitted when there is none or it is identical. */
function Gloss({ text, original }: { text?: string; original: string }) {
  if (!text || text === original) return null;
  return (
    <span className="block text-xs font-normal italic text-sky-800" lang="en">
      {text}
    </span>
  );
}

interface CodingTarget {
  scope: string;
  optionCode?: string;
  current: OmfCoding[];
}

interface LoincSearchCandidate {
  code: string;
  display: string;
  /** Standard dictionary (org / global) first, then the full reference source (ADR-008). */
  origin?: 'tenant' | 'global' | 'reference';
}

/** Badge for a search hit's source — steers reviewers to the standard code. */
const ORIGIN_BADGE: Record<NonNullable<LoincSearchCandidate['origin']>, { label: string; className: string } | null> = {
  global: { label: 'Standard', className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' },
  tenant: { label: 'Org', className: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300' },
  reference: null,
};

interface SystemAvailability {
  system: 'loinc' | 'icd10' | 'snomed';
  available: boolean;
  reason?: string;
  loaded?: number;
  /** Standard-dictionary entries visible to this org. */
  dictionary?: number;
  /** Whether the full source (not just the dictionary) is searchable. */
  full?: boolean;
}

/** Which terminology systems this tenant can use — the SNOMED licensing gate. */
function useTerminologySystems() {
  return useQuery<SystemAvailability[]>({
    queryKey: ['terminology-systems'],
    queryFn: async () => (await api.get('/api/terminology/systems')).data,
    staleTime: 5 * 60_000,
  });
}

/** Code lookup for the add-code form — real codes from the chosen system. */
function useCodeSearch(system: string, query: string) {
  return useQuery<{ candidates: LoincSearchCandidate[] }>({
    queryKey: ['terminology-search', system, query],
    queryFn: async () => {
      const { data } = await api.get('/api/terminology/search', { params: { system, q: query } });
      return data;
    },
    enabled: query.trim().length >= 2 && !!system,
    staleTime: 60_000,
  });
}

const SYSTEM_KEY: Record<string, 'loinc' | 'icd10' | 'snomed'> = {
  'http://loinc.org': 'loinc',
  'http://hl7.org/fhir/sid/icd-10': 'icd10',
  'http://snomed.info/sct': 'snomed',
};

/**
 * The retrieve-then-select suggestion pass: AI picks codes for unmapped fields
 * from the loaded LOINC table only — it cannot invent one. Results arrive as
 * amber unverified chips for approval.
 */
function useSuggestCodes(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data } = await api.post<{ suggested: number; considered: number; skipped: string }>(
        `/api/forms/${formId}/coding/suggest`,
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
    },
  });
}

function useUpdateCoding(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { scope: string; optionCode?: string; coding: OmfCoding[] }) => {
      const { data } = await api.patch(`/api/forms/${formId}/coding`, input);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
    },
  });
}

/**
 * The Dictionary's other write (ADR-006): history on a section or a field, and
 * a field's unit. `target.pointer` addresses a Group — Groups have no scope.
 */
function useUpdateFieldMeta(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      target: { scope: string } | { pointer: string };
      history?: OmfHistoryOptions | null;
      unit?: string | null;
    }) => {
      const { data } = await api.patch(`/api/forms/${formId}/field-meta`, input);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
    },
  });
}

type HistoryChoice = 'inherit' | 'inline' | 'popover' | 'none';

/** The `omf.history` a layout element carries itself, read by its JSON pointer. */
function ownHistoryAtPointer(uiSchema: unknown, pointer: string | undefined): OmfHistoryOptions | undefined {
  if (pointer === undefined) return undefined;
  let node: unknown = (uiSchema as { layout?: unknown })?.layout ?? uiSchema;
  for (const seg of pointer.split('/').filter(Boolean)) {
    if (!node || typeof node !== 'object') return undefined;
    node = seg === 'elements' ? (node as { elements?: unknown }).elements : Array.isArray(node) ? node[Number(seg)] : undefined;
  }
  const h = (node as { options?: { omf?: { history?: OmfHistoryOptions } } } | undefined)?.options?.omf?.history;
  return h && typeof h.show === 'string' ? h : undefined;
}

const HISTORY_LABEL: Record<Exclude<HistoryChoice, 'inherit'>, string> = {
  inline: 'Inline',
  popover: 'Popover',
  none: 'Off',
};

/**
 * "Previous values" selector. On a section header it writes the Group's
 * `omf.history`; on a field it writes an override, "Inherit" clearing it so the
 * section's setting (shown in the option label) applies again.
 */
function HistorySelect({
  value,
  inheritedFrom,
  onChange,
  busy,
  compact,
}: {
  value: HistoryChoice;
  /** What "Inherit" would resolve to, for the option label. */
  inheritedFrom?: OmfHistoryOptions;
  onChange: (choice: HistoryChoice) => void;
  busy: boolean;
  compact?: boolean;
}) {
  const inheritLabel = inheritedFrom
    ? `Inherit (${HISTORY_LABEL[inheritedFrom.show === 'none' ? 'none' : inheritedFrom.show]})`
    : compact
      ? 'Inherit'
      : 'Not set';
  return (
    <label className="inline-flex items-center gap-1 text-xs text-muted-foreground" title="Previous values: whether this shows the patient's earlier readings while filling (ADR-006).">
      <History className="h-3 w-3" />
      {!compact && <span>Previous values</span>}
      <select
        className="h-6 rounded border bg-background px-1 text-xs text-foreground disabled:opacity-50"
        value={value}
        disabled={busy}
        onChange={(e) => onChange(e.target.value as HistoryChoice)}
      >
        <option value="inherit">{inheritLabel}</option>
        <option value="inline">Inline</option>
        <option value="popover">Popover</option>
        <option value="none">Off</option>
      </select>
    </label>
  );
}

/** Unit box for a numeric field — UCUM code, shown as its symbol on the form. */
function UnitInput({ value, onCommit, busy }: { value: string; onCommit: (unit: string) => void; busy: boolean }) {
  const [draft, setDraft] = useState(value);
  // A refreshed definition (after any write) re-seeds the draft.
  useEffect(() => setDraft(value), [value]);
  return (
    <label className="inline-flex items-center gap-1 text-xs text-muted-foreground" title="UCUM unit code, e.g. mm[Hg], Cel, /min, %. Shown as its symbol (mmHg, °C).">
      Unit
      <Input
        className="h-6 w-24 px-1 text-xs"
        placeholder="mm[Hg]"
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft.trim() !== value) onCommit(draft.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
    </label>
  );
}

function CodingChip({
  coding,
  onApprove,
  onRemove,
  busy,
}: {
  coding: OmfCoding;
  onApprove: () => void;
  onRemove: () => void;
  busy: boolean;
}) {
  return (
    <span
      className={
        'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs ' +
        (coding.verified
          ? 'border-green-200 bg-green-50 text-green-900'
          : 'border-amber-200 bg-amber-50 text-amber-900')
      }
      title={coding.display}
    >
      <span className="font-medium">{systemLabel(coding.system)}</span>
      <span className="font-mono">{coding.code}</span>
      {coding.display && <span className="truncate opacity-80">{coding.display}</span>}
      {coding.verified ? (
        <Check className="h-3 w-3 shrink-0" aria-label="Verified" />
      ) : (
        <>
          <span className="opacity-70">
            {coding.source === 'ai'
              ? `AI${typeof coding.confidence === 'number' ? ` ${Math.round(coding.confidence * 100)}%` : ''}`
              : 'unverified'}
          </span>
          <button
            type="button"
            className="rounded px-1 font-medium underline-offset-2 hover:underline disabled:opacity-50"
            onClick={onApprove}
            disabled={busy}
          >
            Approve
          </button>
        </>
      )}
      <button
        type="button"
        className="opacity-60 hover:opacity-100 disabled:opacity-30"
        onClick={onRemove}
        disabled={busy}
        aria-label="Remove binding"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}

function AddCodeForm({
  onSubmit,
  onCancel,
  busy,
  systems,
}: {
  onSubmit: (coding: OmfCoding) => void;
  onCancel: () => void;
  busy: boolean;
  systems: SystemAvailability[];
}) {
  const [system, setSystem] = useState<string>(SYSTEMS[0].uri);
  const [code, setCode] = useState('');
  const [display, setDisplay] = useState('');
  const [search, setSearch] = useState('');
  const systemKey = SYSTEM_KEY[system];
  const availability = systems.find((s) => s.system === systemKey);
  const searchable = availability?.available === true;
  const results = useCodeSearch(searchable ? systemKey : '', search);

  return (
    <div className="mt-1 space-y-1.5">
      {searchable ? (
        <div>
          <Input
            className="h-7 w-full text-xs"
            placeholder={`Search ${systemLabel(system)} by name…`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search.trim().length >= 2 && (
            <div className="mt-1 max-h-32 overflow-y-auto rounded-md border bg-background text-xs">
              {(results.data?.candidates ?? []).map((c) => (
                <button
                  key={c.code}
                  type="button"
                  className="block w-full truncate px-2 py-1 text-left hover:bg-muted"
                  onClick={() => {
                    setCode(c.code);
                    setDisplay(c.display);
                    setSearch('');
                  }}
                >
                  {c.origin && ORIGIN_BADGE[c.origin] && (
                    <span
                      className={`mr-1 rounded px-1 py-px text-[10px] font-medium ${ORIGIN_BADGE[c.origin]!.className}`}
                    >
                      {ORIGIN_BADGE[c.origin]!.label}
                    </span>
                  )}
                  <span className="font-mono">{c.code}</span> {c.display}
                </button>
              ))}
              {results.data && results.data.candidates.length === 0 && (
                <p className="px-2 py-1 italic text-muted-foreground">No matches.</p>
              )}
            </div>
          )}
          {/* Searchable, but only the curated dictionary (e.g. SNOMED without a
              licensed terminology server) — say so, verbatim from the server. */}
          {availability?.reason && (
            <p className="mt-0.5 text-[11px] italic text-muted-foreground">{availability.reason}</p>
          )}
        </div>
      ) : (
        /* The gate, verbatim from the server: why this system cannot be
           searched here (unloaded table, or SNOMED licensing). Manual code
           entry below still works — the operator may know a code offline. */
        availability?.reason && (
          <p className="text-xs italic text-muted-foreground">{availability.reason}</p>
        )
      )}
      <div className="flex flex-wrap items-center gap-1.5">
      <select
        className="h-7 rounded-md border bg-background px-1.5 text-xs"
        value={system}
        onChange={(e) => setSystem(e.target.value)}
        aria-label="Terminology system"
      >
        {SYSTEMS.map((s) => (
          <option key={s.uri} value={s.uri}>
            {s.label}
          </option>
        ))}
      </select>
      <Input
        className="h-7 w-28 text-xs"
        placeholder="Code"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <Input
        className="h-7 w-40 text-xs"
        placeholder="Display (optional)"
        value={display}
        onChange={(e) => setDisplay(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        className="h-7 text-xs"
        disabled={!code.trim() || busy}
        onClick={() =>
          onSubmit({
            system,
            code: code.trim(),
            ...(display.trim() ? { display: display.trim() } : {}),
            source: 'human',
            verified: true,
          })
        }
      >
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Add'}
      </Button>
      <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={onCancel}>
        Cancel
      </Button>
      </div>
    </div>
  );
}

function BindingList({
  target,
  update,
  addKey,
  openAdd,
  setOpenAdd,
  systems,
}: {
  target: CodingTarget;
  update: ReturnType<typeof useUpdateCoding>;
  addKey: string;
  openAdd: string | null;
  setOpenAdd: (key: string | null) => void;
  systems: SystemAvailability[];
}) {
  const busy = update.isPending;
  const write = (coding: OmfCoding[]) =>
    update.mutate({ scope: target.scope, optionCode: target.optionCode, coding });

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {target.current.length === 0 && openAdd !== addKey && (
        <span className="text-xs italic text-muted-foreground">Not mapped</span>
      )}
      {target.current.map((coding, i) => (
        <CodingChip
          key={`${coding.system}|${coding.code}`}
          coding={coding}
          busy={busy}
          onApprove={() =>
            write(target.current.map((c, j) => (j === i ? { ...c, verified: true } : c)))
          }
          onRemove={() => write(target.current.filter((_, j) => j !== i))}
        />
      ))}
      {openAdd === addKey ? (
        <AddCodeForm
          busy={busy}
          systems={systems}
          onCancel={() => setOpenAdd(null)}
          onSubmit={(coding) => {
            write([...target.current, coding]);
            setOpenAdd(null);
          }}
        />
      ) : (
        <button
          type="button"
          className="inline-flex items-center gap-0.5 text-xs text-primary underline-offset-2 hover:underline"
          onClick={() => setOpenAdd(addKey)}
        >
          <Plus className="h-3 w-3" /> Add code
        </button>
      )}
    </div>
  );
}

export function ClinicalDictionaryPanel({ formId, dataSchema, uiSchema, review }: DictionaryPanelProps) {
  const update = useUpdateCoding(formId);
  const meta = useUpdateFieldMeta(formId);
  const suggest = useSuggestCodes(formId);
  const { data: systems = [] } = useTerminologySystems();
  const [openAdd, setOpenAdd] = useState<string | null>(null);

  const rows: CodedItemRow[] = useMemo(
    () => (uiSchema ? collectCodedItems(uiSchema as never, dataSchema) : []),
    [uiSchema, dataSchema],
  );

  // The same rows over the English-localized definition: same scopes, same
  // option codes, only the labels differ — so they line up one to one.
  const english = useMemo(() => {
    if (!review || !uiSchema) return undefined;
    const localized = localizeVersion({ dataSchema, uiSchema, translations: review.bundle }, review.sourceLanguage);
    if (localized.uiSchema === uiSchema && localized.dataSchema === dataSchema) return undefined;
    const byScope = new Map<string, { label: string; section?: string; options: Map<string, string> }>();
    for (const row of collectCodedItems(localized.uiSchema as never, localized.dataSchema)) {
      byScope.set(row.scope, {
        label: row.label,
        section: row.section,
        options: new Map((row.options ?? []).map((o) => [o.code, o.label])),
      });
    }
    return byScope;
  }, [review, uiSchema, dataSchema]);

  // Effective history per field after section inheritance (ADR-006), keyed by
  // the index-free data path — the same resolution the renderers use.
  const historyByPath = useMemo(() => {
    if (!uiSchema) return new Map<string, HistoryField>();
    return new Map(
      collectHistoryFields({ dataSchema: dataSchema as never, uiSchema: uiSchema as never }).map((f) => [f.key, f]),
    );
  }, [uiSchema, dataSchema]);

  const isNumeric = (scope: string): boolean => {
    const schema = dataSchema ? resolveSchemaAtScope(dataSchema as never, scope) : undefined;
    const t = schema?.type;
    return t === 'number' || t === 'integer' || (Array.isArray(t) && (t.includes('number') || t.includes('integer')));
  };

  const mapped = rows.filter(
    (r) => r.coding.length > 0 || r.options?.some((o) => o.coding.length > 0),
  ).length;

  let lastSection: string | undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <span>
          {rows.length} field{rows.length === 1 ? '' : 's'} · {mapped} mapped ·{' '}
          <span title="Codes are stored inside the form definition and travel with every submission.">
            SNOMED / LOINC / ICD
          </span>
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => suggest.mutate()}
          disabled={suggest.isPending}
          title="AI picks LOINC codes for unmapped fields — only from the loaded LOINC table, never invented. Suggestions appear unverified for your approval."
        >
          {suggest.isPending ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
          ) : (
            <Sparkles className="mr-1 h-3 w-3" />
          )}
          Suggest codes
        </Button>
      </div>
      {suggest.isSuccess && (
        <p className="border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
          {suggest.data.suggested > 0
            ? `${suggest.data.suggested} suggestion${suggest.data.suggested === 1 ? '' : 's'} added (of ${suggest.data.considered} fields considered) — review the amber chips and approve.`
            : suggest.data.skipped || 'No confident suggestions found.'}
        </p>
      )}
      {suggest.isError && (
        <p className="border-b bg-red-50 px-4 py-1.5 text-xs text-red-900">
          {(suggest.error as { response?: { data?: { message?: string } } })?.response?.data
            ?.message ?? 'Suggestion failed.'}
        </p>
      )}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {rows.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">
            This form has no fields yet.
          </p>
        )}
        {rows.map((row) => {
          const field = historyByPath.get(row.path);
          const sectionOwn = ownHistoryAtPointer(uiSchema, row.sectionPointer);
          const sectionHeader =
            row.section !== lastSection ? (
              <div className="flex items-center justify-between gap-2 pt-1">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground/70">
                  {row.section}
                  {row.section && (
                    <Gloss text={english?.get(row.scope)?.section} original={row.section} />
                  )}
                </p>
                {row.sectionPointer !== undefined && (
                  <HistorySelect
                    value={sectionOwn ? sectionOwn.show : 'inherit'}
                    onChange={(choice) =>
                      meta.mutate({
                        target: { pointer: row.sectionPointer as string },
                        history: choice === 'inherit' ? null : { show: choice },
                      })
                    }
                    busy={meta.isPending}
                  />
                )}
              </div>
            ) : null;
          lastSection = row.section;
          const ownHistory = field && field.history && !field.historyInherited ? field.history : undefined;
          const effectiveOn = field?.history && field.history.show !== 'none';
          const unverified = effectiveOn && !row.coding.some((c) => c.verified);
          return (
            <div key={row.scope} className="space-y-1">
              {sectionHeader}
              <div className="rounded-md border p-2">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium">
                    {row.label}
                    {unverified && (
                      <span
                        className="ml-1 inline-flex items-center text-amber-600"
                        title="Previous values are on for this field but it has no verified code. Its history will break the next time the field is renamed or moved — bind it."
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <Gloss text={english?.get(row.scope)?.label} original={row.label} />
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <HistorySelect
                      compact
                      value={ownHistory ? ownHistory.show : 'inherit'}
                      inheritedFrom={field?.historyInherited ? field.history : undefined}
                      onChange={(choice) =>
                        meta.mutate({
                          target: { scope: row.scope },
                          history: choice === 'inherit' ? null : { show: choice },
                        })
                      }
                      busy={meta.isPending}
                    />
                    {isNumeric(row.scope) && (
                      <UnitInput
                        value={field?.unit ?? ''}
                        busy={meta.isPending}
                        onCommit={(unit) => meta.mutate({ target: { scope: row.scope }, unit: unit || null })}
                      />
                    )}
                  </div>
                </div>
                <BindingList
                  target={{ scope: row.scope, current: row.coding }}
                  update={update}
                  addKey={row.scope}
                  openAdd={openAdd}
                  setOpenAdd={setOpenAdd}
                  systems={systems}
                />
                {row.options && (
                  <div className="mt-2 space-y-1.5 border-l pl-3">
                    {row.options.map((option) => (
                      <div key={option.code}>
                        <p className="text-xs text-muted-foreground">
                          {option.label}
                          <Gloss text={english?.get(row.scope)?.options.get(option.code)} original={option.label} />
                        </p>
                        <BindingList
                          target={{
                            scope: row.scope,
                            optionCode: option.code,
                            current: option.coding,
                          }}
                          update={update}
                          addKey={`${row.scope}::${option.code}`}
                          openAdd={openAdd}
                          setOpenAdd={setOpenAdd}
                          systems={systems}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {update.isError && (
          <p className="text-xs text-destructive">
            {update.error instanceof Error ? update.error.message : 'Could not save the binding.'}
          </p>
        )}
        {meta.isError && (
          <p className="text-xs text-destructive">
            {(meta.error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
              'Could not save the history setting.'}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
        <BookMarked className="h-3.5 w-3.5" />
        Approving marks a code as clinically verified. Codes, previous-values settings and units are
        stored in the form definition and audited.
      </div>
    </div>
  );
}
