import { Injectable, Logger, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SchedulerService } from '../scheduler/scheduler.service';
import { StorageService } from '../media/storage.service';
import { TenantScopeService } from '../auth/authorization/tenant-scope.service';
import { CreatePostDto, ContentType } from './dto/create-post.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { PostStatus, Platform, Prisma } from '@prisma/client';

const VIDEO_FILE = /\.(mp4|mov|avi|webm)$/i;
const MAX_MEDIA_KEY_LENGTH = 1024;
const TIKTOK_MAX_VIDEO_BYTES = 64 * 1024 * 1024;

type NewMediaAsset = Omit<Prisma.MediaAssetCreateManyInput, 'postId'>;

@Injectable()
export class PostsService {
  private readonly logger = new Logger(PostsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly schedulerService: SchedulerService,
    private readonly tenantScope: TenantScopeService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Tạo bài viết mới + tự động tạo Schedule records + enqueue BullMQ jobs
   * 
   * Flow: CreatePost → MediaAssets → Schedule(per account) → BullMQ delayed jobs
   *
   * `workspaceId` is the server-derived Active_Workspace (verified membership),
   * NOT a client-supplied value — the membership guard guarantees it exists and the
   * principal belongs to it (Req 2.3, 3.3).
   */
  async create(workspaceId: string, dto: CreatePostDto) {
    this.logger.log(`📝 Tạo bài viết mới cho workspace ${workspaceId}...`);

    // 1. Validate social accounts nếu có — scope theo workspace để không thể đính kèm
    //    tài khoản của tenant khác (Req 5.7).
    if (dto.socialAccountIds && dto.socialAccountIds.length > 0) {
      const accounts = await this.prisma.socialAccount.findMany({
        where: {
          id: { in: dto.socialAccountIds },
          status: 'active',
          workspaceId,
        },
      });

      if (accounts.length !== dto.socialAccountIds.length) {
        const foundIds = accounts.map(a => a.id);
        const missingIds = dto.socialAccountIds.filter(id => !foundIds.includes(id));
        throw new BadRequestException(
          `Không tìm thấy hoặc tài khoản không active: ${missingIds.join(', ')}`
        );
      }
    }

    // 1b. Validate Campaign cha nếu có — phải tồn tại VÀ thuộc Active_Workspace,
    //     ngược lại trả 404 (cross-tenant không phân biệt với not-found) và không tạo
    //     gì cả (Req 5.7, 5.8).
    if (dto.campaignId) {
      const campaignId = dto.campaignId;
      await this.tenantScope.requireOwned({
        findScoped: () =>
          this.prisma.campaign.findFirst({
            where: { id: campaignId, workspaceId },
          }),
        findUnscopedExists: () =>
          this.prisma.campaign.findUnique({ where: { id: campaignId } }).then(Boolean),
        workspaceId,
        resourceType: 'Campaign',
        resourceId: campaignId,
      });
    }

    const media = await this.resolveMedia(workspaceId, dto);

    // 2. Xác định trạng thái ban đầu của bài viết. Chưa chọn kênh thì không có gì để đăng,
    //    nên bài vẫn là nháp dù đã có ngày dự kiến.
    const hasChannel = !!dto.socialAccountIds && dto.socialAccountIds.length > 0;
    const initialStatus: PostStatus = !hasChannel
      ? PostStatus.draft
      : dto.scheduledAt
        ? PostStatus.scheduled
        : PostStatus.publishing;

    // 3. Tạo Post + MediaAssets + Schedules trong 1 transaction
    const result = await this.prisma.$transaction(async (tx) => {
      // Tạo Post
      const post = await tx.post.create({
        data: {
          workspaceId,
          title: dto.title,
          content: dto.content,
          campaignId: dto.campaignId,
          status: initialStatus,
          scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
        },
      });

      // Tạo MediaAssets nếu có
      if (media.length > 0) {
        await tx.mediaAsset.createMany({
          data: media.map((asset) => ({ ...asset, postId: post.id })),
        });
      }

      // Tạo Schedule records (1 per social account)
      const schedules: Array<{ id: string; platform: Platform; scheduledAt: Date }> = [];

      if (dto.socialAccountIds && dto.socialAccountIds.length > 0) {
        const accounts = await tx.socialAccount.findMany({
          where: { id: { in: dto.socialAccountIds }, workspaceId },
          select: { id: true, platform: true },
        });
        this.assertMediaFitsChannels(media, accounts);

        const scheduledAt = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();

        for (const account of accounts) {
          const schedule = await tx.schedule.create({
            data: {
              postId: post.id,
              socialAccountId: account.id,
              platform: account.platform,
              scheduledAt,
              status: dto.scheduledAt ? PostStatus.scheduled : PostStatus.scheduled,
            },
          });
          schedules.push({
            id: schedule.id,
            platform: account.platform,
            scheduledAt,
          });
        }
      }

      return { post, schedules };
    });

    // 4. Enqueue BullMQ delayed jobs (ngoài transaction để không block DB)
    for (const schedule of result.schedules) {
      await this.schedulerService.addDelayedPublishJob(
        schedule.id,
        schedule.scheduledAt,
      );
    }

    this.logger.log(
      `✅ Bài viết ${result.post.id} đã tạo thành công. ` +
      `${result.schedules.length} schedules đã được enqueue.`
    );

    // 5. Trả về post đầy đủ với relations
    return this.findOne(workspaceId, result.post.id);
  }

  /**
   * Lấy danh sách bài viết theo workspace (phân trang + lọc trạng thái)
   */
  async findAll(params: {
    workspaceId: string;
    page?: number;
    limit?: number;
    status?: PostStatus;
    campaignId?: string;
  }) {
    const { workspaceId, page = 1, limit = 20, status, campaignId } = params;
    const skip = (page - 1) * limit;

    const where: any = { workspaceId };
    if (status) where.status = status;
    if (campaignId) where.campaignId = campaignId;

    const [posts, total] = await Promise.all([
      this.prisma.post.findMany({
        where,
        include: {
          mediaAssets: true,
          schedules: {
            include: {
              socialAccount: {
                select: { id: true, platform: true, displayName: true, avatarUrl: true },
              },
              analytics: true,
            },
          },
          campaign: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.post.count({ where }),
    ]);

    return {
      data: posts,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Lấy chi tiết 1 bài viết (scoped theo Active_Workspace)
   *
   * Một id thuộc tenant khác trả về 404 không phân biệt được với not-found (Req 5.1, 5.2, 9.3).
   */
  async findOne(workspaceId: string, id: string) {
    return this.tenantScope.requireOwned({
      findScoped: () =>
        this.prisma.post.findFirst({
          where: { id, workspaceId },
          include: {
            mediaAssets: true,
            schedules: {
              include: {
                socialAccount: {
                  select: { id: true, platform: true, displayName: true, avatarUrl: true },
                },
                analytics: true,
              },
            },
            campaign: { select: { id: true, name: true } },
          },
        }),
      findUnscopedExists: () =>
        this.prisma.post.findUnique({ where: { id } }).then(Boolean),
      workspaceId,
      resourceType: 'Post',
      resourceId: id,
    });
  }

  /**
   * Cập nhật bài viết (chỉ cho phép khi status = draft hoặc scheduled)
   */
  async update(workspaceId: string, id: string, dto: UpdatePostDto) {
    const post = await this.tenantScope.requireOwned({
      findScoped: () => this.prisma.post.findFirst({ where: { id, workspaceId } }),
      findUnscopedExists: () =>
        this.prisma.post.findUnique({ where: { id } }).then(Boolean),
      workspaceId,
      resourceType: 'Post',
      resourceId: id,
    });

    if (post.status === PostStatus.published || post.status === PostStatus.publishing) {
      throw new BadRequestException(
        `Không thể chỉnh sửa bài viết đang ở trạng thái "${post.status}". ` +
        `Chỉ cho phép chỉnh sửa bài viết ở trạng thái "draft" hoặc "scheduled".`
      );
    }

    const newTime = dto.scheduledAt ? new Date(dto.scheduledAt) : null;
    // So với cả giờ của từng kênh: bài dời trước bản này chỉ đổi giờ hiển thị, kênh vẫn giữ giờ cũ.
    const channels = await this.prisma.schedule.findMany({
      where: { postId: id },
      select: { platform: true, scheduledAt: true },
    });
    const isMoving =
      newTime !== null &&
      [post, ...channels].some(({ scheduledAt }) => scheduledAt?.getTime() !== newTime.getTime());
    if (isMoving && newTime.getTime() <= Date.now()) {
      throw new BadRequestException('Không thể dời bài về thời gian đã qua.');
    }
    const isReplacingMedia = dto.mediaUrls !== undefined || dto.mediaKeys !== undefined;
    const media = isReplacingMedia ? await this.resolveMedia(workspaceId, dto) : [];
    if (isReplacingMedia) this.assertMediaFitsChannels(media, channels);

    // Bài, lịch của từng kênh và media đổi cùng nhau hoặc không đổi gì.
    const moved = await this.prisma.$transaction(async (tx) => {
      const movedSchedules = isMoving ? await this.moveSchedules(tx, id, newTime) : [];

      await tx.post.update({
        where: { id },
        data: {
          ...(dto.title !== undefined && { title: dto.title }),
          ...(dto.content !== undefined && { content: dto.content }),
          ...(dto.campaignId !== undefined && { campaignId: dto.campaignId }),
          ...(isMoving && { scheduledAt: newTime }),
          ...(movedSchedules.length > 0 &&
            post.status === PostStatus.failed && { status: PostStatus.scheduled }),
        },
      });

      if (isReplacingMedia) {
        await tx.mediaAsset.deleteMany({ where: { postId: id } });
        if (media.length > 0) {
          await tx.mediaAsset.createMany({ data: media.map((asset) => ({ ...asset, postId: id })) });
        }
      }
      return movedSchedules;
    });

    for (const schedule of moved) {
      try {
        await this.schedulerService.movePublishJob(schedule.id, schedule.scheduledAt, newTime!);
      } catch (error: any) {
        // Database đã đổi và là nguồn đúng: outboxSweeper sẽ nạp lại job trước giờ đăng.
        this.logger.error(`Chưa dời được job của Schedule ${schedule.id}: ${error.message}`);
      }
    }

    this.logger.log(`✅ Bài viết ${id} đã cập nhật thành công.`);
    return this.findOne(workspaceId, id);
  }

  /**
   * Dời giờ của mọi kênh trong bài và trả về giờ cũ của từng kênh. Điều kiện trạng thái nằm ngay
   * trong câu UPDATE nên không thể chen vào giữa lúc worker đang nhận bài để đăng.
   */
  private async moveSchedules(tx: Prisma.TransactionClient, postId: string, to: Date) {
    const schedules = (
      await tx.schedule.findMany({ where: { postId }, select: { id: true, scheduledAt: true } })
    ).map(({ id, scheduledAt }) => ({ id, scheduledAt }));
    if (schedules.length === 0) return [];

    const { count } = await tx.schedule.updateMany({
      where: { postId, status: { in: [PostStatus.scheduled, PostStatus.failed] } },
      data: { scheduledAt: to, status: PostStatus.scheduled, errorLog: null },
    });
    if (count !== schedules.length) {
      throw new ConflictException(
        'Bài đang được đăng hoặc đã đăng ở ít nhất một kênh nên không dời được nữa.',
      );
    }
    return schedules;
  }

  /**
   * Tệp đã tải lên được lưu theo mã trong kho; link ngoài chỉ được ghi lại để nền tảng tự tải.
   * Mã phải thuộc workspace này và tệp phải có thật.
   */
  private async resolveMedia(
    workspaceId: string,
    dto: Pick<CreatePostDto, 'mediaKeys' | 'mediaUrls'>,
  ): Promise<NewMediaAsset[]> {
    const files: NewMediaAsset[] = [];
    for (const key of dto.mediaKeys ?? []) {
      const isOwnKey =
        key.startsWith(`${workspaceId}/`) && !key.includes('..') && key.length <= MAX_MEDIA_KEY_LENGTH;
      const stored = isOwnKey ? await this.storage.headObject(key) : null;
      if (!stored) {
        throw new BadRequestException('Không tìm thấy tệp đính kèm. Hãy tải tệp lên lại.');
      }
      const isVideo = stored.contentType.startsWith('video/') || VIDEO_FILE.test(key);
      files.push({
        key,
        url: '',
        type: isVideo ? 'video' : 'image',
        // Trình duyệt không nhận ra loại tệp thì gửi octet-stream; để trống cho worker dùng loại mặc định.
        mimeType: /^(image|video)\//.test(stored.contentType) ? stored.contentType : null,
        sizeBytes: stored.size,
      });
    }

    const links = (dto.mediaUrls ?? []).map((address) => {
      const url = new URL(address);
      return { key: '', url: url.href, type: VIDEO_FILE.test(url.pathname) ? 'video' : 'image' };
    });
    return [...files, ...links];
  }

  /** Báo ngay lúc soạn thay vì để bài hỏng vào giờ đăng. Worker kiểm lại cùng điều kiện này. */
  private assertMediaFitsChannels(media: NewMediaAsset[], channels: Array<{ platform: Platform }>) {
    const platforms = channels.map(({ platform }) => platform);
    const needsVideo = platforms.some((p) => p === Platform.youtube || p === Platform.tiktok);
    const [attached] = media;
    if (needsVideo && !(attached?.key && attached.type === 'video')) {
      throw new BadRequestException(
        'YouTube và TikTok cần một video tải lên từ máy. Hãy thêm video hoặc bỏ chọn các kênh đó.',
      );
    }
    if (platforms.includes(Platform.tiktok) && (attached?.sizeBytes ?? 0) > TIKTOK_MAX_VIDEO_BYTES) {
      throw new BadRequestException(
        'TikTok chỉ nhận video tối đa 64MB. Hãy nén video hoặc bỏ chọn kênh TikTok.',
      );
    }
  }

  /**
   * Xóa bài viết (cascade xóa schedules, mediaAssets, analytics)
   */
  async delete(workspaceId: string, id: string) {
    const post = await this.tenantScope.requireOwned({
      findScoped: () => this.prisma.post.findFirst({ where: { id, workspaceId } }),
      findUnscopedExists: () =>
        this.prisma.post.findUnique({ where: { id } }).then(Boolean),
      workspaceId,
      resourceType: 'Post',
      resourceId: id,
    });

    // Chỉ cho phép xóa draft hoặc failed
    if (post.status === PostStatus.publishing) {
      throw new BadRequestException(
        'Không thể xóa bài viết đang trong quá trình đăng tải.'
      );
    }

    await this.prisma.post.delete({ where: { id } });
    this.logger.log(`🗑️ Bài viết ${id} đã được xóa.`);

    return { deleted: true, id };
  }

  /**
   * Lấy thống kê tổng quan bài viết của workspace
   */
  async getStats(workspaceId: string) {
    const [total, draft, scheduled, published, failed] = await Promise.all([
      this.prisma.post.count({ where: { workspaceId } }),
      this.prisma.post.count({ where: { workspaceId, status: PostStatus.draft } }),
      this.prisma.post.count({ where: { workspaceId, status: PostStatus.scheduled } }),
      this.prisma.post.count({ where: { workspaceId, status: PostStatus.published } }),
      this.prisma.post.count({ where: { workspaceId, status: PostStatus.failed } }),
    ]);

    return { total, draft, scheduled, published, failed };
  }
}
