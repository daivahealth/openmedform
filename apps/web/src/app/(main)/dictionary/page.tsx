'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookMarked, Loader2, Pencil, Plus, RotateCcw, Archive } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/providers/auth-provider';
import { useDebounce } from '@/hooks/use-debounce';
import {
  useCreateDictionaryEntry,
  useDictionary,
  useDictionaryCategories,
  useDictionarySummary,
  useSetDictionaryEntryStatus,
  useUpdateDictionaryEntry,
  type DictionaryEntry,
  type DictionaryListParams,
  type DictionarySystem,
} from '@/hooks/use-dictionary';

const SYSTEM_LABEL: Record<DictionarySystem, string> = {
  LOINC: 'LOINC',
  SNOMED: 'SNOMED CT',
  ICD10: 'ICD-10',
  LOCAL: 'Local',
};
const SYSTEM_TABS: Array<DictionarySystem | 'ALL'> = ['ALL', 'LOINC', 'SNOMED', 'ICD10', 'LOCAL'];
/** Systems whose reference search can prefill an entry (terminology search keys). */
const SEARCH_KEY: Partial<Record<DictionarySystem, 'loinc' | 'snomed' | 'icd10'>> = {
  LOINC: 'loinc',
  SNOMED: 'snomed',
  ICD10: 'icd10',
};
const EDITOR_ROLES = ['SUPER_ADMIN', 'TENANT_ADMIN', 'FORM_DESIGNER'];
const PAGE_SIZE = 50;

function apiError(err: unknown, fallback: string): string {
  const message = (err as { response?: { data?: { message?: string | string[] } } })?.response?.data
    ?.message;
  return Array.isArray(message) ? message.join('; ') : (message ?? fallback);
}

/**
 * The standard data dictionary (ADR-008): browse the global curated codes and
 * this organization's own, and add/edit/retire the organization's entries.
 * Global entries are read-only except for super admins. The server enforces
 * every rule; `editable` on each row only avoids offering a 403.
 */
export default function DictionaryPage() {
  const { user } = useAuth();
  const canAdd = EDITOR_ROLES.includes(user?.role ?? '');
  const isSuperAdmin = user?.role === 'SUPER_ADMIN';

  const [system, setSystem] = useState<DictionarySystem | 'ALL'>('ALL');
  const [scope, setScope] = useState<'all' | 'global' | 'tenant'>('all');
  const [status, setStatus] = useState<'ACTIVE' | 'RETIRED' | 'all'>('ACTIVE');
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const q = useDebounce(search.trim(), 300);

  useEffect(() => setPage(1), [system, scope, status, category, q]);
  useEffect(() => setCategory(''), [system]);

  const params: DictionaryListParams = {
    system: system === 'ALL' ? undefined : system,
    scope,
    status,
    category: category || undefined,
    q: q || undefined,
    page,
    pageSize: PAGE_SIZE,
  };
  const list = useDictionary(params);
  const summary = useDictionarySummary();
  const categories = useDictionaryCategories(system === 'ALL' ? undefined : system);
  const setEntryStatus = useSetDictionaryEntryStatus();

  const [editing, setEditing] = useState<DictionaryEntry | 'new' | null>(null);
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Data dictionary</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            The standard codes forms bind to, so the same question carries the same code in every
            form. <strong>Standard</strong> entries are curated for every organization;{' '}
            <strong>Org</strong> entries are your organization&apos;s own and are visible only to
            you. Code search and AI suggestions in the form designer offer these first.
          </p>
        </div>
        {canAdd && (
          <Button onClick={() => setEditing('new')}>
            <Plus className="mr-2 h-4 w-4" />
            Add code
          </Button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {(['LOINC', 'SNOMED', 'ICD10', 'LOCAL'] as DictionarySystem[]).map((s) => (
          <Card key={s}>
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">{SYSTEM_LABEL[s]}</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {summary.data ? summary.data[s].global + summary.data[s].tenant : '—'}
              </p>
              <p className="text-xs text-muted-foreground">
                {summary.data
                  ? `${summary.data[s].global} standard · ${summary.data[s].tenant} org`
                  : ' '}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Code system">
            {SYSTEM_TABS.map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={system === s}
                onClick={() => setSystem(s)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                  system === s ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'
                }`}
              >
                {s === 'ALL' ? 'All systems' : SYSTEM_LABEL[s]}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="h-9 w-72"
              placeholder="Search by name, synonym or code…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search the dictionary"
            />
            <select
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={scope}
              onChange={(e) => setScope(e.target.value as typeof scope)}
              aria-label="Source"
            >
              <option value="all">Standard + org</option>
              <option value="global">Standard only</option>
              <option value="tenant">Org only</option>
            </select>
            <select
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              aria-label="Category"
            >
              <option value="">All categories</option>
              {(categories.data ?? []).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={status}
              onChange={(e) => setStatus(e.target.value as typeof status)}
              aria-label="Status"
            >
              <option value="ACTIVE">Active</option>
              <option value="RETIRED">Retired</option>
              <option value="all">Active + retired</option>
            </select>
            {list.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
          </div>
          <CardDescription>
            {total.toLocaleString()} {total === 1 ? 'entry' : 'entries'}
            {q ? ` matching “${q}”` : ''}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-3 py-2 text-left font-medium">Code</th>
                  <th className="px-3 py-2 text-left font-medium">Display</th>
                  <th className="px-3 py-2 text-left font-medium">System</th>
                  <th className="px-3 py-2 text-left font-medium">Category</th>
                  <th className="px-3 py-2 text-left font-medium">Source</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.isLoading ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-8">
                      <div className="flex justify-center">
                        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                      </div>
                    </td>
                  </tr>
                ) : !list.data?.items.length ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-10 text-center text-muted-foreground">
                      <BookMarked className="mx-auto mb-2 h-8 w-8" />
                      No dictionary entries match.
                    </td>
                  </tr>
                ) : (
                  list.data.items.map((entry) => (
                    <tr
                      key={entry.id}
                      className={`border-b align-top hover:bg-muted/30 ${
                        entry.status === 'RETIRED' ? 'opacity-60' : ''
                      }`}
                    >
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">{entry.code}</td>
                      <td className="px-3 py-2">
                        <div>{entry.display}</div>
                        {entry.synonyms && (
                          <div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                            {entry.synonyms}
                          </div>
                        )}
                        {entry.system === 'LOCAL' && (
                          <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                            {entry.systemUri}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">{SYSTEM_LABEL[entry.system]}</td>
                      <td className="px-3 py-2 text-muted-foreground">{entry.category ?? '—'}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {entry.scope === 'global' ? (
                          <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-800">
                            Standard
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="border-sky-200 bg-sky-50 text-sky-800">
                            {entry.extendsGlobal ? 'Org synonyms' : 'Org'}
                          </Badge>
                        )}
                        {entry.status === 'RETIRED' && (
                          <Badge variant="outline" className="ml-1">
                            Retired
                          </Badge>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        {entry.editable ? (
                          <div className="flex justify-end gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setEditing(entry)}
                              aria-label={`Edit ${entry.code}`}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={setEntryStatus.isPending}
                              onClick={() =>
                                setEntryStatus.mutate({
                                  id: entry.id,
                                  retire: entry.status === 'ACTIVE',
                                })
                              }
                              aria-label={`${entry.status === 'ACTIVE' ? 'Retire' : 'Restore'} ${entry.code}`}
                              title={
                                entry.status === 'ACTIVE'
                                  ? 'Retire — hide from search and suggestions (forms keep existing bindings)'
                                  : 'Restore'
                              }
                            >
                              {entry.status === 'ACTIVE' ? (
                                <Archive className="h-4 w-4" />
                              ) : (
                                <RotateCcw className="h-4 w-4" />
                              )}
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">Read-only</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <div className="mt-3 flex items-center justify-end gap-2 text-sm">
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              <span className="tabular-nums text-muted-foreground">
                Page {page} of {pages}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={page >= pages}
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          )}
          <p className="mt-4 text-xs text-muted-foreground">
            Contains content from LOINC (https://loinc.org), © Regenstrief Institute, Inc. and the
            LOINC Committee, and SNOMED CT® Global Patient Set content, © SNOMED International.
          </p>
        </CardContent>
      </Card>

      {editing && (
        <EntryDialog
          entry={editing === 'new' ? null : editing}
          isSuperAdmin={isSuperAdmin}
          defaultSystem={system === 'ALL' ? 'LOINC' : system}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/** Add (with reference lookup) or edit one entry. */
function EntryDialog({
  entry,
  isSuperAdmin,
  defaultSystem,
  onClose,
}: {
  entry: DictionaryEntry | null;
  isSuperAdmin: boolean;
  defaultSystem: DictionarySystem;
  onClose: () => void;
}) {
  const isNew = entry === null;
  const [system, setSystem] = useState<DictionarySystem>(entry?.system ?? defaultSystem);
  const [code, setCode] = useState(entry?.code ?? '');
  const [display, setDisplay] = useState(entry?.display ?? '');
  const [systemUri, setSystemUri] = useState(entry?.system === 'LOCAL' ? entry.systemUri : '');
  const [synonyms, setSynonyms] = useState(entry?.synonyms ?? '');
  const [category, setCategory] = useState(entry?.category ?? '');
  const [notes, setNotes] = useState(entry?.notes ?? '');
  const [scope, setScope] = useState<'tenant' | 'global'>('tenant');
  const [lookup, setLookup] = useState('');
  const [error, setError] = useState('');
  const debouncedLookup = useDebounce(lookup.trim(), 300);

  const create = useCreateDictionaryEntry();
  const update = useUpdateDictionaryEntry();
  const busy = create.isPending || update.isPending;
  const searchKey = SEARCH_KEY[system];
  const displayLocked = !!entry?.extendsGlobal;

  const results = useQuery<{ candidates: Array<{ code: string; display: string; origin?: string }> }>({
    queryKey: ['terminology-search', searchKey, debouncedLookup],
    queryFn: async () =>
      (await api.get('/api/terminology/search', { params: { system: searchKey, q: debouncedLookup } }))
        .data,
    enabled: isNew && !!searchKey && debouncedLookup.length >= 2,
    retry: false,
  });

  async function submit() {
    setError('');
    try {
      if (isNew) {
        await create.mutateAsync({
          system,
          code: code.trim(),
          display: display.trim() || undefined,
          systemUri: system === 'LOCAL' ? systemUri.trim() : undefined,
          synonyms,
          category,
          notes,
          scope: isSuperAdmin ? scope : undefined,
        });
      } else {
        await update.mutateAsync({
          id: entry.id,
          ...(displayLocked ? {} : { display: display.trim() }),
          synonyms,
          category,
          notes,
        });
      }
      onClose();
    } catch (err) {
      setError(apiError(err, 'Could not save this entry.'));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Add a dictionary code' : `Edit ${entry.code}`}</DialogTitle>
          <DialogDescription>
            {isNew
              ? 'Added to your organization’s dictionary — visible only to your organization.'
              : entry.scope === 'global'
                ? 'This is a standard entry, shared by every organization.'
                : displayLocked
                  ? 'This code is a standard entry; your organization adds synonyms to it.'
                  : 'Your organization’s entry.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {isNew && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="dict-system">System</Label>
                <select
                  id="dict-system"
                  className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                  value={system}
                  onChange={(e) => {
                    setSystem(e.target.value as DictionarySystem);
                    setLookup('');
                    if (e.target.value === 'LOCAL') setScope('tenant');
                  }}
                >
                  {(['LOINC', 'SNOMED', 'ICD10', 'LOCAL'] as DictionarySystem[]).map((s) => (
                    <option key={s} value={s}>
                      {SYSTEM_LABEL[s]}
                    </option>
                  ))}
                </select>
              </div>
              {isSuperAdmin && (
                <div>
                  <Label htmlFor="dict-scope">Add to</Label>
                  <select
                    id="dict-scope"
                    className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                    value={scope}
                    disabled={system === 'LOCAL'}
                    onChange={(e) => setScope(e.target.value as 'tenant' | 'global')}
                  >
                    <option value="tenant">My organization</option>
                    <option value="global">Standard (all organizations)</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {isNew && searchKey && (
            <div>
              <Label htmlFor="dict-lookup">Find a {SYSTEM_LABEL[system]} code</Label>
              <Input
                id="dict-lookup"
                className="mt-1"
                placeholder="Type a name to look it up…"
                value={lookup}
                onChange={(e) => setLookup(e.target.value)}
              />
              {debouncedLookup.length >= 2 && (
                <div className="mt-1 max-h-40 overflow-y-auto rounded-md border text-sm">
                  {results.isError && (
                    <p className="px-2 py-1 text-xs italic text-muted-foreground">
                      {apiError(results.error, 'Search is not available for this system.')}
                    </p>
                  )}
                  {(results.data?.candidates ?? []).map((c) => (
                    <button
                      key={c.code}
                      type="button"
                      className="block w-full truncate px-2 py-1 text-left hover:bg-muted"
                      onClick={() => {
                        setCode(c.code);
                        setDisplay(c.display);
                        setLookup('');
                      }}
                    >
                      <span className="font-mono text-xs">{c.code}</span> {c.display}
                      {c.origin && c.origin !== 'reference' && (
                        <span className="ml-1 text-xs text-muted-foreground">
                          (already {c.origin === 'global' ? 'standard' : 'in your org'})
                        </span>
                      )}
                    </button>
                  ))}
                  {results.data && results.data.candidates.length === 0 && (
                    <p className="px-2 py-1 text-xs italic text-muted-foreground">No matches.</p>
                  )}
                </div>
              )}
            </div>
          )}

          {isNew && system === 'LOCAL' && (
            <div>
              <Label htmlFor="dict-uri">Code system URI</Label>
              <Input
                id="dict-uri"
                className="mt-1 font-mono text-sm"
                placeholder="https://example-hospital.org/codes/nursing"
                value={systemUri}
                onChange={(e) => setSystemUri(e.target.value)}
              />
            </div>
          )}

          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label htmlFor="dict-code">Code</Label>
              <Input
                id="dict-code"
                className="mt-1 font-mono text-sm"
                value={code}
                disabled={!isNew}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
            <div className="col-span-2">
              <Label htmlFor="dict-display">Display</Label>
              <Input
                id="dict-display"
                className="mt-1"
                value={display}
                disabled={displayLocked}
                placeholder={isNew && system !== 'LOCAL' ? 'Prefilled from the lookup' : ''}
                onChange={(e) => setDisplay(e.target.value)}
              />
            </div>
          </div>

          <div>
            <Label htmlFor="dict-synonyms">Synonyms</Label>
            <Input
              id="dict-synonyms"
              className="mt-1"
              placeholder="Abbreviations and local terms, space-separated (e.g. GRBS CBG)"
              value={synonyms}
              onChange={(e) => setSynonyms(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="dict-category">Category</Label>
            <Input
              id="dict-category"
              className="mt-1"
              placeholder="e.g. vital-signs, laboratory, finding"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="dict-notes">Notes</Label>
            <Textarea
              id="dict-notes"
              className="mt-1"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || !code.trim()}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {isNew ? 'Add code' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
