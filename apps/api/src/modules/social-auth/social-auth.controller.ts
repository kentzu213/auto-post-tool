import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  Logger,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { SocialAuthService } from './social-auth.service';
import { Public } from '../auth/decorators/public.decorator';
import { ActiveWorkspace } from '../auth/decorators/auth-context.decorators';
import { RequireRole } from '../auth/decorators/require-role.decorator';
import { Platform } from '@prisma/client';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { Response } from 'express';
import { confirmPage, connectedPage, failedPage, PLATFORM_LABELS } from './connect-pages';

@ApiTags('Social Auth (OAuth 2.0)')
@Controller('social-auth')
export class SocialAuthController {
  private readonly logger = new Logger(SocialAuthController.name);

  constructor(private readonly socialAuthService: SocialAuthService) {}

  @Get('accounts')
  @ApiOperation({ summary: 'Lấy danh sách các tài khoản MXH đã liên kết' })
  @ApiResponse({ status: 200, description: 'Trả về danh sách tài khoản liên kết' })
  async getAccounts(@ActiveWorkspace() workspaceId: string) {
    return this.socialAuthService.getAccounts(workspaceId);
  }

  @Get('connect/:platform')
  @RequireRole('owner', 'editor')
  @ApiOperation({ summary: 'Lấy URL đăng nhập OAuth 2.0 để liên kết tài khoản' })
  @ApiResponse({ status: 200, description: 'Trả về URL chuyển hướng OAuth' })
  async getConnectUrl(
    @Param('platform') platform: Platform,
    @ActiveWorkspace() workspaceId: string,
  ) {
    const redirectUrl = await this.socialAuthService.getAuthRedirectUrl(platform, workspaceId);
    return { redirectUrl };
  }

  /**
   * DIRECT CONNECT — Kết nối bằng Token trực tiếp (không cần OAuth redirect)
   * User nhập App ID + Page Access Token → hệ thống validate → lưu → sẵn sàng đăng bài
   */
  @Post('direct-connect')
  @RequireRole('owner', 'editor')
  @ApiOperation({ summary: 'Kết nối trực tiếp bằng App ID + Page Access Token' })
  @ApiResponse({ status: 201, description: 'Tài khoản đã được liên kết thành công' })
  async directConnect(
    @ActiveWorkspace() workspaceId: string,
    @Body() body: {
      platform: Platform;
      appId: string;
      accessToken: string;
    },
  ) {
    return this.socialAuthService.directConnect(
      body.platform,
      body.appId,
      body.accessToken,
      workspaceId,
    );
  }

  @Post('disconnect')
  @RequireRole('owner', 'editor')
  @ApiOperation({ summary: 'Hủy kết nối một hoặc nhiều tài khoản MXH' })
  @ApiResponse({ status: 200, description: 'Hủy kết nối thành công' })
  async disconnectAccounts(
    @ActiveWorkspace() workspaceId: string,
    @Body() body: { ids: string[] },
  ) {
    return this.socialAuthService.disconnectAccounts(workspaceId, body.ids);
  }

  /**
   * Provider đưa người dùng về đây trong trình duyệt của họ. Bước này chỉ hỏi xác nhận: một liên kết
   * do người khác gửi không được tự nối trang của bạn vào tài khoản Izzi của họ.
   */
  @Get('callback/:platform')
  @Public()
  @ApiOperation({ summary: 'Trang xác nhận kết nối sau khi đăng nhập ở nền tảng' })
  @ApiQuery({ name: 'code', required: false, description: 'Authorization Code từ MXH' })
  @ApiQuery({ name: 'state', required: true, description: 'Signed state phát hành lúc bấm kết nối' })
  async handleCallback(
    @Param('platform') platform: string,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Res() res: Response,
  ) {
    return this.renderPage(platform, res, async () => {
      if (typeof code !== 'string' || !code || typeof state !== 'string') {
        throw new BadRequestException('Bạn đã huỷ hoặc nền tảng không cấp quyền.');
      }
      const account = await this.socialAuthService.describeConnection(platform, state);
      return confirmPage({ platform, account, code, state });
    });
  }

  @Post('callback/:platform/confirm')
  @Public()
  @ApiOperation({ summary: 'Hoàn tất kết nối sau khi người dùng xác nhận' })
  async confirmCallback(
    @Param('platform') platform: string,
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ) {
    return this.renderPage(platform, res, async () => {
      if (typeof body?.code !== 'string' || !body.code || typeof body.state !== 'string') {
        throw new BadRequestException('Thiếu thông tin kết nối.');
      }
      const accounts = await this.socialAuthService.handleOAuthCallback(
        platform as Platform,
        body.code,
        body.state,
      );
      return connectedPage(platform, accounts.map((account) => account.displayName));
    });
  }

  /** Người dùng đang ở ngoài app nên mọi kết quả, kể cả lỗi, đều là một trang đọc được. */
  private async renderPage(platform: string, res: Response, build: () => Promise<string>) {
    res.setHeader('Cache-Control', 'no-store');
    res.type('html');
    if (!Object.prototype.hasOwnProperty.call(PLATFORM_LABELS, platform)) {
      return res.status(404).send(failedPage('Nền tảng này không được hỗ trợ.'));
    }
    try {
      return res.status(200).send(await build());
    } catch (err: any) {
      if (err instanceof HttpException) {
        return res.status(err.getStatus()).send(failedPage(err.message));
      }
      this.logger.error(`Kết nối ${platform} thất bại: ${err?.message}`);
      return res.status(502).send(failedPage('Nền tảng không trả lời như mong đợi.'));
    }
  }
}
