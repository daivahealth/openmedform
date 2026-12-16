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

export interface DictionaryCandidate {
  code: string;
  display: string;
  origin: DictionaryOrigin;
}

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
            ],
          },
        ],
      },
      take: RANK_POOL,
    });

    const byCode = new Map<string, { display: string; origin: DictionaryOrigin; score: number }>();
    for (const row of pool) {
      const score = scoreEntry(row, tokens, text);
      const prior = byCode.get(row.code);
      const isGlobal = row.tenantId === null;
      if (!prior) {
        byCode.set(row.code, { display: row.display, origin: isGlobal ? 'global' : 'tenant', score });
      } else {
        prior.score = Math.max(prior.score, score);
        if (isGlobal) {
          prior.display = row.display;
          prior.origin = 'global';
        }
      }
    }
    const top = [...byCode.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);
    // A hit on an org synonym of a STANDARD code is still the standard code.
    const tenantOnly = top.filter(([, v]) => v.origin === 'tenant');
    if (tenantOnly.length > 0) {
      const globals = await this.prisma.dictionaryEntry.findMany({
        where: { tenantId: null, system, code: { in: tenantOnly.map(([code]) => code) } },
        select: { code: true, display: true },
      });
      for (const g of globals) {
        const hit = byCode.get(g.code);
        if (hit) {
          hit.origin = 'global';
          hit.display = g.display;
        }
      }
    }
    return top.map(([code, v]) => ({ code, display: v.display, origin: v.origin }));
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
    if (displayWords.some((w) => w.startsWith(token))) score += 3;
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
  // A display that IS the query ("Yes", "Heart rate") is the best text hit.
  if (display === text.toLowerCase()) score += 2;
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
