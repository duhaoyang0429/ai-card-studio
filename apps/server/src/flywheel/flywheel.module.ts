import { Module } from '@nestjs/common';
import { ArticlesModule } from '../articles/articles.module';
import { DecksModule } from '../decks/decks.module';
import { EmbeddingService } from './embedding.service';
import { FlywheelController } from './flywheel.controller';
import { FlywheelService } from './flywheel.service';

@Module({
  imports: [ArticlesModule, DecksModule],
  providers: [EmbeddingService, FlywheelService],
  controllers: [FlywheelController],
  exports: [FlywheelService],
})
export class FlywheelModule {}
