import { Injectable, Logger, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CryptoService } from '../../common/services/crypto.service';
import { Platform, AccountStatus } from '@prisma/client';
import { ProviderManager } from './providers/provider-manager';
import { AuthResult } from './providers/social-provider.interface';
import { TikTokProvider } from './providers/tiktok.provider';
import { CredentialsService } from './credentials.service';
import { TenantScopeService } from '../auth/authorization/tenant-scope.service';
import { OAUTH_STATE_TTL_MS, signOAuthState, verifyOAuthState } from './oauth-state';

const INVALID_STATE_MESSAGE =
  'Liên kết kết nối không hợp lệ, đã hết hạn hoặc đã được sử dụng. Vui lòng thử kết nối lại.';

@Injectable()
export class SocialAuthService {
  private readonly logger = new Logger(SocialAuthService.name);

  /**
   * In-memory storage cho PKCE code_verifier.
   * Key = signed OAuth `state` (ổn định giữa redirect/callback), Value = { codeVerifier, createdAt }
   * Entries tự động cleanup sau 10 phút.
   */
  private readonly pkceStore = new Map<string, { codeVerifier: string; createdAt: number }>();
  private readonly PKCE_TTL_MS = 10 * 60 * 1000; // 10 minutes

  /** Nonce của các liên kết kết nối đã dùng → thời điểm có thể quên. Mỗi liên kết chỉ dùng một lần. */
  private readonly usedStates = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly providerManager: ProviderManager,
    private readonly credentialsService: CredentialsService,
    private readonly tenantScope: TenantScopeService,
  ) {}

  /**
   * Lấy danh sách các tài khoản MXH đã liên kết
   */
  async getAccounts(workspaceId: string): Promise<any[]> {
    return this.prisma.socialAccount.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        platform: true,
        displayName: true,
        username: true,
        avatarUrl: true,
        status: true,
        createdAt: true,
      },
    });
  }

  /**
   * Tạo URL chuyển hướng OAuth — sử dụng Provider thật hoặc Mock
   */
  async getAuthRedirectUrl(platform: Platform, workspaceId: string): Promise<string> {
    // Cleanup expired PKCE entries
    this.cleanupExpiredPKCE();

    // Build a SIGNED OAuth `state` encoding the active workspace (Req 8.2).
    // The callback verifies this signature instead of trusting a raw value,
    // so a caller cannot forge the workspace association.
    const state = signOAuthState(workspaceId, platform);

    // Try to get real credentials
    const credentials = await this.credentialsService.getCredentials(workspaceId, platform);

    // CHỈ áp dụng kiểm tra nghiêm ngặt cho YouTube
    if (platform === Platform.youtube) {
      if (!credentials) {
        throw new BadRequestException(
          `Bạn chưa cấu hình Google API Credentials cho YouTube trong Cài đặt. ` +
          `Vui lòng vào menu 'Cấu hình API Providers' trong phần Cài đặt (Settings), ` +
          `điền đầy đủ Google Client ID và Google Client Secret thật của bạn trước khi kết nối OAuth!`
        );
      }

      if (credentials.clientSecret === 'direct_token_mode') {
        throw new BadRequestException(
          `Bạn chưa cấu hình Google Client Secret thật cho YouTube trong Cài đặt. ` +
          `Vui lòng vào mục "Cấu hình API Providers" ở menu Cài đặt (Settings), ` +
          `điền Google Client ID & Google Client Secret thật rồi bấm Lưu để có thể kết nối OAuth kênh thật!`
        );
      }
    }

    if (credentials) {
      // ✅ REAL OAUTH — redirect tới platform thật
      const provider = this.providerManager.getProvider(platform);

      // TikTok cần PKCE — tạo code_verifier và lưu vào memory
      if (platform === Platform.tiktok && provider instanceof TikTokProvider) {
        const { url, codeVerifier } = provider.generateAuthUrlWithPKCE(credentials, state);

        // Lưu code_verifier theo signed state để dùng khi callback
        this.pkceStore.set(state, { codeVerifier, createdAt: Date.now() });
        this.logger.log(`🔗 [TikTok] Auth URL generated with PKCE. code_verifier stored for signed state`);

        return url;
      }

      // Các platform khác (Facebook, YouTube) — không cần PKCE
      const url = provider.generateAuthUrl(credentials, state);
      this.logger.log(`🔗 [${platform}] Real OAuth URL generated → redirect tới ${platform}.com`);
      return url;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new BadRequestException(`Nền tảng ${platform} chưa được cấu hình để kết nối.`);
    }

    // ⚠️ MOCK FALLBACK cho các nền tảng khác nếu chưa cấu hình
    this.logger.warn(`⚠️ [${platform}] Chưa cấu hình API credentials. Sử dụng Mock OAuth.`);
    return `http://localhost:3005/auth/mock-oauth?platform=${platform}&state=${encodeURIComponent(state)}`;
  }

  /**
   * Tên tài khoản Izzi sẽ nhận kết nối, để người dùng kiểm tra trước khi xác nhận.
   */
  async describeConnection(platform: string, state: string): Promise<string> {
    const verified = this.requireState(platform, state);
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: verified.workspaceId },
      select: { owner: { select: { name: true } } },
    });
    if (!workspace) throw new BadRequestException(INVALID_STATE_MESSAGE);
    return workspace.owner.name;
  }

  private requireState(platform: string, state: string): { workspaceId: string; nonce: string } {
    const verified = verifyOAuthState(state);
    if (!verified || verified.platform !== platform || this.usedStates.has(verified.nonce)) {
      this.logger.error(`❌ OAuth callback bị từ chối: signed state không hợp lệ, hết hạn hoặc đã dùng.`);
      throw new BadRequestException(INVALID_STATE_MESSAGE);
    }
    return verified;
  }

  private markStateUsed(nonce: string): void {
    const now = Date.now();
    for (const [used, forgetAt] of this.usedStates) {
      if (forgetAt < now) this.usedStates.delete(used);
    }
    this.usedStates.set(nonce, now + OAUTH_STATE_TTL_MS);
  }

  /**
   * Bỏ các tài khoản MXH đang thuộc workspace khác: kết nối không được lặng lẽ
   * chuyển trang của khách này sang khách khác.
   */
  private async withoutAccountsOfOthers<T>(
    platform: Platform,
    items: T[],
    idOf: (item: T) => string,
    workspaceId: string,
  ): Promise<T[]> {
    const taken = await this.prisma.socialAccount.findMany({
      where: {
        platform,
        platformAccountId: { in: items.map(idOf) },
        workspaceId: { not: workspaceId },
      },
      select: { platformAccountId: true },
    });
    const takenIds = new Set(taken.map((account) => account.platformAccountId));
    const free = items.filter((item) => !takenIds.has(idOf(item)));
    if (items.length > 0 && free.length === 0) {
      throw new ConflictException(
        'Trang hoặc kênh này đang kết nối với một tài khoản Izzi khác. Hãy ngắt kết nối ở đó trước.',
      );
    }
    return free;
  }

  /**
   * Xử lý OAuth callback — sử dụng Provider thật hoặc Mock
   *
   * Workspace KHÔNG còn được tin tưởng từ một giá trị thô. Nó được suy ra bằng cách
   * VERIFY chữ ký của signed `state` đã phát hành lúc connect (Req 8.2). Nếu state
   * thiếu/sai chữ ký/giả mạo → callback thất bại, không tạo tài khoản nào.
   */
  async handleOAuthCallback(platform: Platform, code: string, state: string): Promise<any[]> {
    // Verify signed state → derive the trusted workspace (Req 8.2).
    const { workspaceId, nonce } = this.requireState(platform, state);
    this.markStateUsed(nonce);

    this.logger.log(`🔗 OAuth callback: platform=${platform}, workspace=${workspaceId}`);

    // MOCK FLOW
    if (code.startsWith('mock_code_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new BadRequestException('Mã kết nối không hợp lệ.');
      }
      return this.handleMockCallback(platform, workspaceId);
    }

    // REAL OAUTH FLOW — sử dụng Provider
    const credentials = await this.credentialsService.getCredentials(workspaceId, platform);
    if (!credentials) {
      throw new Error(`Không tìm thấy API credentials cho ${platform}. Vui lòng cấu hình trong Settings.`);
    }

    const provider = this.providerManager.getProvider(platform);

    // TikTok: Retrieve stored PKCE code_verifier (keyed by the signed state)
    let result: AuthResult;
    if (platform === Platform.tiktok && provider instanceof TikTokProvider) {
      const pkceEntry = this.pkceStore.get(state);
      if (!pkceEntry) {
        this.logger.error(`❌ [TikTok] Không tìm thấy PKCE code_verifier cho state đã ký. Có thể đã hết hạn.`);
        throw new Error('Phiên xác thực TikTok đã hết hạn (PKCE). Vui lòng thử kết nối lại.');
      }

      this.logger.log(`[TikTok] Retrieved PKCE code_verifier for signed state`);

      // Exchange code với code_verifier
      result = await provider.authenticate(code, credentials, pkceEntry.codeVerifier);

      // Xóa code_verifier sau khi dùng (one-time use)
      this.pkceStore.delete(state);
    } else {
      // Facebook, YouTube — không cần PKCE
      result = await provider.authenticate(code, credentials);
    }

    this.logger.log(`✅ [${platform}] OAuth thành công. ${result.accounts.length} tài khoản được liên kết.`);

    // Save all accounts to DB
    const savedAccounts = [];
    const accounts = await this.withoutAccountsOfOthers(
      platform,
      result.accounts,
      (account) => account.platformAccountId,
      workspaceId,
    );
    for (const account of accounts) {
      const encryptedAccessToken = this.crypto.encrypt(account.accessToken);
      const encryptedRefreshToken = account.refreshToken
        ? this.crypto.encrypt(account.refreshToken)
        : undefined;

      const socialAccount = await this.prisma.socialAccount.upsert({
        where: {
          platform_platformAccountId: {
            platform,
            platformAccountId: account.platformAccountId,
          },
        },
        update: {
          displayName: account.displayName,
          username: account.username,
          avatarUrl: account.avatarUrl,
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          tokenExpiresAt: account.tokenExpiresAt,
          status: AccountStatus.active,
          workspaceId,
        },
        create: {
          workspaceId,
          platform,
          platformAccountId: account.platformAccountId,
          displayName: account.displayName,
          username: account.username,
          avatarUrl: account.avatarUrl,
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          tokenExpiresAt: account.tokenExpiresAt,
          status: AccountStatus.active,
        },
      });

      savedAccounts.push(socialAccount);
    }

    return savedAccounts;
  }

  /**
   * Refresh token cho một tài khoản — sử dụng Provider
   */
  async refreshAccountToken(socialAccountId: string): Promise<string> {
    const acc = await this.prisma.socialAccount.findUnique({
      where: { id: socialAccountId },
    });
    if (!acc) throw new Error(`Social account not found: ${socialAccountId}`);
    if (!acc.refreshToken) return this.crypto.decrypt(acc.accessToken);

    const decryptedRefreshToken = this.crypto.decrypt(acc.refreshToken);

    // Skip refresh for mock tokens
    if (decryptedRefreshToken.startsWith('mock_')) {
      return this.crypto.decrypt(acc.accessToken);
    }

    // Get credentials for this platform
    const credentials = await this.credentialsService.getCredentials(acc.workspaceId, acc.platform);
    if (!credentials) {
      this.logger.warn(`[refreshToken] No credentials for ${acc.platform}. Returning existing token.`);
      return this.crypto.decrypt(acc.accessToken);
    }

    try {
      const provider = this.providerManager.getProvider(acc.platform);
      const result = await provider.refreshToken(decryptedRefreshToken, credentials);

      const encryptedAccessToken = this.crypto.encrypt(result.accessToken);
      const tokenExpiresAt = new Date(Date.now() + result.expiresIn * 1000);

      const updateData: any = {
        accessToken: encryptedAccessToken,
        tokenExpiresAt,
        status: AccountStatus.active,
      };

      if (result.refreshToken) {
        updateData.refreshToken = this.crypto.encrypt(result.refreshToken);
      }

      await this.prisma.socialAccount.update({
        where: { id: socialAccountId },
        data: updateData,
      });

      this.logger.log(`✅ Token refreshed for ${acc.displayName} (${acc.platform})`);
      return result.accessToken;
    } catch (err: any) {
      this.logger.error(`❌ Token refresh failed for ${acc.displayName}: ${err.message}`);
      throw err;
    }
  }

  /**
   * Cron: Quét và refresh token sắp hết hạn trong 24h tới
   */
  async refreshExpiringTokens(): Promise<number> {
    const twentyFourHours = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const expiringAccounts = await this.prisma.socialAccount.findMany({
      where: {
        tokenExpiresAt: { lte: twentyFourHours },
        refreshToken: { not: null },
      },
    });

    this.logger.log(`⏳ [Cron] ${expiringAccounts.length} tài khoản sắp hết hạn token.`);

    let successCount = 0;
    for (const acc of expiringAccounts) {
      try {
        await this.refreshAccountToken(acc.id);
        successCount++;
      } catch {
        this.logger.error(`[Cron] Lỗi refresh token: ${acc.displayName} (${acc.id})`);
      }
    }

    return successCount;
  }

  /**
   * Hủy kết nối một hoặc nhiều tài khoản MXH
   *
   * IDOR fix (Req 8.5, 8.7): trước khi xóa, xác minh MỌI id được tham chiếu đều
   * thuộc về workspace đang hoạt động. Nếu bất kỳ id nào thuộc workspace khác
   * (hoặc không tồn tại), không xóa gì cả và trả về 404 — giống hệt not-found.
   */
  async disconnectAccounts(
    workspaceId: string,
    ids: string[],
  ): Promise<{ success: boolean; count: number }> {
    if (!ids || ids.length === 0) {
      return { success: true, count: 0 };
    }

    // All-or-nothing ownership check BEFORE any delete (Req 8.5, 8.7).
    await this.tenantScope.requireAllOwned(ids, {
      countScoped: (scopedIds) =>
        this.prisma.socialAccount.count({
          where: { id: { in: scopedIds }, workspaceId },
        }),
      workspaceId,
      resourceType: 'SocialAccount',
    });

    this.logger.log(`🔌 [Disconnect Accounts] Đang xóa ${ids.length} tài khoản MXH: [${ids.join(', ')}]`);

    const result = await this.prisma.socialAccount.deleteMany({
      where: {
        id: { in: ids },
        workspaceId,
      },
    });

    this.logger.log(`✅ [Disconnect Accounts] Đã xóa thành công ${result.count} tài khoản.`);
    return {
      success: true,
      count: result.count,
    };
  }

  /**
   * DIRECT CONNECT — Kết nối bằng App ID + Page Access Token trực tiếp
   * 
   * Flow đơn giản nhất cho ứng dụng Windows desktop:
   * 1. User dán App ID + Page Access Token
   * 2. Hệ thống gọi Graph API validate token → lấy thông tin Page
   * 3. Lưu token (encrypted) → sẵn sàng đăng bài tự động
   */
  async directConnect(
    platform: Platform,
    appId: string,
    accessToken: string,
    workspaceId: string,
  ): Promise<any> {
    this.logger.log(`🔗 [Direct Connect] Platform=${platform}, AppID=${appId.slice(0, 6)}...`);

    if (platform === 'facebook') {
      return this.directConnectFacebook(appId, accessToken, workspaceId);
    }
    if (platform === 'youtube') {
      return this.directConnectGeneric(platform, appId, accessToken, workspaceId, 'YouTube Channel');
    }
    if (platform === 'tiktok') {
      return this.directConnectGeneric(platform, appId, accessToken, workspaceId, 'TikTok Account');
    }

    throw new Error(`Platform không hỗ trợ: ${platform}`);
  }

  /**
   * Facebook Direct Connect — validate token bằng Graph API thật
   */
  private async directConnectFacebook(appId: string, accessToken: string, workspaceId: string) {
    const axios = (await import('axios')).default;

    // Step 1: Validate token — lấy thông tin Pages mà token có quyền truy cập
    let pages: any[] = [];
    let userInfo: any = null;

    try {
      // Thử lấy Pages (nếu là Page Access Token)
      const pagesResponse = await axios.get('https://graph.facebook.com/v22.0/me/accounts', {
        params: { access_token: accessToken, fields: 'id,name,access_token,picture{url}' },
      });
      pages = pagesResponse.data.data || [];
    } catch {
      // Nếu không lấy được pages, thử lấy info của chính token (có thể là Page Token trực tiếp)
    }

    // Lấy info của token holder
    try {
      const meResponse = await axios.get('https://graph.facebook.com/v22.0/me', {
        params: { access_token: accessToken, fields: 'id,name,picture{url}' },
      });
      userInfo = meResponse.data;
    } catch (err: any) {
      const msg = err.response?.data?.error?.message || err.message;
      throw new Error(`Token không hợp lệ! Facebook trả lỗi: ${msg}`);
    }

    this.logger.log(`✅ [Facebook] Token hợp lệ. User/Page: "${userInfo.name}" (ID: ${userInfo.id}). Pages found: ${pages.length}`);

    // Nếu có Pages → lưu từng Page; nếu không → lưu token gốc (có thể là Page Token trực tiếp)
    const savedAccounts = [];

    if (pages.length > 0) {
      const freePages = await this.withoutAccountsOfOthers('facebook', pages, (page) => page.id, workspaceId);
      for (const page of freePages) {
        const account = await this.prisma.socialAccount.upsert({
          where: { platform_platformAccountId: { platform: 'facebook', platformAccountId: page.id } },
          update: {
            displayName: page.name,
            username: `@fbpage_${page.id}`,
            avatarUrl: page.picture?.data?.url || `https://graph.facebook.com/${page.id}/picture?type=normal`,
            accessToken: this.crypto.encrypt(page.access_token),
            status: 'active',
            workspaceId,
          },
          create: {
            workspaceId,
            platform: 'facebook',
            platformAccountId: page.id,
            displayName: page.name,
            username: `@fbpage_${page.id}`,
            avatarUrl: page.picture?.data?.url || `https://graph.facebook.com/${page.id}/picture?type=normal`,
            accessToken: this.crypto.encrypt(page.access_token),
            status: 'active',
          },
        });
        savedAccounts.push(account);
      }
    } else {
      // Lưu chính token đã nhập (có thể là Page Access Token trực tiếp)
      await this.withoutAccountsOfOthers('facebook', [userInfo], (info) => info.id, workspaceId);
      const account = await this.prisma.socialAccount.upsert({
        where: { platform_platformAccountId: { platform: 'facebook', platformAccountId: userInfo.id } },
        update: {
          displayName: userInfo.name,
          username: `@fb_${userInfo.id}`,
          avatarUrl: userInfo.picture?.data?.url || `https://graph.facebook.com/${userInfo.id}/picture?type=normal`,
          accessToken: this.crypto.encrypt(accessToken),
          status: 'active',
          workspaceId,
        },
        create: {
          workspaceId,
          platform: 'facebook',
          platformAccountId: userInfo.id,
          displayName: userInfo.name,
          username: `@fb_${userInfo.id}`,
          avatarUrl: userInfo.picture?.data?.url || `https://graph.facebook.com/${userInfo.id}/picture?type=normal`,
          accessToken: this.crypto.encrypt(accessToken),
          status: 'active',
        },
      });
      savedAccounts.push(account);
    }

    // Lưu App ID vào credentials cho reference
    await this.credentialsService.saveCredentials(workspaceId, {
      platform: 'facebook',
      clientId: appId,
      clientSecret: 'direct_token_mode',
    });

    this.logger.log(`✅ [Facebook Direct Connect] Đã lưu ${savedAccounts.length} tài khoản. Sẵn sàng đăng bài!`);

    return {
      success: true,
      message: `Kết nối thành công! ${savedAccounts.length} Facebook Page đã được liên kết.`,
      accounts: savedAccounts.map(a => ({
        id: a.id,
        displayName: a.displayName,
        username: a.username,
        avatarUrl: a.avatarUrl,
        platform: a.platform,
        status: a.status,
      })),
    };
  }

  /**
   * Generic Direct Connect for YouTube/TikTok
   */
  private async directConnectGeneric(
    platform: Platform, appId: string, accessToken: string,
    workspaceId: string, displayLabel: string,
  ) {
    const axios = (await import('axios')).default;
    let platformAccountId = `direct_${platform}_${Date.now()}`;
    let displayName = `${displayLabel} (Direct)`;
    let username = `@${platform}_direct`;
    let avatarUrl = `https://ui-avatars.com/api/?name=${platform.charAt(0).toUpperCase()}&background=6366f1&color=fff&size=150`;

    if (!accessToken.startsWith('mock_')) {
      try {
        if (platform === 'youtube') {
          this.logger.log(`[Direct Connect] Đang tải thông tin kênh YouTube từ API thật...`);
          const channelResponse = await axios.get('https://www.googleapis.com/youtube/v3/channels', {
            params: { part: 'snippet,statistics', mine: true },
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          const channel = channelResponse.data.items?.[0];
          if (channel) {
            platformAccountId = channel.id;
            displayName = channel.snippet.title;
            username = channel.snippet.customUrl || `@yt_${channel.id}`;
            avatarUrl = channel.snippet.thumbnails?.high?.url || channel.snippet.thumbnails?.default?.url || avatarUrl;
            this.logger.log(`[Direct Connect] Lấy thông tin YouTube thành công: "${displayName}"`);
          } else {
            throw new BadRequestException('Tài khoản Google này không có kênh YouTube nào được tạo hoặc chưa kích hoạt!');
          }
        } else if (platform === 'tiktok') {
          this.logger.log(`[Direct Connect] Đang tải thông tin TikTok từ API thật...`);
          const response = await axios.get('https://open.tiktokapis.com/v2/user/info/', {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          const user = response.data.data?.user;
          if (user) {
            platformAccountId = user.open_id || user.union_id || platformAccountId;
            displayName = user.display_name || displayName;
            username = `@${user.username || 'tiktok_user'}`;
            avatarUrl = user.avatar_url || avatarUrl;
            this.logger.log(`[Direct Connect] Lấy thông tin TikTok thành công: "${displayName}"`);
          } else {
            throw new BadRequestException('Không tìm thấy thông tin người dùng TikTok!');
          }
        }
      } catch (err: any) {
        const errorData = err.response?.data ? JSON.stringify(err.response.data) : '';
        this.logger.error(`❌ [Direct Connect] Lỗi khi lấy profile thật cho ${platform}: ${err.message} ${errorData}`);
        this.logger.error(`Stack trace: ${err.stack}`);
        const apiErrorMsg = err.response?.data?.error?.message || err.message;
        throw new BadRequestException(`Lỗi kết nối ${platform}: ${apiErrorMsg}`);
      }
    }

    await this.withoutAccountsOfOthers(platform, [platformAccountId], (id) => id, workspaceId);
    const account = await this.prisma.socialAccount.upsert({
      where: { platform_platformAccountId: { platform, platformAccountId } },
      update: {
        displayName,
        username,
        avatarUrl,
        accessToken: this.crypto.encrypt(accessToken),
        status: 'active',
        workspaceId,
      },
      create: {
        workspaceId,
        platform,
        platformAccountId,
        displayName,
        username,
        avatarUrl,
        accessToken: this.crypto.encrypt(accessToken),
        status: 'active',
      },
    });

    // Lưu App ID / Client ID vào credentials làm tham chiếu
    try {
      await this.credentialsService.saveCredentials(workspaceId, {
        platform,
        clientId: appId,
        clientSecret: 'direct_token_mode',
      });
    } catch (e: any) {
      this.logger.warn(`⚠️ [Direct Connect] Không thể lưu credentials tham chiếu: ${e.message}`);
    }

    return {
      success: true,
      message: `Kết nối ${displayLabel} thành công!`,
      accounts: [{ id: account.id, displayName: account.displayName, username: account.username, avatarUrl: account.avatarUrl, platform, status: 'active' }],
    };
  }

  // ================================================================
  // PRIVATE HELPERS
  // ================================================================

  /**
   * Mock OAuth callback — tạo demo account khi chưa có credentials thật
   */
  private async handleMockCallback(platform: Platform, workspaceId: string): Promise<any[]> {
    this.logger.log(`[MOCK] Mock OAuth cho ${platform}...`);

    const mockAccountId = `mock_acc_${platform}_${Date.now()}`;
    const mockInfo: Record<string, { name: string; user: string; avatar: string }> = {
      facebook: { name: 'AutoPost Facebook Page', user: '@autopost.fb', avatar: 'https://ui-avatars.com/api/?name=FB&background=1877F2&color=fff&size=150' },
      youtube: { name: 'AutoPost YouTube Channel', user: '@autopost_yt', avatar: 'https://ui-avatars.com/api/?name=YT&background=FF0000&color=fff&size=150' },
      tiktok: { name: 'AutoPost TikTok Creator', user: '@autopost.tiktok', avatar: 'https://ui-avatars.com/api/?name=TT&background=00F2EA&color=000&size=150' },
    };

    const info = mockInfo[platform] || { name: `Mock ${platform}`, user: `@mock_${platform}`, avatar: '' };

    const socialAccount = await this.prisma.socialAccount.upsert({
      where: {
        platform_platformAccountId: { platform, platformAccountId: mockAccountId },
      },
      update: {
        displayName: info.name,
        username: info.user,
        avatarUrl: info.avatar,
        accessToken: this.crypto.encrypt(`mock_access_token_${Date.now()}`),
        refreshToken: this.crypto.encrypt(`mock_refresh_token_${Date.now()}`),
        status: AccountStatus.active,
        workspaceId,
      },
      create: {
        workspaceId,
        platform,
        platformAccountId: mockAccountId,
        displayName: info.name,
        username: info.user,
        avatarUrl: info.avatar,
        accessToken: this.crypto.encrypt(`mock_access_token_${Date.now()}`),
        refreshToken: this.crypto.encrypt(`mock_refresh_token_${Date.now()}`),
        status: AccountStatus.active,
      },
    });

    return [socialAccount];
  }

  /**
   * Cleanup PKCE entries quá hạn (> 10 phút)
   */
  private cleanupExpiredPKCE(): void {
    const now = Date.now();
    let cleaned = 0;
    for (const [key, entry] of this.pkceStore.entries()) {
      if (now - entry.createdAt > this.PKCE_TTL_MS) {
        this.pkceStore.delete(key);
        cleaned++;
      }
    }
    if (cleaned > 0) {
      this.logger.debug(`[PKCE Cleanup] Đã xóa ${cleaned} entries hết hạn.`);
    }
  }
}
