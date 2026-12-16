import { Module } from '@nestjs/common';
import { AiBuilderController } from './ai-builder.controller';
import { AiUsageService } from './ai-usage.service';
import { ProviderRegistry } from './providers/provider-registry';
import { ReviewTranslationService } from './review-translation.service';
import { SettingsModule } from '../settings/settings.module';

/**
 * Multi-provider LLM plumbing shared by every AI feature: provider resolution
 * (tenant → global → env), token-usage accounting, and the review translation
 * of a form's display text (ADR-007).
 *
 * The Form.io schema generator that used to live here was removed with the
 * engine; the JSON Forms generation prompts live in `prompts/` and are consumed
 * by the form-conversion and designer modules.
 */
@Module({
  imports: [SettingsModule],
  controllers: [AiBuilderController],
  providers: [AiUsageService, ProviderRegistry, ReviewTranslationService],
  exports: [AiUsageService, ProviderRegistry, ReviewTranslationService],
})
export class AiBuilderModule {}
