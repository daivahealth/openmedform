'use client';

/**
 * The Dictionary panel's code picker: one search over every terminology the
 * org can use (standard dictionary first, ADR-008), opened already filled
 * with the field's label (its English review translation for a non-English
 * form), with keyboard navigation and a checked manual-entry fallback.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import api from '@/lib/api';
import { useDebounce } from '@/hooks/use-debounce';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  SYSTEM_LABEL,
  SYSTEM_URI,
  codeProblem,
  type SystemKey,
} from '@/lib/terminology-codes';
import type { OmfCoding } from '@openmedform/form-schema-types';

export type MatchQuality = 'exact' | 'strong' | 'partial';

export interface SearchCandidate {
  code: string;
  display: string;
  origin?: 'tenant' | 'global' | 'reference';
  match?: MatchQuality;
}

export interface SystemAvailability {
  system: SystemKey;
  available: boolean;
  reason?: string;
  loaded?: number;
  /** Standard-dictionary entries visible to this org. */
  dictionary?: number;
  /** Whether the full source (not just the dictionary) is searchable. */
  full?: boolean;
}

/** Badge for a hit's source — steers reviewers to the standard code. */
export const ORIGIN_BADGE: Record<NonNullable<SearchCandidate['origin']>, { label: string; className: string } | null> = {
  global: { label: 'Standard', className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' },
  tenant: { label: 'Org', className: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300' },
  reference: null,
};

export const SYSTEM_SHORT: Record<SystemKey, string> = { loinc: 'LOINC', snomed: 'SNOMED', icd10: 'ICD-10' };

const ORDER: SystemKey[] = ['loinc', 'snomed', 'icd10'];
const MATCH_RANK: Record<MatchQuality, number> = { exact: 0, strong: 1, partial: 2 };

async function searchSystem(system: SystemKey, q: string) {
  const { data } = await api.get<{ candidates: SearchCandidate[] }>('/api/terminology/search', {
    params: { system, q },
  });
  return data.candidates;
}

export function CodeSearch({
  systems,
  initialQuery,
  preferred,
  onPick,
  onCancel,
  busy,
}: {
  systems: SystemAvailability[];
  /** The field's label — the search opens with it. */
  initialQuery: string;
  /** Systems to list first, from the field kind (measurement → LOINC). */
  preferred?: SystemKey[];
  onPick: (coding: OmfCoding) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const searchable = useMemo(
    () => ORDER.filter((s) => systems.find((a) => a.system === s)?.available),
    [systems],
  );
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState<SystemKey | 'all'>('all');
  const [active, setActive] = useState(0);
  const [manual, setManual] = useState(searchable.length === 0);
  const debounced = useDebounce(query.trim(), 250);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const targets = filter === 'all' ? searchable : searchable.filter((s) => s === filter);
  const results = useQueries({
    queries: targets.map((system) => ({
      queryKey: ['terminology-search', system, debounced],
      queryFn: () => searchSystem(system, debounced),
      enabled: debounced.length >= 2,
      staleTime: 60_000,
    })),
  });
  const loading = debounced !== query.trim() || results.some((r) => r.isFetching);

  // One list: best match first; within a tier, the field kind's preferred
  // system, then each system's own ranking.
  const merged = useMemo(() => {
    const pref = preferred ?? [];
    const rankOf = (s: SystemKey) => (pref.includes(s) ? pref.indexOf(s) : pref.length + ORDER.indexOf(s));
    return targets
      .flatMap((system, i) =>
        (results[i]?.data ?? []).map((c, pos) => ({ ...c, system, pos })),
      )
      .sort(
        (a, b) =>
          MATCH_RANK[a.match ?? 'partial'] - MATCH_RANK[b.match ?? 'partial'] ||
          rankOf(a.system) - rankOf(b.system) ||
          a.pos - b.pos,
      )
      .slice(0, 15);
    // results identity changes every render; the data arrays are what matter.
  }, [targets.join(), results.map((r) => r.dataUpdatedAt).join(), preferred?.join()]);

  useEffect(() => setActive(0), [debounced, filter]);

  const pick = (c: (typeof merged)[number]) =>
    onPick({ system: SYSTEM_URI[c.system], code: c.code, display: c.display, source: 'human', verified: true });

  const reasons = searchable
    .map((s) => systems.find((a) => a.system === s))
    .filter((a) => a?.reason && (filter === 'all' || a.system === filter));

  return (
    <div className="mt-1 w-full space-y-1.5 rounded-md border bg-muted/20 p-2">
      {searchable.length > 0 && (
        <>
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Input
                ref={inputRef}
                className="h-7 w-full pr-6 text-xs"
                placeholder="Search codes by name, abbreviation or code…"
                value={query}
                aria-label="Search terminology"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActive((a) => Math.min(a + 1, merged.length - 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActive((a) => Math.max(a - 1, 0));
                  } else if (e.key === 'Enter' && merged[active]) {
                    e.preventDefault();
                    pick(merged[active]);
                  } else if (e.key === 'Escape') {
                    onCancel();
                  }
                }}
              />
              {loading && debounced.length >= 2 && (
                <Loader2 className="absolute right-1.5 top-1.5 h-4 w-4 animate-spin text-muted-foreground" />
              )}
            </div>
            <div className="flex shrink-0 overflow-hidden rounded-md border text-[11px]" role="tablist">
              {(['all', ...searchable] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={filter === s}
                  className={
                    'px-1.5 py-1 ' + (filter === s ? 'bg-primary text-primary-foreground' : 'hover:bg-muted')
                  }
                  onClick={() => setFilter(s)}
                >
                  {s === 'all' ? 'All' : SYSTEM_SHORT[s]}
                </button>
              ))}
            </div>
          </div>
          {debounced.length >= 2 && (
            <div className="max-h-56 overflow-y-auto rounded-md border bg-background text-xs" role="listbox">
              {merged.map((c, i) => (
                <div key={`${c.system}|${c.code}`}>
                {(c.match ?? 'partial') === 'partial' && (i === 0 || (merged[i - 1].match ?? 'partial') !== 'partial') && (
                  <p className="border-b bg-muted/40 px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                    {i === 0 ? 'No close match — partial word matches' : 'Partial word matches'}
                  </p>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  disabled={busy}
                  className={
                    'flex w-full items-start gap-1.5 px-2 py-1 text-left disabled:opacity-50 ' +
                    (i === active ? 'bg-muted' : 'hover:bg-muted/60')
                  }
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(c)}
                >
                  <span className="mt-px w-12 shrink-0 text-[10px] font-semibold text-muted-foreground">
                    {SYSTEM_SHORT[c.system]}
                  </span>
                  <span className="shrink-0 whitespace-nowrap font-mono">{c.code}</span>
                  <span className="min-w-0 flex-1">{c.display}</span>
                  {c.match === 'exact' && (
                    <span className="shrink-0 text-[10px] font-medium text-emerald-700">exact</span>
                  )}
                  {c.origin && ORIGIN_BADGE[c.origin] && (
                    <span className={`shrink-0 rounded px-1 py-px text-[10px] font-medium ${ORIGIN_BADGE[c.origin]!.className}`}>
                      {ORIGIN_BADGE[c.origin]!.label}
                    </span>
                  )}
                </button>
                </div>
              ))}
              {!loading && merged.length === 0 && (
                <p className="px-2 py-1.5 italic text-muted-foreground">
                  No matches. Try an abbreviation (SpO2, HbA1c), a shorter term, or enter a code manually.
                </p>
              )}
            </div>
          )}
          {reasons.map((a) => (
            <p key={a!.system} className="text-[11px] italic text-muted-foreground">
              {SYSTEM_SHORT[a!.system]}: {a!.reason}
            </p>
          ))}
        </>
      )}
      {manual ? (
        <ManualEntry systems={systems} busy={busy} onPick={onPick} />
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="text-[11px] text-primary underline-offset-2 hover:underline"
          onClick={() => setManual((m) => !m)}
        >
          {manual ? 'Hide manual entry' : 'Enter a code manually'}
        </button>
        <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * A code the reviewer already knows. The shape is checked as they type (the
 * same check digits the server enforces) and the name is filled from the
 * dictionary when the code is in it.
 */
function ManualEntry({
  systems,
  busy,
  onPick,
}: {
  systems: SystemAvailability[];
  busy: boolean;
  onPick: (coding: OmfCoding) => void;
}) {
  const [system, setSystem] = useState<SystemKey>('loinc');
  const [code, setCode] = useState('');
  const [display, setDisplay] = useState('');
  const [displayTouched, setDisplayTouched] = useState(false);
  const problem = codeProblem(system, code);
  const normalized = system === 'icd10' ? code.trim().toUpperCase() : code.trim();
  const canLookup =
    !!normalized && !problem && systems.find((a) => a.system === system)?.available === true;
  const lookup = useQueries({
    queries: [
      {
        queryKey: ['terminology-search', system, normalized],
        queryFn: () => searchSystem(system, normalized),
        enabled: canLookup,
        staleTime: 60_000,
      },
    ],
  })[0];
  const found = lookup.data?.find((c) => c.code.toUpperCase() === normalized.toUpperCase());

  useEffect(() => {
    if (found && !displayTouched) setDisplay(found.display);
  }, [found, displayTouched]);

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          className="h-7 rounded-md border bg-background px-1.5 text-xs"
          value={system}
          onChange={(e) => setSystem(e.target.value as SystemKey)}
          aria-label="Terminology system"
        >
          {ORDER.map((s) => (
            <option key={s} value={s}>
              {SYSTEM_LABEL[s]}
            </option>
          ))}
        </select>
        <Input
          className={'h-7 w-28 text-xs ' + (problem ? 'border-destructive' : '')}
          placeholder="Code"
          value={code}
          aria-invalid={!!problem}
          onChange={(e) => setCode(e.target.value)}
        />
        <Input
          className="h-7 min-w-[10rem] flex-1 text-xs"
          placeholder="Display name"
          value={display}
          onChange={(e) => {
            setDisplay(e.target.value);
            setDisplayTouched(true);
          }}
        />
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          disabled={!normalized || !!problem || busy}
          onClick={() =>
            onPick({
              system: SYSTEM_URI[system],
              code: normalized,
              ...(display.trim() ? { display: display.trim() } : {}),
              source: 'human',
              verified: true,
            })
          }
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Add'}
        </Button>
      </div>
      {problem ? (
        <p className="text-[11px] text-destructive">{problem}</p>
      ) : canLookup && lookup.isFetched && !found ? (
        <p className="text-[11px] italic text-muted-foreground">
          Not in the dictionary or the loaded tables — check the code before adding it.
        </p>
      ) : null}
    </div>
  );
}
