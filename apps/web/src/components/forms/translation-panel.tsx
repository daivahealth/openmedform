'use client';

/**
 * The review translation, string by string (ADR-007): every label, option,
 * section heading and help text of the form in its source language beside its
 * English translation, which the reviewer can correct.
 *
 * Lives as a tab in the preview page's side panel, beside the refine chat and
 * the dictionary: a reviewer who cannot read Greek checks the English here,
 * then judges the terminology bindings in the dictionary against it.
 *
 * The English is display text only. Editing it never changes the form's
 * codes, rules or scoring, and never the source-language text.
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, Languages, Loader2, RefreshCw } from 'lucide-react';
import type { TranslatableString } from '@openmedform/form-core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  REVIEW_LANGUAGE,
  languageLabel,
  useGenerateTranslation,
  useUpdateTranslation,
  type ReviewTranslationView,
} from '@/hooks/use-review-translation';

const KIND_LABEL: Record<TranslatableString['kind'], string> = {
  title: 'Field',
  description: 'Help text',
  option: 'Option',
  label: 'Label',
  text: 'Text',
};

function errorMessage(error: unknown, fallback: string): string {
  return (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? fallback;
}

function TranslationRow({
  item,
  english,
  state,
  onSave,
  busy,
}: {
  item: TranslatableString;
  english: string;
  state: 'current' | 'stale' | 'missing';
  onSave: (text: string | null) => void;
  busy: boolean;
}) {
  const [draft, setDraft] = useState(english);
  useEffect(() => setDraft(english), [english]);

  return (
    <div className="space-y-1 rounded-md border p-2">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm" lang="und">
          {item.text}
        </p>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
          {KIND_LABEL[item.kind]}
        </span>
      </div>
      <Input
        className={
          'h-7 text-xs ' +
          (state === 'stale' ? 'border-amber-300 bg-amber-50' : state === 'missing' ? 'border-dashed' : '')
        }
        lang={REVIEW_LANGUAGE}
        placeholder="Not translated yet"
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const next = draft.trim();
          if (next === english.trim()) return;
          onSave(next || null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
      {state === 'stale' && (
        <p className="flex items-center gap-1 text-[11px] text-amber-700">
          <AlertTriangle className="h-3 w-3" />
          The original changed since this was translated — shown in the original on the form until updated.
        </p>
      )}
    </div>
  );
}

export function TranslationPanel({
  formId,
  items,
  view,
}: {
  formId: string;
  /** Every translatable string of the version, in document order. */
  items: TranslatableString[];
  view: ReviewTranslationView;
}) {
  const generate = useGenerateTranslation(formId);
  const update = useUpdateTranslation(formId);
  const [filter, setFilter] = useState<'all' | 'todo'>('all');

  const { status, bundle } = view;
  const stale = new Set(status.stale.map((s) => s.key));
  const missing = new Set(status.missing.map((s) => s.key));
  const todo = stale.size + missing.size;
  const sourceName = languageLabel(view.sourceLanguage);
  const shown = filter === 'todo' ? items.filter((i) => stale.has(i.key) || missing.has(i.key)) : items;

  if (!view.applies) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
        <Languages className="h-6 w-6" />
        <p>This form is already in English, so it needs no review translation.</p>
        <Button
          variant="outline"
          size="sm"
          className="mt-2 text-xs"
          disabled={generate.isPending}
          onClick={() => generate.mutate({})}
          title="Ask the AI to check the language. Useful when a Latin-script form (German, French…) was recorded as English."
        >
          {generate.isPending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
          Check language and translate
        </Button>
        {generate.isSuccess && generate.data.skipped === 'same-language' && (
          <p className="text-xs">The AI also reads it as English — nothing to translate.</p>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="space-y-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <span>
            {sourceName} → English · {status.translated}/{status.total} translated
            {todo > 0 && <span className="text-amber-700"> · {todo} to do</span>}
          </span>
          <Button
            type="button"
            size="sm"
            variant={todo > 0 ? 'default' : 'outline'}
            className="h-7 shrink-0 text-xs"
            disabled={generate.isPending || (todo === 0 && status.total === 0)}
            onClick={() => generate.mutate({ force: todo === 0 })}
            title={
              todo === 0
                ? 'Re-translate every string with AI (replaces manual corrections)'
                : 'Translate the missing and changed strings with AI'
            }
          >
            {generate.isPending ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : todo === 0 ? (
              <RefreshCw className="mr-1 h-3 w-3" />
            ) : (
              <Languages className="mr-1 h-3 w-3" />
            )}
            {todo === 0 ? 'Re-translate all' : status.translated === 0 ? 'Translate to English' : `Translate ${todo}`}
          </Button>
        </div>
        <div className="flex gap-1">
          {(['all', 'todo'] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={
                'rounded px-2 py-0.5 ' + (filter === f ? 'bg-muted font-medium text-foreground' : 'hover:text-foreground')
              }
            >
              {f === 'all' ? `All (${items.length})` : `To do (${todo})`}
            </button>
          ))}
        </div>
      </div>
      {generate.isError && (
        <p className="border-b bg-red-50 px-4 py-1.5 text-xs text-red-900">
          {errorMessage(generate.error, 'Translation failed. Nothing was changed.')}
        </p>
      )}
      {generate.isSuccess && !generate.data.skipped && (
        <p className="border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
          Translated {generate.data.translated} string{generate.data.translated === 1 ? '' : 's'}.
        </p>
      )}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
        {shown.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {filter === 'todo' ? 'Everything is translated.' : 'This form has no text yet.'}
          </p>
        )}
        {shown.map((item) => (
          <TranslationRow
            key={item.key}
            item={item}
            english={bundle?.entries?.[item.key]?.[REVIEW_LANGUAGE] ?? ''}
            state={stale.has(item.key) ? 'stale' : missing.has(item.key) ? 'missing' : 'current'}
            busy={update.isPending}
            onSave={(text) => update.mutate({ key: item.key, text })}
          />
        ))}
        {update.isError && (
          <p className="text-xs text-destructive">{errorMessage(update.error, 'Could not save the translation.')}</p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
        <Languages className="h-3.5 w-3.5 shrink-0" />
        For review only. The form keeps its {sourceName} text; the English never changes codes, scoring or what
        is saved. Edits are audited.
      </div>
    </div>
  );
}
