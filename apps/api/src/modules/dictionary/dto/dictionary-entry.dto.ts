import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const DICTIONARY_SYSTEMS = ['LOINC', 'SNOMED', 'ICD10', 'LOCAL'] as const;
export const DICTIONARY_SCOPES = ['all', 'global', 'tenant'] as const;
export const DICTIONARY_STATUSES = ['ACTIVE', 'RETIRED', 'all'] as const;

export class ListDictionaryQueryDto {
  @IsOptional()
  @IsIn(DICTIONARY_SYSTEMS)
  system?: (typeof DICTIONARY_SYSTEMS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(DICTIONARY_SCOPES)
  scope?: (typeof DICTIONARY_SCOPES)[number];

  @IsOptional()
  @IsIn(DICTIONARY_STATUSES)
  status?: (typeof DICTIONARY_STATUSES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class CreateDictionaryEntryDto {
  @IsIn(DICTIONARY_SYSTEMS)
  system!: (typeof DICTIONARY_SYSTEMS)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  code!: string;

  /** Optional for LOINC/ICD-10 when the code is in the reference table. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  display?: string;

  /** LOCAL only — the customer's code system URI. */
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true }, { message: 'systemUri must be an absolute URI' })
  @MaxLength(255)
  systemUri?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  synonyms?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  /** 'global' is SUPER_ADMIN-only; default 'tenant'. */
  @IsOptional()
  @IsIn(['global', 'tenant'])
  scope?: 'global' | 'tenant';
}

/** Identity (system, code, scope) is immutable — retire and re-add instead. */
export class UpdateDictionaryEntryDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  display?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  synonyms?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}
