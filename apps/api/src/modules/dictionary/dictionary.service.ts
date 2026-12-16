import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type DictionaryEntry } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import type { RequestUser } from '../../common/types/jwt-payload.interface';
import { tokenize } from '../terminology/search-text';
import {
  DICTIONARY_SYSTEM_URIS,
  normalizeCode,
  type DictionarySystemName,
} from './dictionary-codes';
import type {
  CreateDictionaryEntryDto,
  ListDictionaryQueryDto,
  UpdateDictionaryEntryDto,
} from './dto/dictionary-entry.dto';

/** Where a dictionary row comes from, as the UI badges it. */
export type DictionaryOrigin = 'global' | 'tenant';

/**
 * How well a candidate matches the query: `exact` — the code, the display or
 * one whole synonym IS the query; `strong` — every query word is a display
 * word or a synonym word; `partial` — only some words matched. The panel
 * offers exact/strong hits as one-click suggestions, never partial ones.
 */
export type MatchQuality = 'exact' | 'strong' | 'partial';

export interface DictionaryCandidate {
  code: string;
  display: string;
  origin: DictionaryOrigin;
  match: MatchQuality;
}

/** An in-memory, per-request view of one system's visible dictionary. */
export interface DictionaryIndex {
  search(query: string, limit?: number): DictionaryCandidate[];
}

/** Learned labels kept per tenant row — enough for real variety, bounded. */
const MAX_LEARNED_SYNONYMS = 40;
/** Separator for learned synonym phrases (curated rows use free text). */
const SYNONYM_SEPARATOR = '; ';

export interface DictionaryEntryView {
  id: string;
  scope: DictionaryOrigin;
  system: DictionarySystemName;
  systemUri: string;
  code: string;
  display: string;
  synonyms: string | null;
  category: string | null;
  status: 'ACTIVE' | 'RETIRED';
  notes: string | null;
  /** A tenant row on a code that is also global: it only adds synonyms. */
  extendsGlobal?: boolean;
  /** Whether the CALLER may edit/retire this row — the page reads this. */
  editable: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Roles that may add/edit/retire their own tenant's entries. */
export const TENANT_DICTIONARY_EDITORS = ['SUPER_ADMIN', 'TENANT_ADMIN', 'FORM_DESIGNER'];

/** Bounded candidate pool for in-JS ranking — no raw SQL, per repo rules. */
const RANK_POOL = 300;

/**
 * The standard data dictionary (ADR-008): global curated codes plus each
 * tenant's own extension, in one table.
 *
 * Tenant safety: every read is scoped to `tenant_id IS NULL OR tenant_id =
 * caller`; every write to a tenant row checks ownership; global rows are
 * written only by SUPER_ADMIN. Every write is audited AFTER it commits.
 */
@Injectable()
export class DictionaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private visibleTo(tenantId: string): Prisma.DictionaryEntryWhereInput {
    return { OR: [{ tenantId: null }, { tenantId }] };
  }

  async list(user: RequestUser, query: ListDictionaryQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 50;
    const where: Prisma.DictionaryEntryWhereInput = {
      AND: [
        query.scope === 'global'
          ? { tenantId: null }
          : query.scope === 'tenant'
            ? { tenantId: user.tenantId }
            : this.visibleTo(user.tenantId),
        ...(query.system ? [{ system: query.system }] : []),
        ...(query.status === 'all' ? [] : [{ status: query.status ?? 'ACTIVE' }]),
        ...(query.category ? [{ category: query.category }] : []),
      ],
    };

    const tokens = tokenize(query.q ?? '');
    const text = (query.q ?? '').trim();
    let rows: DictionaryEntry[];
    let total: number;

    if (text.length > 0) {
      // Text search: filter in SQL, rank in JS over a bounded pool.
      const textWhere: Prisma.DictionaryEntryWhereInput = {
        AND: [
          where,
          {
            OR: [
              { code: { equals: text, mode: 'insensitive' } },
              ...tokens.flatMap((token) => [
                { display: { contains: token, mode: 'insensitive' as const } },
                { synonyms: { contains: token, mode: 'insensitive' as const } },
              ]),
            ],
          },
        ],
      };
      const pool = await this.prisma.dictionaryEntry.findMany({ where: textWhere, take: RANK_POOL });
      const ranked = rank(pool, tokens, text);
      total = ranked.length;
      rows = ranked.slice((page - 1) * pageSize, page * pageSize);
    } else {
      [rows, total] = await Promise.all([
        this.prisma.dictionaryEntry.findMany({
          where,
          orderBy: [{ system: 'asc' }, { category: 'asc' }, { display: 'asc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        this.prisma.dictionaryEntry.count({ where }),
      ]);
    }

    const globalCodes = await this.globalCodesFor(rows.filter((r) => r.tenantId !== null));
    return {
      items: rows.map((row) => this.view(user, row, globalCodes)),
      total,
      page,
      pageSize,
    };
  }

  /** Counts per system and scope for the page header and the systems report. */
  async summary(tenantId: string) {
    const groups = await this.prisma.dictionaryEntry.groupBy({
      by: ['system', 'tenantId'],
      where: { AND: [this.visibleTo(tenantId), { status: 'ACTIVE' }] },
      _count: { _all: true },
    });
    const out: Record<DictionarySystemName, { global: number; tenant: number }> = {
      LOINC: { global: 0, tenant: 0 },
      SNOMED: { global: 0, tenant: 0 },
      ICD10: { global: 0, tenant: 0 },
      LOCAL: { global: 0, tenant: 0 },
    };
    for (const g of groups) {
      out[g.system][g.tenantId === null ? 'global' : 'tenant'] += g._count._all;
    }
    return out;
  }

  /** Distinct categories in use, for the page's filter. */
  async categories(tenantId: string, system?: DictionarySystemName) {
    const rows = await this.prisma.dictionaryEntry.findMany({
      where: { AND: [this.visibleTo(tenantId), ...(system ? [{ system }] : [])] },
      distinct: ['category'],
      select: { category: true },
      orderBy: { category: 'asc' },
    });
    return rows.map((r) => r.category).filter((c): c is string => !!c);
  }

  async get(user: RequestUser, id: string): Promise<DictionaryEntryView> {
    const row = await this.findVisible(user.tenantId, id);
    const globalCodes = await this.globalCodesFor(row.tenantId ? [row] : []);
    return this.view(user, row, globalCodes);
  }

  async create(user: RequestUser, dto: CreateDictionaryEntryDto, ipAddress?: string | null) {
    const scope = dto.scope ?? 'tenant';
    if (scope === 'global' && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only a super admin can add to the global dictionary.');
    }
    if (dto.system === 'LOCAL' && scope === 'global') {
      throw new BadRequestException('LOCAL code systems are tenant-only.');
    }
    if (dto.system === 'LOCAL' && !dto.systemUri) {
      throw new BadRequestException('A LOCAL code needs systemUri (your code system URI).');
    }
    if (dto.system !== 'LOCAL' && dto.systemUri) {
      throw new BadRequestException('systemUri is only for LOCAL codes.');
    }

    const normalized = normalizeCode(dto.system, dto.code);
    if ('error' in normalized) throw new BadRequestException(normalized.error);
    const code = normalized.code;
    const tenantId = scope === 'global' ? null : user.tenantId;

    // A tenant row on a code that is already global only extends it with
    // synonyms: the global display wins, so the code reads the same for
    // every customer.
    const global =
      tenantId && dto.system !== 'LOCAL'
        ? await this.prisma.dictionaryEntry.findFirst({
            where: { tenantId: null, system: dto.system, code },
          })
        : null;
    const display =
      global?.display || dto.display?.trim() || (await this.referenceDisplay(dto.system, code));
    if (!display) {
      throw new BadRequestException(
        `display is required — ${code} is not in the loaded ${dto.system} reference table.`,
      );
    }

    let row: DictionaryEntry;
    try {
      row = await this.prisma.dictionaryEntry.create({
        data: {
          tenantId,
          system: dto.system,
          systemUri: dto.system === 'LOCAL' ? dto.systemUri : null,
          code,
          display,
          synonyms: emptyToNull(dto.synonyms),
          category: emptyToNull(dto.category) ?? global?.category ?? null,
          notes: emptyToNull(dto.notes),
          createdBy: user.userId,
          updatedBy: user.userId,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          `${dto.system} ${code} is already in the ${scope === 'global' ? 'global' : "organization's"} dictionary.`,
        );
      }
      throw err;
    }

    await this.audit.record({
      tenantId: user.tenantId,
      userId: user.userId,
      ipAddress,
      action: 'dictionary.entry.create',
      resourceType: 'dictionary_entry',
      resourceId: row.id,
      details: { scope, system: row.system, code: row.code, extendsGlobal: !!global },
    });
    return this.view(user, row, new Set(global ? [`${row.system}|${row.code}`] : []));
  }

  async update(
    user: RequestUser,
    id: string,
    dto: UpdateDictionaryEntryDto,
    ipAddress?: string | null,
  ) {
    const row = await this.findWritable(user, id);
    const extendsGlobal = row.tenantId
      ? (await this.globalCodesFor([row])).has(`${row.system}|${row.code}`)
      : false;
    if (extendsGlobal && dto.display !== undefined && dto.display.trim() !== row.display) {
      throw new BadRequestException(
        'This code is in the global dictionary; its display is standard. Add synonyms instead.',
      );
    }

    const data: Prisma.DictionaryEntryUpdateInput = { updatedBy: user.userId };
    if (dto.display !== undefined) data.display = dto.display.trim();
    if (dto.synonyms !== undefined) data.synonyms = emptyToNull(dto.synonyms);
    if (dto.category !== undefined) data.category = emptyToNull(dto.category);
    if (dto.notes !== undefined) data.notes = emptyToNull(dto.notes);

    const updated = await this.prisma.dictionaryEntry.update({ where: { id: row.id }, data });
    await this.audit.record({
      tenantId: user.tenantId,
      userId: user.userId,
      ipAddress,
      action: 'dictionary.entry.update',
      resourceType: 'dictionary_entry',
      resourceId: row.id,
      details: {
        scope: row.tenantId ? 'tenant' : 'global',
        system: row.system,
        code: row.code,
        fields: Object.keys(dto),
      },
    });
    return this.view(user, updated, new Set(extendsGlobal ? [`${row.system}|${row.code}`] : []));
  }

  /** Retire / restore. Entries are never deleted: forms may still bind them. */
  async setStatus(
    user: RequestUser,
    id: string,
    status: 'ACTIVE' | 'RETIRED',
    ipAddress?: string | null,
  ) {
    const row = await this.findWritable(user, id);
    const previous = row.status;
    const updated =
      previous === status
        ? row
        : await this.prisma.dictionaryEntry.update({
            where: { id: row.id },
            data: { status, updatedBy: user.userId },
          });
    if (previous !== status) {
      await this.audit.record({
        tenantId: user.tenantId,
        userId: user.userId,
        ipAddress,
        action: status === 'RETIRED' ? 'dictionary.entry.retire' : 'dictionary.entry.restore',
        resourceType: 'dictionary_entry',
        resourceId: row.id,
        details: { scope: row.tenantId ? 'tenant' : 'global', system: row.system, code: row.code },
      });
    }
    const globalCodes = await this.globalCodesFor(row.tenantId ? [row] : []);
    return this.view(user, updated, globalCodes);
  }

  /**
   * Ranked ACTIVE dictionary candidates for a label or typed query — what the
   * Dictionary panel search and the AI suggestion pass offer FIRST, so the
   * same field converges on the same code. A tenant synonyms row and the
   * global row it extends collapse into one candidate with the global display.
   */
  async searchCandidates(
    tenantId: string,
    system: Exclude<DictionarySystemName, 'LOCAL'>,
    query: string,
    limit = 8,
  ): Promise<DictionaryCandidate[]> {
    const text = query.trim();
    const tokens = tokenize(text);
    if (tokens.length === 0 && text.length === 0) return [];

    const pool = await this.prisma.dictionaryEntry.findMany({
      where: {
        AND: [
          this.visibleTo(tenantId),
          { system, status: 'ACTIVE' },
          {
            OR: [
              { code: { equals: text, mode: 'insensitive' } },
              ...tokens.flatMap((token) => [
                { display: { contains: token, mode: 'insensitive' as const } },
                { synonyms: { contains: token, mode: 'insensitive' as const } },
              ]),
              // Text with no Latin tokens (a Malayalam or Arabic label) can
              // still hit a synonym the org learned from an approval.
              ...(tokens.length === 0
                ? [
                    { display: { equals: text, mode: 'insensitive' as const } },
                    { synonyms: { contains: text, mode: 'insensitive' as const } },
                  ]
                : []),
            ],
          },
        ],
      },
      take: RANK_POOL,
    });

    const top = collapseAndRank(pool, tokens, text, limit);
    // A hit on an org synonym of a STANDARD code is still the standard code.
    const tenantOnly = top.filter((c) => c.origin === 'tenant');
    if (tenantOnly.length > 0) {
      const globals = await this.prisma.dictionaryEntry.findMany({
        where: { tenantId: null, system, code: { in: tenantOnly.map((c) => c.code) } },
        select: { code: true, display: true },
      });
      for (const g of globals) {
        const hit = top.find((c) => c.code === g.code);
        if (hit) {
          hit.origin = 'global';
          hit.display = g.display;
        }
      }
    }
    return top;
  }

  /**
   * Every ACTIVE entry of one system visible to the tenant, loaded once and
   * searched in memory — for whole-form passes (inline suggestions, the AI
   * pass) that would otherwise run one query per field. A system holds about
   * a thousand curated rows plus the org's own, so this is cheap.
   */
  async loadIndex(
    tenantId: string,
    system: Exclude<DictionarySystemName, 'LOCAL'>,
  ): Promise<DictionaryIndex> {
    const rows = await this.prisma.dictionaryEntry.findMany({
      where: { AND: [this.visibleTo(tenantId), { system, status: 'ACTIVE' }] },
    });
    const globalDisplay = new Map(rows.filter((r) => r.tenantId === null).map((r) => [r.code, r.display]));
    const cache = new Map<string, DictionaryCandidate[]>();
    return {
      search(query: string, limit = 8) {
        const text = query.trim();
        const key = `${limit}|${text.toLowerCase()}`;
        const cached = cache.get(key);
        if (cached) return cached.map((c) => ({ ...c }));
        const tokens = tokenize(text);
        const top =
          text.length === 0
            ? []
            : collapseAndRank(
                rows.filter((r) => couldMatch(r, tokens, text)),
                tokens,
                text,
                limit,
              );
        for (const c of top) {
          const display = globalDisplay.get(c.code);
          if (display) {
            c.origin = 'global';
            c.display = display;
          }
        }
        cache.set(key, top);
        return top.map((c) => ({ ...c }));
      },
    };
  }

  /**
   * Learn from a reviewer's verified binding: the field label they bound
   * becomes an org synonym of that code, so the next form that asks the same
   * thing — in the same words, or the same language — finds it first.
   *
   * Writes only the CALLER's tenant rows (never global). A code already in
   * the global dictionary gets a synonyms-only extension row; a code that is
   * not in the dictionary at all (picked from the full LOINC table) gets a
   * tenant entry, so the org's dictionary grows with what it actually uses.
   * Retired tenant rows are respected — nothing is re-learned onto them.
   * Best-effort: callers must not fail the binding when this throws.
   */
  async learnFromBindings(
    tenantId: string,
    userId: string | undefined,
    items: Array<{
      system: Exclude<DictionarySystemName, 'LOCAL'>;
      code: string;
      display?: string;
      labels: string[];
    }>,
    ipAddress?: string | null,
  ): Promise<number> {
    let learned = 0;
    for (const item of items) {
      const normalized = normalizeCode(item.system, item.code);
      if ('error' in normalized) continue;
      const code = normalized.code;
      const [global, own] = await Promise.all([
        this.prisma.dictionaryEntry.findFirst({ where: { tenantId: null, system: item.system, code } }),
        this.prisma.dictionaryEntry.findFirst({ where: { tenantId, system: item.system, code } }),
      ]);
      if (own?.status === 'RETIRED') continue;

      const known = (phrase: string) =>
        [global, own].some(
          (row) =>
            !!row &&
            (row.code.toLowerCase() === phrase ||
              row.display.trim().toLowerCase() === phrase ||
              synonymPhrases(row.synonyms).includes(phrase)),
        );
      const fresh: string[] = [];
      for (const raw of item.labels) {
        const label = raw.replace(/\s+/g, ' ').trim();
        const phrase = label.toLowerCase();
        if (label.length < 2 || label.length > 120 || /^\d+$/.test(label)) continue;
        if (known(phrase) || fresh.some((f) => f.toLowerCase() === phrase)) continue;
        fresh.push(label);
      }
      if (fresh.length === 0) continue;

      let rowId: string;
      if (own) {
        const existing = (own.synonyms ?? '').trim();
        // Learned phrases go first: earlier synonyms rank higher.
        const merged = [...fresh, ...(existing ? [existing] : [])].join(SYNONYM_SEPARATOR);
        if (synonymPhrases(own.synonyms).length >= MAX_LEARNED_SYNONYMS) continue;
        await this.prisma.dictionaryEntry.update({
          where: { id: own.id },
          data: { synonyms: merged.slice(0, 4000), updatedBy: userId ?? null },
        });
        rowId = own.id;
      } else {
        const display =
          global?.display || item.display?.trim() || (await this.referenceDisplay(item.system, code));
        if (!display) continue;
        try {
          const row = await this.prisma.dictionaryEntry.create({
            data: {
              tenantId,
              system: item.system,
              systemUri: null,
              code,
              display,
              synonyms: fresh.join(SYNONYM_SEPARATOR),
              category: global?.category ?? null,
              notes: 'Learned from a verified form binding.',
              createdBy: userId ?? null,
              updatedBy: userId ?? null,
            },
          });
          rowId = row.id;
        } catch (err) {
          // A concurrent learn created it first — fine, skip.
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
          throw err;
        }
      }
      learned += 1;
      await this.audit.record({
        tenantId,
        userId,
        ipAddress,
        action: 'dictionary.entry.learn',
        resourceType: 'dictionary_entry',
        resourceId: rowId,
        details: { system: item.system, code, synonyms: fresh, extendsGlobal: !!global, created: !own },
      });
    }
    return learned;
  }

  /** ACTIVE dictionary entries visible to a tenant, per system. */
  async activeCount(tenantId: string, system: DictionarySystemName): Promise<number> {
    return this.prisma.dictionaryEntry.count({
      where: { AND: [this.visibleTo(tenantId), { system, status: 'ACTIVE' }] },
    });
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private async findVisible(tenantId: string, id: string): Promise<DictionaryEntry> {
    const row = await this.prisma.dictionaryEntry.findFirst({
      where: { AND: [{ id }, this.visibleTo(tenantId)] },
    });
    // Another tenant's row is indistinguishable from a missing one.
    if (!row) throw new NotFoundException(`Dictionary entry ${id} not found`);
    return row;
  }

  private async findWritable(user: RequestUser, id: string): Promise<DictionaryEntry> {
    const row = await this.findVisible(user.tenantId, id);
    if (row.tenantId === null && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('The global dictionary is managed by super admins.');
    }
    return row;
  }

  private canEdit(user: RequestUser, row: DictionaryEntry): boolean {
    if (row.tenantId === null) return user.role === 'SUPER_ADMIN';
    return row.tenantId === user.tenantId && TENANT_DICTIONARY_EDITORS.includes(user.role);
  }

  /** Which of these tenant rows' codes also exist globally ("system|code"). */
  private async globalCodesFor(rows: DictionaryEntry[]): Promise<Set<string>> {
    const candidates = rows.filter((r) => r.tenantId !== null && r.system !== 'LOCAL');
    if (candidates.length === 0) return new Set();
    const globals = await this.prisma.dictionaryEntry.findMany({
      where: {
        tenantId: null,
        OR: candidates.map((r) => ({ system: r.system, code: r.code })),
      },
      select: { system: true, code: true },
    });
    return new Set(globals.map((g) => `${g.system}|${g.code}`));
  }

  private view(user: RequestUser, row: DictionaryEntry, globalCodes: Set<string>): DictionaryEntryView {
    const extendsGlobal = row.tenantId !== null && globalCodes.has(`${row.system}|${row.code}`);
    return {
      id: row.id,
      scope: row.tenantId === null ? 'global' : 'tenant',
      system: row.system,
      systemUri:
        row.system === 'LOCAL' ? (row.systemUri ?? '') : DICTIONARY_SYSTEM_URIS[row.system],
      code: row.code,
      display: row.display,
      synonyms: row.synonyms,
      category: row.category,
      status: row.status,
      notes: row.notes,
      ...(extendsGlobal ? { extendsGlobal: true } : {}),
      editable: this.canEdit(user, row),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Display from the full reference tables, to prefill a tenant entry. */
  private async referenceDisplay(system: DictionarySystemName, code: string) {
    if (system === 'LOINC') {
      return (await this.prisma.loincCode.findUnique({ where: { code } }))?.longCommonName ?? null;
    }
    if (system === 'ICD10') {
      return (await this.prisma.icd10Code.findUnique({ where: { code } }))?.title ?? null;
    }
    return null;
  }
}

function emptyToNull(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Exact code beats everything; a token in the display beats one in the
 * synonyms (earlier synonyms weigh more — curated rows lead with the
 * abbreviation the code IS); shorter displays win ties.
 */
const HISTORY_CONTEXT = /^(fh|h\/o)\s*:|history of|family history/;
const HISTORY_TOKENS = new Set(['history', 'family', 'fh', 'h/o', 'ho', 'past', 'previous', 'prior']);

function scoreEntry(
  row: Pick<DictionaryEntry, 'code' | 'display' | 'synonyms'>,
  tokens: string[],
  text: string,
): number {
  if (row.code.toLowerCase() === text.toLowerCase()) return 1000;
  const display = row.display.toLowerCase();
  const synonyms = (row.synonyms ?? '').toLowerCase();
  const synonymWords = new Set(synonyms.split(/[^a-z0-9%/]+/));
  const displayWords = display.split(/[^a-z0-9%/]+/);
  let score = 0;
  for (const token of tokens) {
    // A word that STARTS with the token is the term; letters buried inside
    // another word are not ("yes" in "eyes").
    if (displayWords.some((w) => wordEq(w, token))) score += 3;
    // A word that merely starts with it is what someone is still typing
    // ("hem…"), weaker than the word itself ("age" is not "agent").
    else if (displayWords.some((w) => w.startsWith(token))) score += 2;
    else if (display.includes(token)) score += 1.5;
    else {
      const idx = synonyms.indexOf(token);
      if (idx >= 0) {
        score += 1 + 0.9 * (1 - idx / Math.max(synonyms.length, 1));
        // "Hb" IS haemoglobin's abbreviation; inside "HbS" it is a different test.
        if (synonymWords.has(token)) score += 0.5;
      }
    }
  }
  // A one-word query that is this concept's own abbreviation or synonym
  // ("hypertension" on "Hypertensive disorder", "pulse" on "Heart rate")
  // beats a longer concept that merely contains the word.
  if (
    tokens.length === 1 &&
    synonymWords.has(tokens[0]) &&
    !displayWords.some((w) => wordEq(w, tokens[0]))
  ) {
    score += 3;
  }
  // A display that IS the query ("Yes", "Heart rate") is the best text hit.
  if (display === text.toLowerCase()) score += 2;
  // …and a concept whose own words are all in the query is what it asks
  // ("Thrombophilia" for "Known thrombophilia", over "Known absent").
  score += 2 * displayCoverage(row.display, tokens);
  // SNOMED "FH: …" / "H/O: …" / "History of …" concepts are a different
  // question from the condition itself; rank them below it unless the query
  // asks about history.
  if (HISTORY_CONTEXT.test(display) && !tokens.some((t) => HISTORY_TOKENS.has(t))) score -= 2.5;
  return score - row.display.length / 1000;
}

function rank(rows: DictionaryEntry[], tokens: string[], text: string): DictionaryEntry[] {
  return rows
    .map((row) => ({ row, score: scoreEntry(row, tokens, text) + (row.tenantId ? 0.01 : 0) }))
    .sort((a, b) => b.score - a.score)
    .map(({ row }) => row);
}

/** The whole phrases of a synonyms string (learned ones are `; `-separated). */
function synonymPhrases(synonyms: string | null): string[] {
  return (synonyms ?? '')
    .split(/[;|]/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
}

/** Cheap prefilter for the in-memory index — mirrors the SQL pool query. */
function couldMatch(
  row: Pick<DictionaryEntry, 'code' | 'display' | 'synonyms'>,
  tokens: string[],
  text: string,
): boolean {
  const t = text.toLowerCase();
  if (row.code.toLowerCase() === t) return true;
  const display = row.display.toLowerCase();
  const synonyms = (row.synonyms ?? '').toLowerCase();
  if (tokens.length === 0) return display === t || synonyms.includes(t);
  return tokens.some((token) => display.includes(token) || synonyms.includes(token));
}

/** The same word, or a plural/inflection of it ("cancer"/"cancers"); never a mere prefix ("over"/"overweight"). */
function wordEq(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 2;
}

/**
 * How much of the concept's OWN name the query covers (0..1). A form label
 * is usually wordier than the concept ("Known thrombophilia",
 * "Obesity (BMI over 30)"): a concept whose every word is in the label is
 * what the label asks, even when the label has extra words.
 */
function displayCoverage(display: string, tokens: string[]): number {
  const words = tokenize(display);
  if (words.length === 0) return 0;
  return words.filter((w) => tokens.some((t) => wordEq(w, t))).length / words.length;
}

/** See {@link MatchQuality}. */
export function matchQuality(
  row: Pick<DictionaryEntry, 'code' | 'display' | 'synonyms'>,
  tokens: string[],
  text: string,
): MatchQuality {
  const t = text.trim().toLowerCase();
  if (!t) return 'partial';
  const display = row.display.toLowerCase();
  const synonyms = (row.synonyms ?? '').toLowerCase();
  if (row.code.toLowerCase() === t || display === t || synonymPhrases(row.synonyms).includes(t)) {
    return 'exact';
  }
  const synonymWords = new Set(synonyms.split(/[^a-z0-9%/]+/));
  // A one-word query that is one of the curated abbreviations ("SpO2").
  if (!/\s/.test(t) && synonymWords.has(t)) return 'strong';
  if (tokens.length === 0) return 'partial';
  const displayWords = display.split(/[^a-z0-9%/]+/);
  const matched = tokens.filter(
    (token) => displayWords.some((w) => wordEq(w, token)) || synonymWords.has(token),
  ).length;
  const coverage = displayCoverage(row.display, tokens);
  // At least one real word ("Age", "Pain"), not a bare number or unit.
  const hasRealWord = tokenize(row.display).some((w) => w.length >= 3 && /[a-z]/.test(w));
  if (
    matched === tokens.length ||
    (coverage === 1 && hasRealWord) ||
    (matched >= 2 && matched / tokens.length >= 0.75)
  ) {
    return 'strong';
  }
  return 'partial';
}

const MATCH_RANK: Record<MatchQuality, number> = { exact: 2, strong: 1, partial: 0 };

/**
 * Rank a pool and collapse a tenant row and the global row it extends into
 * one candidate (best score and best match of the two; global display wins).
 */
function collapseAndRank(
  pool: DictionaryEntry[],
  tokens: string[],
  text: string,
  limit: number,
): DictionaryCandidate[] {
  const byCode = new Map<string, { display: string; origin: DictionaryOrigin; score: number; match: MatchQuality }>();
  for (const row of pool) {
    let score = scoreEntry(row, tokens, text);
    const match = matchQuality(row, tokens, text);
    // A label the org bound before is the strongest text signal there is.
    if (match === 'exact' && row.code.toLowerCase() !== text.toLowerCase()) score += 4;
    const prior = byCode.get(row.code);
    const isGlobal = row.tenantId === null;
    if (!prior) {
      byCode.set(row.code, { display: row.display, origin: isGlobal ? 'global' : 'tenant', score, match });
    } else {
      prior.score = Math.max(prior.score, score);
      if (MATCH_RANK[match] > MATCH_RANK[prior.match]) prior.match = match;
      if (isGlobal) {
        prior.display = row.display;
        prior.origin = 'global';
      }
    }
  }
  return [...byCode.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit)
    .map(([code, v]) => ({ code, display: v.display, origin: v.origin, match: v.match }));
}
