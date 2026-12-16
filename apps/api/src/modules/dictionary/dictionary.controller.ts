import {
  Body,
  Controller,
  Get,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/jwt-payload.interface';
import { DictionaryService, TENANT_DICTIONARY_EDITORS } from './dictionary.service';
import {
  CreateDictionaryEntryDto,
  DICTIONARY_SYSTEMS,
  ListDictionaryQueryDto,
  UpdateDictionaryEntryDto,
} from './dto/dictionary-entry.dto';

/**
 * The standard data dictionary (ADR-008). Every authenticated role may read
 * (global + own tenant); tenant admins and form designers manage their
 * tenant's entries; the global set is SUPER_ADMIN-only — enforced in the
 * service, per row, since the same endpoints serve both scopes.
 */
@Controller('dictionary')
export class DictionaryController {
  constructor(private readonly dictionary: DictionaryService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Query() query: ListDictionaryQueryDto) {
    return this.dictionary.list(user, query);
  }

  @Get('summary')
  summary(@CurrentUser() user: RequestUser) {
    return this.dictionary.summary(user.tenantId);
  }

  @Get('categories')
  categories(@CurrentUser() user: RequestUser, @Query('system') system?: string) {
    const valid = DICTIONARY_SYSTEMS.includes(system as never)
      ? (system as (typeof DICTIONARY_SYSTEMS)[number])
      : undefined;
    return this.dictionary.categories(user.tenantId, valid);
  }

  @Get(':id')
  get(@CurrentUser() user: RequestUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.dictionary.get(user, id);
  }

  @Roles(...TENANT_DICTIONARY_EDITORS)
  @Post()
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateDictionaryEntryDto,
    @Ip() ip: string,
  ) {
    return this.dictionary.create(user, dto, ip);
  }

  @Roles(...TENANT_DICTIONARY_EDITORS)
  @Patch(':id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDictionaryEntryDto,
    @Ip() ip: string,
  ) {
    return this.dictionary.update(user, id, dto, ip);
  }

  @Roles(...TENANT_DICTIONARY_EDITORS)
  @Post(':id/retire')
  retire(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    return this.dictionary.setStatus(user, id, 'RETIRED', ip);
  }

  @Roles(...TENANT_DICTIONARY_EDITORS)
  @Post(':id/restore')
  restore(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    return this.dictionary.setStatus(user, id, 'ACTIVE', ip);
  }
}
