import { Module } from '@nestjs/common';
import { LlmService } from './llm.service';
import { AgentService } from './agent.service';
import { CodeReviewService } from './code-review.service';
import { ExternalDraftService } from './external-draft.service';
import { AgentController } from './agent.controller';
import { ArticlesModule } from '../articles/articles.module';
import { DecksModule } from '../decks/decks.module';
import { FlywheelModule } from '../flywheel/flywheel.module';

@Module({
  imports: [ArticlesModule, DecksModule, FlywheelModule],
  providers: [LlmService, AgentService, CodeReviewService, ExternalDraftService],
  controllers: [AgentController],
  exports: [LlmService],
})
export class LlmModule {}
