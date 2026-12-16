import { Module } from '@nestjs/common';
import { AiBuilderModule } from '../ai-builder/ai-builder.module';
import { DictionaryModule } from '../dictionary/dictionary.module';
import { TerminologyController } from './terminology.controller';
import { TerminologyService } from './terminology.service';
import { CodingSuggestService } from './coding-suggest.service';

@Module({
  imports: [AiBuilderModule, DictionaryModule],
  controllers: [TerminologyController],
  providers: [TerminologyService, CodingSuggestService],
  exports: [TerminologyService],
})
export class TerminologyModule {}
