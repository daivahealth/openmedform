import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { ProviderRegistry } from '../ai-builder/providers/provider-registry';
import { AiUsageService } from '../ai-builder/ai-usage.service';
import {
  SYSTEM_URIS,
  TerminologyService,
  type LoincCandidate,
  type SystemAvailability,
  type TerminologySystem,
} from './terminology.service';
import { DictionaryService, type DictionaryIndex } from '../dictionary/dictionary.service';
import {
  collectFieldTargets,
  retrievalText,
  SYSTEMS_BY_KIND,
  targetKey,
  type FieldTarget,
  type TargetSystem,
} from './form-fields';

/** A candidate tagged with the system it belongs to. */
export interface SystemCandidate extends LoincCandidate {
  system: TerminologySystem;
}

/** A field (or answer option) the suggestion pass considers. */
interface SuggestTarget {
  scope: string;
  optionCode?: string;
  /** What the model is shown: the field (English when translated) and its context. */
  label: string;
  section?: string;
  kind: FieldTarget['kind'];
  candidates: SystemCandidate[];
}

/** One item of the inline-suggestions response. */
export interface InlineCandidates {
  scope: string;
  optionCode?: string;
  candidates: SystemCandidate[];
}

/** Suggestions below this confidence are not written — reviewer-fatigue control. */
const CONFIDENCE_FLOOR = 0.5;
/** Candidates offered to the model per field from its first-choice system… */
const CANDIDATES_PER_FIELD = 6;
/** …and from its second-choice system (a yes/no box: SNOMED first, then LOINC). */
const SECONDARY_CANDIDATES = 3;
/** Targets per LLM call — a form is split into batches of this size. */
const BATCH_SIZE = 40;
/** Hard ceiling per run, so one click cannot fan out unbounded LLM calls. */
const MAX_TARGETS = 400;
/** Inline (no-AI) suggestions shown per field. */
const INLINE_PER_ITEM = 3;

/**
 * Terminology coding for a form: inline dictionary suggestions (no AI) and the
 * retrieve-then-select AI pass (#135, ADR-008).
 *
 * The hallucination control this whole feature hinges on: the model NEVER
 * produces a code. Retrieval (dictionary first, then the full reference
 * source) produces candidates; the model's only powers are choosing one of
 * them per field or declining. A fabricated code is structurally impossible —
 * anything it returns that is not in the offered candidate list is dropped.
 *
 * Fields are searched in the system that fits what they hold (SYSTEMS_BY_KIND):
 * measurements in LOINC, yes/no conditions in SNOMED first, answer options in
 * SNOMED. Non-English forms are searched with their English review
 * translation (ADR-007). Suggestions land as `source: 'ai', verified: false`
 * for the Approve flow, and NEVER overwrite an existing binding.
 */
@Injectable()
export class CodingSuggestService {
  private readonly logger = new Logger(CodingSuggestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly providerRegistry: ProviderRegistry,
    private readonly aiUsage: AiUsageService,
    private readonly terminology: TerminologyService,
    private readonly dictionary?: DictionaryService,
  ) {}

  /** Which of the two suggestion systems this tenant can search, and how fully. */
  private gates(systems: SystemAvailability[]) {
    const loinc = systems.find((s) => s.system === 'loinc');
    const snomed = systems.find((s) => s.system === 'snomed');
    return {
      loinc: loinc?.available === true,
      snomed: snomed?.available === true,
      snomedFull: snomed?.full === true,
      loincFull: loinc?.full === true,
    };
  }

  private async latestVersion(tenantId: string, formId: string) {
    const form = await this.prisma.form.findFirst({
      where: { id: formId, tenantId },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!form) throw new NotFoundException(`Form ${formId} not found`);
    const latest = form.versions[0];
    if (!latest?.uiSchema) throw new BadRequestException('Form has no definition to code');
    return latest as typeof latest & { translations?: unknown };
  }

  /**
   * Inline suggestions for every UNCODED field and option of the latest
   * version — the panel shows them under "Not mapped" as one-click chips. No
   * AI: dictionary matches only (plus the full LOINC table for fields when it
   * is loaded), and only exact/strong matches — a partial word match is a
   * search result, not a suggestion. Read-only.
   */
  async candidatesForForm(tenantId: string, formId: string): Promise<{ items: InlineCandidates[] }> {
    const latest = await this.latestVersion(tenantId, formId);
    const gate = this.gates(await this.terminology.systemsForTenant(tenantId));
    const targets = collectFieldTargets(latest.uiSchema, latest.dataSchema, latest.translations)
      .filter((t) => !t.coded)
      .slice(0, MAX_TARGETS);

    const indexes: Partial<Record<TargetSystem, DictionaryIndex>> = {};
    if (this.dictionary) {
      if (gate.loinc) indexes.loinc = await this.dictionary.loadIndex(tenantId, 'LOINC');
      if (gate.snomed) indexes.snomed = await this.dictionary.loadIndex(tenantId, 'SNOMED');
    }
    const referenceCache = new Map<string, LoincCandidate[]>();

    const items: InlineCandidates[] = [];
    for (const target of targets) {
      const text = retrievalText(target);
      const found: SystemCandidate[] = [];
      for (const system of SYSTEMS_BY_KIND[target.kind]) {
        const index = indexes[system];
        if (!index) continue;
        for (const c of index.search(text, INLINE_PER_ITEM)) {
          if (c.match !== 'partial') found.push({ ...c, system });
        }
      }
      // The long tail: the full LOINC table, for fields the dictionary missed.
      if (found.length === 0 && gate.loincFull && target.kind !== 'option' && SYSTEMS_BY_KIND[target.kind].includes('loinc')) {
        const key = text.toLowerCase();
        let reference = referenceCache.get(key);
        if (!reference) {
          reference = (await this.terminology.searchMerged(tenantId, 'loinc', text, INLINE_PER_ITEM)).filter(
            (c) => c.origin === 'reference',
          );
          referenceCache.set(key, reference);
        }
        for (const c of reference) if (c.match !== 'partial') found.push({ ...c, system: 'loinc' });
      }
      if (found.length > 0) {
        items.push({
          scope: target.scope,
          ...(target.optionCode !== undefined ? { optionCode: target.optionCode } : {}),
          candidates: rankInline(found).slice(0, INLINE_PER_ITEM),
        });
      }
    }
    return { items };
  }

  async suggestForForm(
    tenantId: string,
    formId: string,
    options?: { providerName?: string; ipAddress?: string | null; userId?: string; scope?: string },
  ): Promise<{ suggested: number; considered: number; skipped: string; truncated?: number }> {
    const gate = this.gates(await this.terminology.systemsForTenant(tenantId));
    if (!gate.loinc && !gate.snomed) {
      throw new BadRequestException(
        'No LOINC or SNOMED CT codes are available on this server — neither the standard dictionary ' +
          'nor the LOINC table is loaded (see docs/features/CLINICAL-TERMINOLOGY.md). ' +
          'Suggestions only ever choose among real codes.',
      );
    }

    const latest = await this.latestVersion(tenantId, formId);

    const providerSet = await this.providerRegistry.getProvidersForTenant(tenantId);
    const baseProvider = this.providerRegistry.getProvider(providerSet, options?.providerName);
    if (!baseProvider) throw new BadRequestException('No AI providers are configured');
    const provider = this.aiUsage.meter(baseProvider, {
      tenantId,
      userId: options?.userId,
      operation: 'coding.suggest',
      formId,
    });

    // Uncoded items only — human and prior-AI work is never overwritten.
    // Candidates come dictionary-first (ADR-008), so the same label converges
    // on the same standard code across forms and tenants.
    const uiSchema = structuredClone(latest.uiSchema) as Record<string, unknown>;
    const { targets, uncodedFields, truncated } = await this.collectTargets(
      tenantId,
      uiSchema,
      latest.dataSchema,
      latest.translations,
      gate,
      options?.scope,
    );
    if (options?.scope && uncodedFields === 0 && targets.length === 0) {
      return { suggested: 0, considered: 0, skipped: 'this field and its answers already have codes' };
    }
    if (targets.length === 0) {
      // Two opposite situations used to share one message. "Everything is
      // mapped" means the user is done; "nothing matched" means a data gap
      // they can act on — say which one it is.
      return {
        suggested: 0,
        considered: 0,
        skipped:
          uncodedFields === 0
            ? 'every field already has a code — nothing left to suggest'
            : `no candidates matched any of the ${uncodedFields} uncoded field${
                uncodedFields === 1 ? '' : 's'
              } — the loaded terminology tables may be too small (see docs/features/CLINICAL-TERMINOLOGY.md)`,
      };
    }

    // Batches keep each prompt bounded; a large form is no longer silently cut.
    const selections = new Map<string, { code: string; system?: string; confidence: number }>();
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const batch = await this.selectAmongCandidates(provider, targets.slice(i, i + BATCH_SIZE));
      for (const [k, v] of batch) selections.set(k, v);
    }

    let suggested = 0;
    for (const target of targets) {
      const choice = selections.get(targetKey(target));
      if (!choice || choice.confidence < CONFIDENCE_FLOOR) continue;
      // Structural guarantee: the choice must be one of the offered candidates.
      const candidate =
        target.candidates.find(
          (c) => c.code === choice.code && (!choice.system || choice.system === c.system),
        ) ?? target.candidates.find((c) => c.code === choice.code);
      if (!candidate) continue;

      this.writeCoding(uiSchema, target, {
        system: SYSTEM_URIS[candidate.system],
        code: candidate.code,
        display: candidate.display,
        source: 'ai',
        confidence: choice.confidence,
        verified: false,
      });
      suggested += 1;
    }

    if (suggested > 0) {
      // Suggestions are metadata on the DRAFT; a published latest version means
      // there is nothing safely writable, so require a draft.
      if (latest.publishedAt) {
        throw new BadRequestException(
          'The latest version is published. Open a draft first (any refine or coding edit forks one), then suggest.',
        );
      }
      await this.prisma.formVersion.update({
        where: { id: latest.id },
        data: { uiSchema: uiSchema as never },
      });
      await this.audit.record({
        tenantId,
        userId: options?.userId,
        ipAddress: options?.ipAddress,
        action: 'form.coding.suggest',
        resourceType: 'form_version',
        resourceId: latest.id,
        details: {
          formId,
          suggested,
          considered: targets.length,
          ...(options?.scope ? { scope: options.scope } : {}),
        },
      });
    }

    return {
      suggested,
      considered: targets.length,
      skipped: '',
      ...(truncated > 0 ? { truncated } : {}),
    };
  }

  /**
   * Every uncoded field/option with at least one candidate, plus how many
   * uncoded fields were seen at all — the difference between "all done" and
   * "nothing matched" in the caller's skip message. `onlyScope` narrows the
   * pass to one field and its answer options (the per-row sparkle button).
   */
  private async collectTargets(
    tenantId: string,
    uiSchema: Record<string, unknown>,
    dataSchema: unknown,
    translations: unknown,
    gate: { loinc: boolean; snomed: boolean; snomedFull: boolean },
    onlyScope?: string,
  ): Promise<{ targets: SuggestTarget[]; uncodedFields: number; truncated: number }> {
    const all = collectFieldTargets(uiSchema, dataSchema, translations).filter(
      (t) => !t.coded && (!onlyScope || t.scope === onlyScope),
    );
    const uncodedFields = all.filter((t) => t.optionCode === undefined).length;
    const truncated = Math.max(0, all.length - MAX_TARGETS);
    const targets: SuggestTarget[] = [];

    for (const item of all.slice(0, MAX_TARGETS)) {
      const text = retrievalText(item);
      const systems = SYSTEMS_BY_KIND[item.kind].filter((s) => (s === 'loinc' ? gate.loinc : gate.snomed));
      const candidates: SystemCandidate[] = [];
      for (const [i, system] of systems.entries()) {
        const found = await this.terminology.searchMerged(
          tenantId,
          system,
          text,
          i === 0 ? CANDIDATES_PER_FIELD : SECONDARY_CANDIDATES,
          system === 'snomed' ? { snomedFull: gate.snomedFull } : {},
        );
        for (const c of found) candidates.push({ ...c, system });
      }
      if (candidates.length === 0) continue;
      targets.push({
        scope: item.scope,
        ...(item.optionCode !== undefined ? { optionCode: item.optionCode } : {}),
        label:
          item.optionCode !== undefined
            ? `${item.fieldLabel ?? ''}: ${text}`
            : item.english
              ? `${item.english} (original: ${item.label})`
              : item.label,
        ...(item.section ? { section: item.section } : {}),
        kind: item.kind,
        candidates,
      });
    }
    return { targets, uncodedFields, truncated };
  }

  /**
   * One batched call: for each field, its label and its candidates; the model
   * answers with a code FROM THE LIST or null, plus confidence.
   */
  private async selectAmongCandidates(
    provider: { generate(p: string, s: string, o?: object): Promise<string> },
    targets: SuggestTarget[],
  ): Promise<Map<string, { code: string; system?: string; confidence: number }>> {
    const systemPrompt =
      'You map clinical form fields and answer options to standard terminology codes. For EVERY item you are shown, choose the single best ' +
      'candidate FROM ITS OWN CANDIDATE LIST, or null if none of the candidates genuinely means what the ' +
      'field asks. You cannot propose codes that are not listed. Candidates may come from LOINC (an ' +
      'observation or question: what is measured or asked) and SNOMED CT (a condition, finding or answer ' +
      'concept): pick the system that matches what the field records — a measurement is LOINC, a yes/no ' +
      'about a condition is the SNOMED condition, an answer option is a SNOMED answer concept. Use the ' +
      'section and field type as context. Be conservative: a wrong code on clinical data is worse than ' +
      'none — prefer null over a stretch. Respond with JSON only: ' +
      '{"selections":[{"key":"<key>","system":"<LOINC|SNOMED>","code":"<code or null>","confidence":<0..1>}]}';

    // "json" must appear in the user message too — OpenAI's json_object mode
    // rejects the request otherwise (the same quirk as issue #99).
    const userPrompt =
      'Choose codes for these fields and respond with the JSON shape from the instructions.\n' +
      'Fields and their candidates:\n' +
      JSON.stringify(
        targets.map((t) => ({
          key: targetKey(t),
          fieldLabel: t.label,
          ...(t.section ? { section: t.section } : {}),
          fieldType: t.kind,
          candidates: t.candidates.map((c) => ({
            system: c.system === 'snomed' ? 'SNOMED' : c.system.toUpperCase(),
            code: c.code,
            name: c.display,
            ...(c.origin === 'global' || c.origin === 'tenant' ? { standard: true } : {}),
          })),
        })),
        null,
        1,
      );

    let raw: string;
    try {
      raw = await provider.generate(userPrompt, systemPrompt, {
        temperature: 0,
        maxTokens: 8192,
        jsonMode: true,
      });
    } catch (err) {
      // Provider errors carry SDK internals; log them, surface something safe.
      this.logger.error(`Coding suggestion call failed: ${String(err)}`);
      throw new BadRequestException(
        'The AI provider rejected the suggestion request. Nothing was changed — try again.',
      );
    }

    const out = new Map<string, { code: string; system?: string; confidence: number }>();
    try {
      const parsed = JSON.parse(raw.replace(/```(?:json)?/gi, '').trim()) as {
        selections?: Array<{ key?: unknown; code?: unknown; system?: unknown; confidence?: unknown }>;
      };
      for (const s of parsed.selections ?? []) {
        if (typeof s.key === 'string' && typeof s.code === 'string' && s.code) {
          const system =
            typeof s.system === 'string'
              ? ({ LOINC: 'loinc', SNOMED: 'snomed', 'SNOMED CT': 'snomed', ICD10: 'icd10' } as Record<string, string>)[
                  s.system.toUpperCase()
                ]
              : undefined;
          out.set(s.key, {
            code: s.code,
            ...(system ? { system } : {}),
            confidence: typeof s.confidence === 'number' ? s.confidence : 0,
          });
        }
      }
    } catch (err) {
      // A malformed selection response yields zero suggestions, never an error
      // surfaced to the user — the pass is best-effort by design.
      this.logger.warn(`Could not parse coding selections: ${String(err)}`);
    }
    return out;
  }

  private writeCoding(
    uiSchema: Record<string, unknown>,
    target: SuggestTarget,
    coding: Record<string, unknown>,
  ): void {
    const find = (node: unknown): Record<string, unknown> | null => {
      if (!node || typeof node !== 'object') return null;
      const el = node as Record<string, unknown>;
      if (el.type === 'Control' && el.scope === target.scope) return el;
      if (Array.isArray(el.elements)) {
        for (const child of el.elements) {
          const found = find(child);
          if (found) return found;
        }
      }
      return null;
    };
    const control = find((uiSchema.layout ?? uiSchema) as Record<string, unknown>);
    if (!control) return;
    const options = (control.options ??= {}) as Record<string, unknown>;
    const omf = (options.omf ??= {}) as Record<string, unknown>;
    if (target.optionCode !== undefined) {
      const optionCoding = (omf.optionCoding ??= {}) as Record<string, unknown>;
      optionCoding[target.optionCode] = [coding];
    } else {
      omf.coding = [coding];
    }
  }
}

const MATCH_ORDER = { exact: 0, strong: 1, partial: 2 } as const;

/**
 * Exact before strong, the standard dictionary before the long tail; stable
 * otherwise. When something matches exactly, the near-misses are noise ("No"
 * is "No", not "No known allergy") and are dropped.
 */
function rankInline(found: SystemCandidate[]): SystemCandidate[] {
  const seen = new Set<string>();
  const hasExact = found.some((c) => c.match === 'exact');
  return found
    .filter((c) => !hasExact || c.match === 'exact')
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        MATCH_ORDER[a.c.match ?? 'partial'] - MATCH_ORDER[b.c.match ?? 'partial'] ||
        Number(a.c.origin === 'reference') - Number(b.c.origin === 'reference') ||
        a.i - b.i,
    )
    .map(({ c }) => c)
    .filter((c) => {
      const k = `${c.system}|${c.code}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}
