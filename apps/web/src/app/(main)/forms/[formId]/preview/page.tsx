'use client';

import { useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useForm, usePublishForm } from '@/hooks/use-forms';
import { JsonFormsRendererWrapper } from '@/components/forms/jsonforms-renderer-wrapper';
import { AssetsDialog } from '@/components/forms/assets-dialog';
import { RefineChatPanel } from '@/components/forms/refine-chat-panel';
import { RendererErrorBoundary } from '@/components/forms/renderer-error-boundary';
import { ClinicalDictionaryPanel } from '@/components/forms/clinical-dictionary-panel';
import { TranslationPanel } from '@/components/forms/translation-panel';
import {
  languageLabel,
  localizeVersion,
  nativeLanguageLabel,
  useGenerateTranslation,
  useReviewTranslationView,
} from '@/hooks/use-review-translation';
import { collectTranslatableStrings } from '@openmedform/form-core';
import { PrintPreviewButton } from '@/components/forms/print-preview-button';
import { FormStatusBadge } from '@/components/forms/form-status-badge';
import { Button } from '@/components/ui/button';
import { useSidebarStore } from '@/lib/stores/sidebar-store';
import { ArrowLeft, CheckCircle2, Eraser, FlaskConical, Images, Languages, Loader2, PanelRightClose, Send, Sparkles } from 'lucide-react';

export default function FormPreviewPage() {
  const params = useParams();
  const router = useRouter();
  const formId = params.formId as string;
  // Open by default: refining is this screen's main activity, and the chat is
  // beside the preview rather than over it, so it costs nothing to show.
  const [refineOpen, setRefineOpen] = useState(true);
  /** Which tool the side panel shows: the refine chat or the clinical dictionary. */
  const [panelTab, setPanelTab] = useState<'chat' | 'dictionary' | 'translation'>('chat');
  /**
   * Which language the preview shows. 'source' is the form as authored (and
   * as clinicians will fill it); 'en' applies the review translation so a
   * reviewer who cannot read the source can check it (ADR-007).
   */
  const [viewLanguage, setViewLanguage] = useState<'source' | 'en'>('source');
  const [assetsOpen, setAssetsOpen] = useState(false);

  const { data: form, isLoading } = useForm(formId);
  const publish = usePublishForm(formId);
  const translate = useGenerateTranslation(formId);

  // The designer works on the LATEST version (see below); the review
  // translation is read from and written to that same version.
  const latestVersion = (form?.versions?.[0] ?? form?.currentVersion) as
    | { dataSchema?: unknown; uiSchema?: unknown; translations?: unknown }
    | undefined;
  const review = useReviewTranslationView(latestVersion);
  const translatable = useMemo(
    () => collectTranslatableStrings({ dataSchema: latestVersion?.dataSchema, uiSchema: latestVersion?.uiSchema }),
    [latestVersion?.dataSchema, latestVersion?.uiSchema],
  );
  const showEnglish = review.applies && viewLanguage === 'en';
  const renderedVersion = useMemo(
    () => (latestVersion && showEnglish ? localizeVersion(latestVersion, review.sourceLanguage) : latestVersion),
    [latestVersion, showEnglish, review.sourceLanguage],
  );

  /**
   * Test-mode entries. They live only in this component — the preview never
   * posts form data anywhere (records are written solely by the /fill page) —
   * so "editable but never saved" is the page's natural behaviour, made
   * official. The renderer seeds its internal state from `data` once, so
   * clearing works by remounting it via the key below.
   */
  const [testData, setTestData] = useState<Record<string, unknown>>({});
  const [testRun, setTestRun] = useState(0);

  function clearTestData() {
    setTestData({});
    setTestRun((n) => n + 1);
  }
  const setSidebarCollapsed = useSidebarStore((s) => s.setCollapsed);

  // Focus mode: preview + chat want the width, so the sidebar collapses for
  // the visit and goes back to whatever it was on the way out. Expanding it
  // manually mid-visit is respected — this only runs on entry/exit.
  useEffect(() => {
    const wasCollapsed = useSidebarStore.getState().collapsed;
    setSidebarCollapsed(true);
    return () => setSidebarCollapsed(wasCollapsed);
  }, [setSidebarCollapsed]);
  const [savedNote, setSavedNote] = useState('');
  const [publishError, setPublishError] = useState('');

  async function handlePublish() {
    setPublishError('');
    try {
      await publish.mutateAsync();
      setSavedNote('Published');
    } catch (error) {
      setPublishError(error instanceof Error ? error.message : 'Failed to publish');
    }
  }

  if (isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!form) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <p className="text-muted-foreground">Form not found</p>
      </div>
    );
  }

  // The designer works on the LATEST version. After a published form is
  // refined (or its bindings / history edited) that is a forked draft, while
  // `currentVersion` — what the fill screen serves — stays the published one
  // until this draft is published.
  const latest = form.versions?.[0] ?? form.currentVersion;
  const version = latest;
  const hasContent = !!(version as { dataSchema?: unknown } | undefined)?.dataSchema;
  const draftPending = form.status === 'PUBLISHED' && !!latest && !latest.publishedAt;
  const canPublish = form.status !== 'PUBLISHED' || draftPending;
  // What clinicians are filling: the newest PUBLISHED version. Not
  // `currentVersion` — a form edited before forks stopped repointing it may
  // still have the draft as current, and the line must not name the draft twice.
  const inUse = form.versions?.find((v) => v.publishedAt) ?? form.currentVersion;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => router.push('/forms')}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-bold tracking-tight">
                Preview: {form.name}
              </h1>
              <FormStatusBadge
                status={form.status as 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'}
                draftPending={draftPending}
              />
            </div>
            <p className="text-sm text-muted-foreground">
              {form.description || 'Preview how the form will appear to users'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {savedNote && (
            <span className="flex items-center gap-1 text-xs font-medium text-green-600">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {savedNote}
            </span>
          )}
          <Button variant="outline" size="sm" onClick={() => setAssetsOpen(true)}>
            <Images className="mr-2 h-4 w-4" />
            Assets
          </Button>
          <PrintPreviewButton form={form as never} />
          <Button variant="outline" size="sm" onClick={() => setRefineOpen((open) => !open)}>
            {refineOpen ? (
              <PanelRightClose className="mr-2 h-4 w-4" />
            ) : (
              <Sparkles className="mr-2 h-4 w-4" />
            )}
            {refineOpen ? 'Hide chat' : 'Refine with AI'}
          </Button>
          {canPublish && (
            <Button size="sm" onClick={() => void handlePublish()} disabled={publish.isPending}>
              {publish.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              Publish
            </Button>
          )}
        </div>
      </div>

      <AssetsDialog formId={formId} open={assetsOpen} onOpenChange={setAssetsOpen} />

      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">
          {draftPending
            ? `Draft v${latest!.version} — v${inUse?.version ?? '?'} stays in use for data entry until you publish this draft.`
            : 'Edits made with “Refine with AI” are saved automatically. Publish to make this version available for data entry.'}
        </span>
        {publishError && <span className="text-destructive">{publishError}</span>}
      </div>

      <div className={refineOpen ? 'grid gap-4 lg:grid-cols-[minmax(0,1fr)_400px]' : ''}>
        <div className="min-w-0 rounded-lg border bg-white">
          <div className="flex items-center justify-between gap-3 border-b bg-muted/40 px-4 py-2">
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <FlaskConical className="h-3.5 w-3.5 shrink-0" />
              Test mode — try the form here; nothing you enter is saved.
            </p>
            <div className="flex shrink-0 items-center gap-2">
            {review.applies && (
              <div
                className="flex items-center gap-0.5 rounded-md border bg-background p-0.5 text-xs"
                role="group"
                aria-label="Preview language"
              >
                <Languages className="mx-1 h-3.5 w-3.5 text-muted-foreground" />
                {(
                  [
                    { value: 'source', label: `${nativeLanguageLabel(review.sourceLanguage)} (original)` },
                    { value: 'en', label: 'English' },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={viewLanguage === option.value}
                    onClick={() => setViewLanguage(option.value)}
                    className={
                      'rounded px-2 py-0.5 transition-colors ' +
                      (viewLanguage === option.value
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground')
                    }
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 text-xs"
              onClick={clearTestData}
              disabled={Object.keys(testData).length === 0}
            >
              <Eraser className="mr-1.5 h-3.5 w-3.5" />
              Clear test data
            </Button>
            </div>
          </div>
          {showEnglish && (
            <div className="flex items-center justify-between gap-3 border-b bg-sky-50 px-4 py-1.5 text-xs text-sky-900">
              <span>
                English review translation of the {languageLabel(review.sourceLanguage)} form — for checking only.
                Clinicians fill the original.
                {review.status.missing.length + review.status.stale.length > 0 &&
                  ` ${review.status.missing.length + review.status.stale.length} of ${review.status.total} strings are not translated yet and show in ${languageLabel(review.sourceLanguage)}.`}
              </span>
              {review.status.missing.length + review.status.stale.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0 bg-background text-xs"
                  disabled={translate.isPending}
                  onClick={() => translate.mutate({})}
                >
                  {translate.isPending ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : (
                    <Languages className="mr-1 h-3 w-3" />
                  )}
                  {review.status.translated === 0 ? 'Translate to English' : 'Translate the rest'}
                </Button>
              )}
            </div>
          )}
          {showEnglish && translate.isError && (
            <p className="border-b bg-red-50 px-4 py-1.5 text-xs text-red-900">
              {(translate.error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
                'Translation failed. Nothing was changed.'}
            </p>
          )}
          <div className="p-6">
          {hasContent ? (
            <RendererErrorBoundary surface="form preview">
            <JsonFormsRendererWrapper
              /* A refine rewrites the definition under the tester's feet, so the
                 form's updatedAt is part of the key: the try-out restarts clean
                 against the new version instead of carrying half-stale entries. */
              key={`${testRun}-${(form as { updatedAt?: string }).updatedAt ?? ''}-${showEnglish ? 'en' : 'src'}`}
              form={form as never}
              /* The latest version — the one refine, the dictionary and the
                 translation edit — so what is previewed is what is being
                 worked on, including an unpublished draft. */
              version={renderedVersion as never}
              /* Switching language remounts the renderer; the entries carry
                 over because only labels change, never the stored codes. */
              data={testData}
              onChange={setTestData}
            />
            </RendererErrorBoundary>
          ) : (
            <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
              <p>This form has no content yet</p>
              <p className="text-sm">Use the chat to describe the fields you need</p>
            </div>
          )}
          </div>
        </div>

        {refineOpen && (
          <div className="flex flex-col lg:sticky lg:top-4 lg:h-[calc(100vh-8rem)]">
            <div className="mb-2 flex gap-1 rounded-lg border bg-muted/40 p-1">
              {(
                [
                  { value: 'chat', label: 'Refine with AI' },
                  { value: 'dictionary', label: 'Dictionary' },
                  ...(review.applies ? [{ value: 'translation', label: 'Translation' } as const] : []),
                ] as const
              ).map((tab) => (
                <button
                  key={tab.value}
                  type="button"
                  onClick={() => setPanelTab(tab.value)}
                  className={
                    'flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ' +
                    (panelTab === tab.value
                      ? 'bg-background shadow-sm'
                      : 'text-muted-foreground hover:text-foreground')
                  }
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1">
              {panelTab === 'chat' ? (
                <RefineChatPanel formId={formId} onApplied={() => setSavedNote('All changes saved')} />
              ) : panelTab === 'translation' && review.applies ? (
                <div className="flex h-full min-h-0 flex-col rounded-lg border bg-background">
                  <TranslationPanel formId={formId} items={translatable} view={review} />
                </div>
              ) : (
                <div className="flex h-full min-h-0 flex-col rounded-lg border bg-background">
                  <ClinicalDictionaryPanel
                    formId={formId}
                    dataSchema={(version as { dataSchema?: unknown } | undefined)?.dataSchema}
                    uiSchema={(version as { uiSchema?: unknown } | undefined)?.uiSchema}
                    review={review.applies ? review : undefined}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
