import { Body, Controller, Get, InternalServerErrorException, Optional, Param, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { Allow, IsArray, IsBoolean, IsIn, IsInt, Matches, Min, IsObject, IsOptional, IsString, ValidateIf, ValidateNested } from 'class-validator';
import type { AgentMessage, AgentMode, AgentStepPhase, BlockPatch, CardBlock, CoverSpec, SourceToolName } from '@rcs/shared';
import { AgentService } from './agent.service';
import { CodeReviewService } from './code-review.service';
import { ExternalDraftService } from './external-draft.service';
import type { RawBlock } from './draft-blocks';
import type { RawDraft } from './draft-spec';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthUser } from '../auth/auth.service';

class DraftDto {
  @IsOptional()
  @IsString()
  model?: string;
}

export class StepDto {
  @IsArray()
  messages: AgentMessage[];

  @IsOptional()
  @IsString()
  model?: string;

  @IsOptional()
  @IsIn(['legacy', 'explore'])
  mode?: AgentMode;

  @ValidateIf((_dto, phase) => phase !== undefined)
  @IsIn(['work', 'commit_only'])
  stepPhase?: AgentStepPhase;

  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  enablePreviewVariants?: boolean;

  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  enableDelegateReview?: boolean;

  /** 修版 Skill 标识（非文件路径），由服务端内置注册表解析；缺省使用产品默认 baseline。 */
  @ValidateIf((_dto, value) => value !== undefined)
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9_-]{0,63}$/)
  revisionSkillId?: string;
}

export class ReviewDto {
  @IsOptional()
  @IsObject()
  cover?: CoverSpec;

  @IsArray()
  blocks!: CardBlock[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  disabledBlockIds?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  canvasVersion?: number;

  @IsOptional()
  @IsString()
  model?: string;

  @IsOptional()
  @IsString()
  focus?: string;
}

class ObserveDto {
  @IsIn(['outline_source', 'read_source'])
  name: SourceToolName;

  // 模型参数由具体工具校验，失败时作为工具结果回传给模型。
  @Allow()
  args: unknown;
}

class VersionedWriteDto {
  @IsInt()
  @Min(1)
  expectedVersion!: number;
}

class ImportDraftDto extends VersionedWriteDto {
  @IsObject()
  draft: RawDraft;
}

class SupplementDto extends VersionedWriteDto {
  @IsArray()
  blocks: RawBlock[];
}

class ReviseDto extends VersionedWriteDto {
  @IsArray()
  patches: BlockPatch[];
}

class RewritePageDto {
  @IsInt()
  index!: number;

  @IsBoolean()
  isCover!: boolean;

  @IsArray()
  @IsString({ each: true })
  blockIds!: string[];
}

class RewritePagesDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RewritePageDto)
  pages!: RewritePageDto[];

  @IsOptional()
  @IsString()
  model?: string;
}

class RewriteBlockDto {
  @IsString()
  blockId!: string;

  @IsOptional()
  @IsString()
  model?: string;
}

@Controller('agent')
@UseGuards(JwtAuthGuard)
export class AgentController {
  constructor(
    private readonly agent: AgentService,
    private readonly external: ExternalDraftService,
    @Optional() private readonly codeReview?: CodeReviewService,
  ) {}

  @Post('decks/:deckId/draft')
  draft(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: DraftDto) {
    return this.agent.draft(deckId, user.id, dto.model);
  }

  @Post('decks/:deckId/step')
  step(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: StepDto) {
    return this.agent.step(
      deckId,
      user.id,
      dto.messages,
      dto.model,
      dto.mode,
      dto.stepPhase,
      dto.enablePreviewVariants,
      dto.enableDelegateReview,
      dto.revisionSkillId,
    );
  }

  @Post('decks/:deckId/review')
  review(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: ReviewDto) {
    if (!this.codeReview) throw new InternalServerErrorException('独立审查服务未配置');
    return this.codeReview.review(deckId, user.id, {
      cover: dto.cover,
      blocks: dto.blocks,
      disabledBlockIds: dto.disabledBlockIds,
      canvasVersion: dto.canvasVersion,
      model: dto.model,
      focus: dto.focus,
    });
  }

  @Post('decks/:deckId/observe')
  observe(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: ObserveDto) {
    return this.agent.observe(deckId, user.id, dto.name, dto.args);
  }

  @Get('decks/:deckId/brief')
  brief(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string) {
    return this.external.brief(deckId, user.id);
  }

  @Post('decks/:deckId/import')
  importDraft(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: ImportDraftDto) {
    return this.external.importDraft(deckId, user.id, dto.draft, dto.expectedVersion);
  }

  @Post('decks/:deckId/supplement')
  supplement(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: SupplementDto) {
    return this.external.supplement(deckId, user.id, dto.blocks, dto.expectedVersion);
  }

  @Get('decks/:deckId/layout')
  layout(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string) {
    return this.external.layout(deckId, user.id);
  }

  @Post('decks/:deckId/revise')
  revise(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: ReviseDto) {
    return this.external.revise(deckId, user.id, dto.patches, dto.expectedVersion);
  }

  @Post('decks/:deckId/rewrite-pages')
  rewritePages(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: RewritePagesDto) {
    return this.agent.rewritePages(deckId, user.id, dto.pages, dto.model);
  }

  @Post('decks/:deckId/rewrite-block')
  rewriteBlock(@CurrentUser() user: AuthUser, @Param('deckId') deckId: string, @Body() dto: RewriteBlockDto) {
    return this.agent.rewriteBlock(deckId, user.id, dto.blockId, dto.model);
  }
}
