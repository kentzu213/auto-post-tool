import { IsString, IsOptional, IsArray, IsEnum, IsDateString, IsNotEmpty, IsUrl, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ContentType } from '@prisma/client';
export { ContentType };

export class CreatePostDto {
  @ApiProperty({ description: 'ID Workspace', example: 'workspace_abc123' })
  @IsString()
  @IsNotEmpty()
  workspaceId: string;

  @ApiPropertyOptional({ description: 'Tiêu đề bài viết (cho YouTube/TikTok)', example: 'Review iPhone 18 Pro Max' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  title?: string;

  @ApiProperty({ description: 'Nội dung caption', example: '🔥 Siêu phẩm mới ra mắt! Đánh giá chi tiết...' })
  @IsString()
  @IsNotEmpty()
  content: string;

  @ApiPropertyOptional({ description: 'ID Campaign liên kết', example: 'campaign_xyz' })
  @IsOptional()
  @IsString()
  campaignId?: string;

  @ApiPropertyOptional({
    description: 'Link công khai (https) tới ảnh. Nền tảng tự tải; máy chủ này không tải link của người dùng',
    example: ['https://cdn.example.com/photo.jpg'],
  })
  @IsOptional()
  @IsArray()
  @IsUrl({ protocols: ['https'], require_protocol: true }, { each: true })
  mediaUrls?: string[];

  @ApiPropertyOptional({
    description: 'Mã tệp trả về từ POST /media/upload',
    example: ['workspace_abc123/9b1c-video.mp4'],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mediaKeys?: string[];

  @ApiPropertyOptional({
    description: 'Danh sách Social Account IDs muốn đăng bài',
    example: ['social_fb_01', 'social_yt_02'],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  socialAccountIds?: string[];

  @ApiPropertyOptional({
    description: 'Thời gian hẹn giờ đăng bài (ISO 8601). Để trống = đăng ngay',
    example: '2026-06-01T09:00:00.000Z',
  })
  @IsOptional()
  @IsDateString()
  scheduledAt?: string;

  @ApiPropertyOptional({
    description: 'Loại nội dung: feed, reels, story, shorts',
    enum: ContentType,
    default: 'feed',
  })
  @IsOptional()
  @IsEnum(ContentType)
  contentType?: ContentType;
}
