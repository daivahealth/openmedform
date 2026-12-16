import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Patch,
  Logger,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequestUser } from '../../common/types/jwt-payload.interface';
import { DesignerService, type CodingWrite } from './designer.service';
import type { ImageContent } from '../ai-builder/providers/llm-provider.interface';
import { Throttle } from '@nestjs/throttler';
import { AI_THROTTLE } from '../../common/throttle.config';

@Controller('forms')
export class DesignerController {
  private readonly logger = new Logger(DesignerController.name);

  constructor(private readonly designer: DesignerService) {}

  /**
   * Prompt-based refinement of a jsonforms form, streamed over SSE (same
   * transport the Form.io AI-refine uses), so the review UI can show progress.
   */
  @Throttle(AI_THROTTLE)
  @Post(':id/jsonforms/refine')
  @UseInterceptors(
    FileInterceptor('image', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimetype)) {
          cb(new BadRequestException('Only PNG, JPEG, WebP, or GIF images are accepted'), false);
          return;
        }
        cb(null, true);
      },
    }),
  )
  async refine(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { instruction: string; provider?: string },
    @UploadedFile() image: Express.Multer.File | undefined,
    @Ip() ip: string,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (type: string, data: unknown) =>
      res.write(`data: ${JSON.stringify({ type, ...(data as object) })}\n\n`);

    try {
      if (!body?.instruction?.trim()) {
        throw new BadRequestException('instruction is required');
      }
      const result = await this.designer.refine(
        user.tenantId,
        id,
        body.instruction,
        body.provider,
        (message) => send('progress', { message }),
        ip,
        user.userId,
        image
          ? {
              buffer: image.buffer,
              // The multer file filter above admits only this MIME-type union.
              mimeType: image.mimetype as ImageContent['mediaType'],
            }
          : undefined,
      );
      send('result', result);
    } catch (err) {
      // Only BadRequestException messages are written FOR the user — everything
      // else is an internal failure whose message is not fit to send.
      //
      // A Prisma validation error, for instance, pretty-prints the entire
      // failing query: 114 KB of the form's own schema, absolute server paths
      // and source line numbers, all of which used to be streamed straight into
      // the browser. Unreadable as an error, and it leaks server internals.
      if (err instanceof BadRequestException) {
        const response = err.getResponse() as { message?: string };
        const message = response.message ?? err.message;
        send('error', { message });
        await this.designer.recordFailure(user.tenantId, id, message, user.userId);
      } else {
        this.logger.error(
          `Refine failed for form ${id}: ${err instanceof Error ? err.stack : String(err)}`,
        );
        const message =
          'Refinement failed because of a problem on the server. Nothing was changed. ' +
          'Please try again, and report this if it keeps happening.';
        send('error', { message });
        await this.designer.recordFailure(user.tenantId, id, message, user.userId);
      }
    }

    res.end();
  }

  /**
   * The dictionary panel's write path: set/replace/clear the terminology
   * bindings of one field or one answer option. Validation is deliberate and
   * boring — this is clinical metadata written by a click.
   */
  @Patch(':id/coding')
  async updateCoding(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RawCodingWrite,
    @Ip() ip: string,
  ) {
    return this.designer.updateCoding(user.tenantId, id, parseCodingWrite(body, ''), ip, user.userId, user.role);
  }

  /**
   * Bulk form of PATCH :id/coding — the panel's "Approve all", "bind this
   * answer across the form" and accept-suggestion actions. All items land in
   * one version save and one audit row; one invalid item rejects the batch.
   */
  @Patch(':id/coding/batch')
  async updateCodingBatch(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { items?: RawCodingWrite[] },
    @Ip() ip: string,
  ) {
    if (!Array.isArray(body?.items) || body.items.length === 0) {
      throw new BadRequestException('items must be a non-empty array');
    }
    if (body.items.length > 500) throw new BadRequestException('at most 500 items per batch');
    const items = body.items.map((item, i) => parseCodingWrite(item, `items[${i}].`));
    return this.designer.updateCodingBatch(user.tenantId, id, items, ip, user.userId, user.role);
  }

  /**
   * Per-field / per-section history and unit (ADR-006). Exactly one target:
   * `{ scope }` for a Control, `{ pointer }` for a layout element such as a
   * Group (`/elements/0`). `history: null` / `unit: null` clear.
   */
  @Patch(':id/field-meta')
  async updateFieldMeta(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body()
    body: {
      target?: { scope?: string; pointer?: string };
      history?: { show?: string; count?: number; trend?: boolean } | null;
      unit?: string | null;
    },
    @Ip() ip: string,
  ) {
    const t = body?.target;
    const hasScope = typeof t?.scope === 'string' && t.scope.length > 0;
    const hasPointer = typeof t?.pointer === 'string';
    if (hasScope === hasPointer) {
      throw new BadRequestException('target must be exactly one of { scope } or { pointer }');
    }
    if (hasPointer && !/^(\/elements\/\d+)*$/.test(t!.pointer as string)) {
      throw new BadRequestException('pointer must be a path of /elements/N segments');
    }
    if (body.history === undefined && body.unit === undefined) {
      throw new BadRequestException('provide history and/or unit');
    }

    let history: { show: 'inline' | 'popover' | 'none'; count?: number; trend?: boolean } | null | undefined;
    if (body.history === null) history = null;
    else if (body.history !== undefined) {
      const h = body.history;
      if (h.show !== 'inline' && h.show !== 'popover' && h.show !== 'none') {
        throw new BadRequestException("history.show must be 'inline', 'popover' or 'none'");
      }
      if (h.count !== undefined && (!Number.isInteger(h.count) || h.count < 1 || h.count > 50)) {
        throw new BadRequestException('history.count must be an integer from 1 to 50');
      }
      if (h.trend !== undefined && typeof h.trend !== 'boolean') {
        throw new BadRequestException('history.trend must be a boolean');
      }
      history = {
        show: h.show,
        ...(h.count !== undefined ? { count: h.count } : {}),
        ...(h.trend !== undefined ? { trend: h.trend } : {}),
      };
    }

    let unit: string | null | undefined;
    if (body.unit === null) unit = null;
    else if (body.unit !== undefined) {
      if (typeof body.unit !== 'string' || body.unit.length > 50) {
        throw new BadRequestException('unit must be a string of at most 50 characters');
      }
      unit = body.unit.trim();
    }

    return this.designer.updateFieldMeta(
      user.tenantId,
      id,
      {
        target: hasScope ? { scope: t!.scope as string } : { pointer: t!.pointer as string },
        ...(history !== undefined ? { history } : {}),
        ...(unit !== undefined ? { unit } : {}),
      },
      ip,
      user.userId,
    );
  }

  /**
   * Generate the review translation (ADR-007): the form's display strings in
   * `targetLanguage` (default English) so a reviewer who cannot read the
   * source can check it. Only missing/stale strings unless `force`.
   */
  @Throttle(AI_THROTTLE)
  @Post(':id/translations/generate')
  async generateTranslation(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { targetLanguage?: string; force?: boolean; provider?: string },
    @Ip() ip: string,
  ) {
    const targetLanguage = this.parseLanguage(body?.targetLanguage);
    if (body?.force !== undefined && typeof body.force !== 'boolean') {
      throw new BadRequestException('force must be a boolean');
    }
    return this.designer.generateTranslation(
      user.tenantId,
      id,
      { targetLanguage, force: body?.force, providerName: body?.provider },
      ip,
      user.userId,
    );
  }

  /**
   * A reviewer's correction of one translated string. `text: null` clears it.
   */
  @Patch(':id/translations')
  async updateTranslation(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { key?: string; text?: string | null; targetLanguage?: string },
    @Ip() ip: string,
  ) {
    if (!body?.key || typeof body.key !== 'string' || body.key.length > 1000) {
      throw new BadRequestException('key is required');
    }
    if (body.text !== null && (typeof body.text !== 'string' || !body.text.trim())) {
      throw new BadRequestException('text must be a non-empty string, or null to clear');
    }
    if (typeof body.text === 'string' && body.text.length > 5000) {
      throw new BadRequestException('text is too long');
    }
    return this.designer.updateTranslation(
      user.tenantId,
      id,
      { key: body.key, text: body.text, targetLanguage: this.parseLanguage(body.targetLanguage) },
      ip,
      user.userId,
    );
  }

  private parseLanguage(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^[a-z]{2,3}$/.test(value)) {
      throw new BadRequestException('targetLanguage must be an ISO 639-1 code such as "en"');
    }
    return value;
  }

  /**
   * The refine conversation for a form — the chat panel's history. Read-only;
   * rows are written by the refine flow itself, so the transcript can only
   * ever say what actually happened.
   */
  @Get(':id/ai/messages')
  listMessages(@CurrentUser() user: RequestUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.designer.listMessages(user.tenantId, id);
  }
}

interface RawCodingWrite {
  scope?: string;
  optionCode?: string;
  coding?: Array<{
    system?: string;
    code?: string;
    display?: string;
    source?: string;
    confidence?: number;
    verified?: boolean;
  }>;
}

/**
 * The dictionary panel's write path: set/replace/clear the terminology
 * bindings of one field or one answer option. Validation is deliberate and
 * boring — this is clinical metadata written by a click.
 */
function parseCodingWrite(body: RawCodingWrite | undefined, at: string): CodingWrite {
  if (!body?.scope || typeof body.scope !== 'string') {
    throw new BadRequestException(`${at}scope is required`);
  }
  if (body.optionCode !== undefined && typeof body.optionCode !== 'string') {
    throw new BadRequestException(`${at}optionCode must be a string`);
  }
  if (!Array.isArray(body.coding)) {
    throw new BadRequestException(`${at}coding must be an array (empty clears the binding)`);
  }
  if (body.coding.length > 10) {
    throw new BadRequestException(`${at}a field carries at most 10 bindings`);
  }
  const coding = body.coding.map((c, i) => {
    if (!c?.system || typeof c.system !== 'string' || !c.code || typeof c.code !== 'string') {
      throw new BadRequestException(`${at}coding[${i}] needs a string system and code`);
    }
    if (c.system.length > 200 || c.code.length > 100 || (c.display ?? '').length > 500) {
      throw new BadRequestException(`${at}coding[${i}] has an over-long value`);
    }
    if (c.source !== 'ai' && c.source !== 'human') {
      throw new BadRequestException(`${at}coding[${i}].source must be 'ai' or 'human'`);
    }
    return {
      system: c.system,
      code: c.code,
      ...(c.display ? { display: c.display } : {}),
      source: c.source as 'ai' | 'human',
      ...(typeof c.confidence === 'number' ? { confidence: c.confidence } : {}),
      verified: c.verified === true,
    };
  });
  return { scope: body.scope, ...(body.optionCode !== undefined ? { optionCode: body.optionCode } : {}), coding };
}
