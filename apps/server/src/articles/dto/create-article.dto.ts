import { IsIn, IsNotEmpty, IsOptional, IsString, MinLength, ValidateIf } from 'class-validator';
import type { CodeLanguage, SourceKind } from '@rcs/shared';

export class CreateArticleDto {
  @IsString()
  @IsNotEmpty({ message: '正文不能为空' })
  @ValidateIf((dto: CreateArticleDto) => dto.sourceKind !== 'code')
  @MinLength(50, { message: '正文太短，看起来不是一篇长图文' })
  markdown: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsIn(['markdown', 'code'])
  sourceKind?: SourceKind;

  @IsOptional()
  @IsString()
  fileName?: string;

  @IsOptional()
  @IsIn(['java', 'typescript'])
  language?: CodeLanguage;

  @IsOptional()
  @IsString()
  instruction?: string;
}
