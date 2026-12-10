import { Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthUser } from '../auth/auth.service';
import { FlywheelService } from './flywheel.service';

@Controller('flywheel')
@UseGuards(JwtAuthGuard)
export class FlywheelController {
  constructor(private readonly flywheel: FlywheelService) {}

  /** 定稿并沉淀风格样本：自动计算 aiSnapshot 与人工终稿的 Edit Diff 并写入飞轮样本库 */
  @Post('decks/:deckId/finalize')
  finalize(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string) {
    return this.flywheel.finalizeDeck(deckId, user.id);
  }

  /** 查看已沉淀的风格样本列表，传 query 时返回按相关性排序的检索结果 */
  @Get('samples')
  list(
    @CurrentUser() user: AuthUser,
    @Query('query') query?: string,
    @Query('limit') limit?: string,
  ) {
    const topK = limit ? Math.max(1, Math.min(20, Number(limit) || 10)) : undefined;
    if (query?.trim()) {
      return this.flywheel.searchSamples(user.id, query.trim(), topK ?? 5);
    }
    return this.flywheel.listSamples(user.id, topK ?? 20);
  }

  @Delete('samples/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.flywheel.removeSample(id, user.id);
  }
}
