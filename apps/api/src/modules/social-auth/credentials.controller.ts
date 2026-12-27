import { Controller, Get, Post, Delete, Body, Param } from '@nestjs/common';
import { CredentialsService, CredentialInput } from './credentials.service';
import { Platform } from '@prisma/client';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { ActiveWorkspace } from '../auth/decorators/auth-context.decorators';
import { RequireRole } from '../auth/decorators/require-role.decorator';

@ApiTags('Provider Credentials (API Keys)')
@Controller('credentials')
export class CredentialsController {
  constructor(private readonly credentialsService: CredentialsService) {}

  @Get()
  @ApiOperation({ summary: 'Lấy trạng thái credentials cho tất cả platforms' })
  @ApiResponse({ status: 200, description: 'Danh sách trạng thái credentials (masked)' })
  async listCredentials(@ActiveWorkspace() workspaceId: string) {
    return this.credentialsService.listCredentials(workspaceId);
  }

  @Post()
  @RequireRole('owner', 'editor')
  @ApiOperation({ summary: 'Lưu/cập nhật credentials cho platform' })
  @ApiResponse({ status: 201, description: 'Credentials đã được lưu (encrypted)' })
  async saveCredentials(
    @ActiveWorkspace() workspaceId: string,
    @Body() input: CredentialInput,
  ) {
    return this.credentialsService.saveCredentials(workspaceId, input);
  }

  @Delete(':platform')
  @RequireRole('owner', 'editor')
  @ApiOperation({ summary: 'Xóa credentials cho platform' })
  @ApiResponse({ status: 200, description: 'Đã xóa credentials' })
  async deleteCredentials(
    @Param('platform') platform: Platform,
    @ActiveWorkspace() workspaceId: string,
  ) {
    await this.credentialsService.deleteCredentials(workspaceId, platform);
    return { message: `Đã xóa credentials cho ${platform}` };
  }
}
