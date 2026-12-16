'use client';

/**
 * The clinical dictionary — every field (and answer option) of the form beside
 * its terminology bindings (#134, ADR-008).
 *
 * Lives as a tab in the preview page's side panel, next to the chat: mapping
 * review is the same look-adjust-look loop as refining, and the reviewer needs
 * the rendered form in view to judge whether "Oxygen saturation (LOINC
 * 59408-5)" really is what this field asks.
 *
 * Three ways to a code, cheapest first:
 *  1. Inline suggestions — exact/strong matches from the standard dictionary,
 *     shown under every unmapped field and answer; one click binds (no AI).
 *  2. Search — one box over every terminology the org can use, opened with
 *     the field's label; or a checked manual entry.
 *  3. Suggest codes (AI) — for the whole form or one field; the model only
 *     chooses among retrieved candidates, and its picks arrive unverified.
 *
 * Verified bindings teach the org dictionary the field's label (server-side),
 * so the next form that asks the same thing gets it as an exact suggestion.
 *
 * Codes never render on the form itself; this panel is their only UI. Rows
 * come from form-core's collectCodedItems so an EMR embedding or an export
 * sees exactly the same mapping this panel shows.
 */

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
import {
  AlertTriangle,
  BookMarked,
  Check,
  CheckCheck,
  History,
  Loader2,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { localizeVersion, type ReviewTranslationView } from '@/hooks/use-review-translation';
import {
  CodeSearch,
  ORIGIN_BADGE,
  SYSTEM_SHORT,
  type SearchCandidate,
  type SystemAvailability,
} from './dictionary-code-search';
import { SYSTEM_LABEL, SYSTEM_URI, systemKeyOf, type SystemKey } from '@/lib/terminology-codes';

function systemLabel(uri: string): string {
  const key = systemKeyOf(uri);
  return key ? SYSTEM_LABEL[key] : uri.replace(/^https?:\/\//, '');
}

/** AI suggestions at or above this confidence can be approved in bulk. */
const BULK_APPROVE_FLOOR = 0.9;

interface DictionaryPanelProps {
  formId: string;
  dataSchema: unknown;
  uiSchema: unknown;
  /**
   * The review translation, when the form is not in English (ADR-007). Each
   * label then carries its English gloss, so a reviewer who cannot read the
   * source can judge whether a code fits what the field asks — and search
   * opens with the English label.
   */
  review?: ReviewTranslationView;
}

/** One write: the complete new binding list of a field or one answer option. */
interface CodingWrite {
  scope: string;
  optionCode?: string;
  coding: OmfCoding[];
}

/** A dictionary match offered inline, tagged with its system. */
interface InlineCandidate extends SearchCandidate {
  system: SystemKey;
}

const itemKey = (scope: string, optionCode?: string) =>
  optionCode !== undefined ? `${scope}::${optionCode}` : scope;

/** Which terminology systems this tenant can use — the SNOMED licensing gate. */
function useTerminologySystems() {
  return useQuery<SystemAvailability[]>({
    queryKey: ['terminology-systems'],
    queryFn: async () => (await api.get('/api/terminology/systems')).data,
    staleTime: 5 * 60_000,
  });
}

/**
 * Inline suggestions for every uncoded item. Keyed on the form's shape so a
 * refine (new fields, new labels) refetches; coding writes invalidate it.
 */
function useCodingCandidates(formId: string, shapeKey: string) {
  return useQuery<Map<string, InlineCandidate[]>>({
    queryKey: ['coding-candidates', formId, shapeKey],
    queryFn: async () => {
      const { data } = await api.get<{
        items: Array<{ scope: string; optionCode?: string; candidates: InlineCandidate[] }>;
      }>(`/api/forms/${formId}/coding/candidates`);
      return new Map(data.items.map((i) => [itemKey(i.scope, i.optionCode), i.candidates]));
    },
    staleTime: 5 * 60_000,
    enabled: !!shapeKey,
  });
}

/**
 * The retrieve-then-select AI pass, for the whole form or (with `scope`) one
 * field and its answers. It picks only among retrieved real codes; results
 * arrive as amber unverified chips for approval.
 */
function useSuggestCodes(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { scope?: string } = {}) => {
      const { data } = await api.post<{
        suggested: number;
        considered: number;
        skipped: string;
        truncated?: number;
      }>(`/api/forms/${formId}/coding/suggest`, input.scope ? { scope: input.scope } : {});
      return { ...data, scope: input.scope };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
      queryClient.invalidateQueries({ queryKey: ['coding-candidates', formId] });
    },
  });
}

/** Every binding write goes through the batch endpoint — one version save. */
function useWriteCoding(formId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (items: CodingWrite[]) => {
      const { data } = await api.patch<{ learned?: number }>(`/api/forms/${formId}/coding/batch`, { items });
      return { ...data, count: items.length };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['form', formId] });
      queryClient.invalidateQueries({ queryKey: ['coding-candidates', formId] });
      if (data.learned) {
        // Learned synonyms change what search and the /dictionary page show.
        queryClient.invalidateQueries({ queryKey: ['terminology-search'] });
        queryClient.invalidateQueries({ queryKey: ['dictionary'] });
      }
    },
  });
}

/** Systems to try first for a field, from what it holds (mirrors the API). */
function preferredSystems(dataSchema: unknown, scope: string): SystemKey[] {
  const schema = dataSchema ? (resolveSchemaAtScope(dataSchema as never, scope) as Record<string, unknown> | undefined) : undefined;
  const t = schema?.type;
  const types = Array.isArray(t) ? t : [t];
  const value = (types.includes('array') ? (schema?.items as Record<string, unknown> | undefined) : schema) ?? {};
  if (Array.isArray(value.enum) || Array.isArray(value.oneOf)) return ['loinc', 'snomed'];
  if (types.includes('number') || types.includes('integer')) return ['loinc'];
  if (types.includes('boolean')) return ['snomed', 'loinc'];
  return ['loinc', 'snomed'];
}

/** A cheap, stable fingerprint of the form's codable shape. */
function shapeFingerprint(rows: CodedItemRow[]): string {
  let h = 5381;
  const text = rows
    .map((r) => `${r.scope}|${r.label}|${(r.options ?? []).map((o) => `${o.code}=${o.label}`).join(',')}`)
    .join(';');
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${rows.length}:${h}`;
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
      <span className="whitespace-nowrap font-mono">{coding.code}</span>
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

/** One-click dictionary matches under an unmapped item (no AI). */
function SuggestionChips({
  candidates,
  onAccept,
  busy,
}: {
  candidates: InlineCandidate[];
  onAccept: (c: InlineCandidate) => void;
  busy: boolean;
}) {
  return (
    <>
      {candidates.map((c) => (
        <button
          key={`${c.system}|${c.code}`}
          type="button"
          disabled={busy}
          onClick={() => onAccept(c)}
          title={`${c.match === 'exact' ? 'Exact' : 'Close'} match in the ${
            c.origin === 'tenant' ? "organization's" : c.origin === 'global' ? 'standard' : 'reference'
          } dictionary — click to bind as verified.`}
          className="inline-flex max-w-full items-center gap-1 rounded-md border border-dashed border-primary/50 bg-primary/5 px-2 py-1 text-xs text-foreground hover:border-primary hover:bg-primary/10 disabled:opacity-50"
        >
          <Plus className="h-3 w-3 shrink-0 text-primary" />
          <span className="font-medium">{SYSTEM_SHORT[c.system]}</span>
          <span className="whitespace-nowrap font-mono">{c.code}</span>
          <span className="truncate opacity-80">{c.display}</span>
          {c.origin && ORIGIN_BADGE[c.origin] && (
            <span className={`shrink-0 rounded px-1 py-px text-[10px] font-medium ${ORIGIN_BADGE[c.origin]!.className}`}>
              {ORIGIN_BADGE[c.origin]!.label}
            </span>
          )}
        </button>
      ))}
    </>
  );
}

function BindingList({
  scope,
  optionCode,
  current,
  write,
  busy,
  open,
  setOpen,
  suggestions,
  searchText,
  preferred,
  systems,
  onSuggestAi,
  aiBusy,
}: {
  scope: string;
  optionCode?: string;
  current: OmfCoding[];
  write: (items: CodingWrite[]) => void;
  busy: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  suggestions: InlineCandidate[];
  searchText: string;
  preferred: SystemKey[];
  systems: SystemAvailability[];
  /** Fields only: run the AI pass on this one field and its answers. */
  onSuggestAi?: () => void;
  aiBusy?: boolean;
}) {
  const set = (coding: OmfCoding[]) => write([{ scope, ...(optionCode !== undefined ? { optionCode } : {}), coding }]);
  const fresh = suggestions.filter((s) => !current.some((c) => c.code === s.code && systemKeyOf(c.system) === s.system));

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {current.length === 0 && !open && fresh.length === 0 && (
        <span className="text-xs italic text-muted-foreground">Not mapped</span>
      )}
      {current.map((coding, i) => (
        <CodingChip
          key={`${coding.system}|${coding.code}`}
          coding={coding}
          busy={busy}
          onApprove={() => set(current.map((c, j) => (j === i ? { ...c, verified: true } : c)))}
          onRemove={() => set(current.filter((_, j) => j !== i))}
        />
      ))}
      {current.length === 0 && !open && (
        <SuggestionChips
          candidates={fresh}
          busy={busy}
          onAccept={(c) =>
            set([{ system: SYSTEM_URI[c.system], code: c.code, display: c.display, source: 'human', verified: true }])
          }
        />
      )}
      {open ? (
        <CodeSearch
          systems={systems}
          initialQuery={searchText}
          preferred={preferred}
          busy={busy}
          onCancel={() => setOpen(false)}
          onPick={(coding) => {
            if (!current.some((c) => c.system === coding.system && c.code === coding.code)) {
              set([...current, coding]);
            }
            setOpen(false);
          }}
        />
      ) : (
        <span className="inline-flex items-center gap-2">
          <button
            type="button"
            className="inline-flex items-center gap-0.5 text-xs text-primary underline-offset-2 hover:underline"
            onClick={() => setOpen(true)}
          >
            <Search className="h-3 w-3" /> {current.length > 0 || fresh.length > 0 ? 'Search' : 'Find code'}
          </button>
          {onSuggestAi && (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
              onClick={onSuggestAi}
              disabled={aiBusy}
              title="Ask AI to pick codes for this field and its answers — only among real retrieved codes. Arrives unverified."
            >
              {aiBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />} AI
            </button>
          )}
        </span>
      )}
    </div>
  );
}

/** Answer labels that repeat across fields ("Yes", "No"…) with any unbound occurrence. */
interface RepeatedAnswer {
  label: string;
  members: Array<{ scope: string; optionCode: string; coding: OmfCoding[] }>;
  unbound: number;
  candidates: InlineCandidate[];
}

function RepeatedAnswers({
  groups,
  write,
  busy,
  systems,
}: {
  groups: RepeatedAnswer[];
  write: (items: CodingWrite[]) => void;
  busy: boolean;
  systems: SystemAvailability[];
}) {
  const [searching, setSearching] = useState<string | null>(null);
  const bindAll = (group: RepeatedAnswer, coding: OmfCoding) =>
    write(
      group.members
        .filter((m) => m.coding.length === 0)
        .map((m) => ({ scope: m.scope, optionCode: m.optionCode, coding: [coding] })),
    );
  if (groups.length === 0) return null;
  return (
    <div className="space-y-1.5 rounded-md border border-primary/30 bg-primary/5 p-2">
      <p className="text-xs font-semibold">Repeated answers</p>
      <p className="text-[11px] text-muted-foreground">
        Bind an answer once for every question that offers it.
      </p>
      {groups.map((g) => (
        <div key={g.label} className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="min-w-16 font-medium">
            {g.label} <span className="font-normal text-muted-foreground">×{g.unbound}</span>
          </span>
          {searching === g.label ? (
            <CodeSearch
              systems={systems}
              initialQuery={g.label}
              preferred={['snomed']}
              busy={busy}
              onCancel={() => setSearching(null)}
              onPick={(coding) => {
                bindAll(g, coding);
                setSearching(null);
              }}
            />
          ) : (
            <>
              {g.candidates.slice(0, 1).map((c) => (
                <button
                  key={c.code}
                  type="button"
                  disabled={busy}
                  className="inline-flex items-center gap-1 rounded-md border border-dashed border-primary/50 bg-background px-2 py-0.5 hover:border-primary disabled:opacity-50"
                  onClick={() =>
                    bindAll(g, { system: SYSTEM_URI[c.system], code: c.code, display: c.display, source: 'human', verified: true })
                  }
                  title={`Bind ${SYSTEM_SHORT[c.system]} ${c.code} to all ${g.unbound} unbound "${g.label}" answers`}
                >
                  <CheckCheck className="h-3 w-3 text-primary" />
                  Bind all to <span className="whitespace-nowrap font-mono">{c.code}</span> {c.display}
                </button>
              ))}
              <button
                type="button"
                className="text-primary underline-offset-2 hover:underline"
                onClick={() => setSearching(g.label)}
              >
                {g.candidates.length > 0 ? 'Other code…' : 'Find code…'}
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

type Filter = 'all' | 'unmapped' | 'review';

export function ClinicalDictionaryPanel({ formId, dataSchema, uiSchema, review }: DictionaryPanelProps) {
  const writer = useWriteCoding(formId);
  const meta = useUpdateFieldMeta(formId);
  const suggest = useSuggestCodes(formId);
  const { data: systems = [] } = useTerminologySystems();
  const [openAdd, setOpenAdd] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [aiScope, setAiScope] = useState<string | null>(null);

  const rows: CodedItemRow[] = useMemo(
    () => (uiSchema ? collectCodedItems(uiSchema as never, dataSchema) : []),
    [uiSchema, dataSchema],
  );
  const shapeKey = useMemo(() => (rows.length ? shapeFingerprint(rows) : ''), [rows]);
  const { data: candidates } = useCodingCandidates(formId, shapeKey);
  const candidatesFor = (scope: string, optionCode?: string) => candidates?.get(itemKey(scope, optionCode)) ?? [];

  const write = (items: CodingWrite[]) => writer.mutate(items);
  const busy = writer.isPending;

  useEffect(() => {
    if (!suggest.isPending) setAiScope(null);
  }, [suggest.isPending]);
  const runAi = (scope?: string) => {
    setAiScope(scope ?? '*');
    suggest.mutate(scope ? { scope } : {});
  };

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

  // Progress over every codable item — fields and answer options alike.
  const stats = useMemo(() => {
    let total = 0;
    let mapped = 0;
    let verified = 0;
    const count = (coding: OmfCoding[]) => {
      total += 1;
      if (coding.length > 0) mapped += 1;
      if (coding.some((c) => c.verified)) verified += 1;
    };
    for (const r of rows) {
      count(r.coding);
      for (const o of r.options ?? []) count(o.coding);
    }
    return { total, mapped, verified };
  }, [rows]);

  // Unverified AI picks the reviewer can approve in one go.
  const confidentAi = useMemo(() => {
    const items: CodingWrite[] = [];
    let n = 0;
    const scan = (scope: string, coding: OmfCoding[], optionCode?: string) => {
      const hits = coding.filter(
        (c) => !c.verified && c.source === 'ai' && (c.confidence ?? 0) >= BULK_APPROVE_FLOOR,
      );
      if (hits.length === 0) return;
      n += hits.length;
      items.push({
        scope,
        ...(optionCode !== undefined ? { optionCode } : {}),
        coding: coding.map((c) => (hits.includes(c) ? { ...c, verified: true } : c)),
      });
    };
    for (const r of rows) {
      scan(r.scope, r.coding);
      for (const o of r.options ?? []) scan(r.scope, o.coding, o.code);
    }
    return { items, n };
  }, [rows]);

  const repeated = useMemo<RepeatedAnswer[]>(() => {
    const groups = new Map<string, RepeatedAnswer>();
    for (const r of rows) {
      for (const o of r.options ?? []) {
        const label = english?.get(r.scope)?.options.get(o.code) ?? o.label;
        const key = label.trim().toLowerCase();
        if (!key) continue;
        const g = groups.get(key) ?? { label: label.trim(), members: [], unbound: 0, candidates: [] };
        g.members.push({ scope: r.scope, optionCode: o.code, coding: o.coding });
        if (o.coding.length === 0) {
          g.unbound += 1;
          if (g.candidates.length === 0) g.candidates = candidatesFor(r.scope, o.code);
        }
        groups.set(key, g);
      }
    }
    return [...groups.values()]
      .filter((g) => g.members.length >= 2 && g.unbound >= 2)
      .sort((a, b) => b.unbound - a.unbound)
      .slice(0, 8);
    // candidatesFor reads `candidates`
  }, [rows, english, candidates]);

  const needle = query.trim().toLowerCase();
  const visible = rows.filter((row) => {
    const items = [row.coding, ...(row.options ?? []).map((o) => o.coding)];
    if (filter === 'unmapped' && !items.some((c) => c.length === 0)) return false;
    if (filter === 'review' && !items.some((c) => c.some((x) => !x.verified))) return false;
    if (!needle) return true;
    const en = english?.get(row.scope);
    return [
      row.label,
      row.section,
      en?.label,
      en?.section,
      ...(row.options ?? []).map((o) => o.label),
      ...row.coding.map((c) => `${c.code} ${c.display ?? ''}`),
    ].some((t) => t?.toLowerCase().includes(needle));
  });
  const reviewCount = rows.reduce(
    (n, r) => n + [r.coding, ...(r.options ?? []).map((o) => o.coding)].filter((c) => c.some((x) => !x.verified)).length,
    0,
  );

  let lastSection: string | undefined;
  const pct = (n: number) => (stats.total ? Math.round((n / stats.total) * 100) : 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="space-y-2 border-b px-4 py-2">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span title="Fields and answer options. Codes are stored inside the form definition and travel with every submission.">
            {stats.mapped}/{stats.total} coded · {stats.verified} verified
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 text-xs"
            onClick={() => runAi()}
            disabled={suggest.isPending}
            title="AI picks LOINC / SNOMED CT codes for every unmapped field and answer — only among real codes retrieved from the dictionary, never invented. Suggestions appear unverified for your approval."
          >
            {suggest.isPending && aiScope === '*' ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <Sparkles className="mr-1 h-3 w-3" />
            )}
            Suggest codes
          </Button>
        </div>
        <div
          className="flex h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={pct(stats.mapped)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Coded"
        >
          <div className="bg-green-500" style={{ width: `${pct(stats.verified)}%` }} />
          <div className="bg-amber-400" style={{ width: `${pct(stats.mapped - stats.verified)}%` }} />
        </div>
        <div className="flex items-center gap-2">
          <div className="flex shrink-0 overflow-hidden rounded-md border text-[11px]" role="tablist">
            {(
              [
                ['all', `All ${rows.length}`],
                ['unmapped', 'Unmapped'],
                ['review', `Needs review${reviewCount ? ` ${reviewCount}` : ''}`],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={filter === value}
                className={'px-2 py-1 ' + (filter === value ? 'bg-primary text-primary-foreground' : 'hover:bg-muted')}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <Input
            className="h-7 min-w-0 flex-1 text-xs"
            placeholder="Filter fields…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter fields"
          />
        </div>
      </div>
      {suggest.isSuccess && (
        <p className="border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
          {suggest.data.suggested > 0
            ? `${suggest.data.suggested} suggestion${suggest.data.suggested === 1 ? '' : 's'} added (of ${suggest.data.considered} considered) — review the amber chips and approve.`
            : suggest.data.skipped || 'No confident suggestions found.'}
          {suggest.data.truncated
            ? ` ${suggest.data.truncated} more items were over this run's limit — run it again for the rest.`
            : ''}
        </p>
      )}
      {suggest.isError && (
        <p className="border-b bg-red-50 px-4 py-1.5 text-xs text-red-900">
          {(suggest.error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
            'Suggestion failed.'}
        </p>
      )}
      {confidentAi.n > 0 && (
        <div className="flex items-center justify-between gap-2 border-b bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
          <span>
            {confidentAi.n} AI suggestion{confidentAi.n === 1 ? '' : 's'} at ≥ {Math.round(BULK_APPROVE_FLOOR * 100)}%
            confidence.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 bg-background text-xs"
            disabled={busy}
            onClick={() => write(confidentAi.items)}
          >
            <CheckCheck className="mr-1 h-3 w-3" /> Approve all
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {rows.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">This form has no fields yet.</p>
        )}
        {filter !== 'review' && !needle && (
          <RepeatedAnswers groups={repeated} write={write} busy={busy} systems={systems} />
        )}
        {rows.length > 0 && visible.length === 0 && (
          <p className="py-6 text-center text-xs text-muted-foreground">
            {filter === 'unmapped' && !needle
              ? 'Every field and answer has a code.'
              : filter === 'review' && !needle
                ? 'Nothing waiting for review.'
                : 'No fields match.'}
          </p>
        )}
        {visible.map((row) => {
          const field = historyByPath.get(row.path);
          const sectionOwn = ownHistoryAtPointer(uiSchema, row.sectionPointer);
          const sectionHeader =
            row.section !== lastSection ? (
              <div className="flex items-center justify-between gap-2 pt-1">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground/70">
                  {row.section}
                  {row.section && <Gloss text={english?.get(row.scope)?.section} original={row.section} />}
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
          const en = english?.get(row.scope);
          const fieldText = en?.label ?? row.label;
          const preferred = preferredSystems(dataSchema, row.scope);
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
                    <Gloss text={en?.label} original={row.label} />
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
                  scope={row.scope}
                  current={row.coding}
                  write={write}
                  busy={busy}
                  open={openAdd === row.scope}
                  setOpen={(o) => setOpenAdd(o ? row.scope : null)}
                  suggestions={candidatesFor(row.scope)}
                  searchText={fieldText}
                  preferred={preferred}
                  systems={systems}
                  onSuggestAi={() => runAi(row.scope)}
                  aiBusy={suggest.isPending && (aiScope === row.scope || aiScope === '*')}
                />
                {row.options && (
                  <div className="mt-2 space-y-1.5 border-l pl-3">
                    {row.options.map((option) => {
                      const key = itemKey(row.scope, option.code);
                      const optionEnglish = en?.options.get(option.code);
                      return (
                        <div key={option.code}>
                          <p className="text-xs text-muted-foreground">
                            {option.label}
                            <Gloss text={optionEnglish} original={option.label} />
                          </p>
                          <BindingList
                            scope={row.scope}
                            optionCode={option.code}
                            current={option.coding}
                            write={write}
                            busy={busy}
                            open={openAdd === key}
                            setOpen={(o) => setOpenAdd(o ? key : null)}
                            suggestions={candidatesFor(row.scope, option.code)}
                            searchText={optionEnglish ?? option.label}
                            preferred={['snomed']}
                            systems={systems}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {writer.isError && (
          <p className="text-xs text-destructive">
            {(writer.error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
              'Could not save the binding.'}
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
        <BookMarked className="h-3.5 w-3.5 shrink-0" />
        <span>
          Dashed chips are dictionary matches — one click binds. Approving marks a code as clinically verified and
          teaches your organization&apos;s dictionary the field&apos;s wording. Everything is stored in the form
          definition and audited.
        </span>
      </div>
    </div>
  );
}
