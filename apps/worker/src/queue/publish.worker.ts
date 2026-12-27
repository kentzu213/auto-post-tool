import { createReadStream, openAsBlob } from 'node:fs';
import { Worker, Job } from 'bullmq';
import { MediaAsset, Platform, Post, PrismaClient, SocialAccount } from '@prisma/client';
import IORedis from 'ioredis';
import * as crypto from 'crypto';
import axios from 'axios';
import { 
  handleAll, 
  circuitBreaker, 
  retry, 
  wrap, 
  ExponentialBackoff, 
  ConsecutiveBreaker 
} from 'cockatiel';
import { logJobOutcome } from '../observability/logger';
import { sendAlert } from '../observability/alert';
import { captureException } from '../observability/sentry';
import { recordPublishJobFailure } from '../observability/metrics';
import { resolveOwningWorkspace } from './resolve-workspace';
import { claimSchedule } from './claim-schedule';
import { MediaSource, requireVideoFile, toMediaSources, withLocalCopy } from './media-source';

const QUEUE_NAME = 'publishing-queue';

const prisma = new PrismaClient();
const logger = {
  log: (msg: string) => console.log(`[Worker] ${msg}`),
  warn: (msg: string) => console.warn(`[Worker WARNING] ${msg}`),
  error: (msg: string) => console.error(`[Worker ERROR] ${msg}`),
};

// Cấu hình giải mã AES-256-GCM
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const hexKey = process.env.ENCRYPTION_KEY;
if (!hexKey) {
  throw new Error('CRITICAL: ENCRYPTION_KEY environment variable is required. Cannot start worker without encryption key.');
}
const encryptionKey = Buffer.from(hexKey, 'hex');

// Singletons cho Circuit Breakers per-platform trong Worker
const platformBreakers: Record<string, any> = {};

function getCircuitBreaker(platform: string) {
  if (!platformBreakers[platform]) {
    logger.log(`🔌 Worker: Khởi tạo Circuit Breaker cho nền tảng: ${platform}`);
    
    const cb = circuitBreaker(handleAll, {
      halfOpenAfter: 30000,
      breaker: new ConsecutiveBreaker(5),
    });

    cb.onBreak(() => {
      logger.warn(`🚨 [CIRCUIT BREAKER] Worker: Mạch đã BỊ NGẮT cho ${platform}! Tạm dừng 30s.`);
    });

    platformBreakers[platform] = cb;
  }
  return platformBreakers[platform];
}

function getRetryPolicy() {
  return retry(handleAll, {
    maxAttempts: 3,
    backoff: new ExponentialBackoff({
      initialDelay: 2000,
      maxDelay: 10000,
    }),
  });
}

async function executeResiliently<T>(platform: string, operation: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') {
    return await operation(); // Bypass in tests
  }
  const breaker = getCircuitBreaker(platform);
  const retryPolicy = getRetryPolicy();
  const resilientPolicy = wrap(retryPolicy, breaker);
  return await resilientPolicy.execute(operation);
}

/**
 * Giải mã token AES-256-GCM
 */
function decryptToken(encryptedText: string): string {
  if (!encryptedText) return '';
  const parts = encryptedText.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token format');
  }

  const iv = Buffer.from(parts[0], 'hex');
  const encrypted = parts[1];
  const authTag = Buffer.from(parts[2], 'hex');

  const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, encryptionKey, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}

/**
 * Mã hóa token AES-256-GCM
 */
function encryptToken(text: string): string {
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, encryptionKey, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${encrypted}:${authTag}`;
}

/**
 * Tự động kiểm tra và refresh token trước khi job chạy nếu sắp hết hạn (< 5 phút)
 */
async function ensureToken(socialAccountId: string): Promise<string> {
  const acc = await prisma.socialAccount.findUnique({
    where: { id: socialAccountId }
  });
  if (!acc) throw new Error(`Social account not found: ${socialAccountId}`);

  // Nếu không có hạn dùng hoặc thời gian sống còn > 5 phút thì decrypt và dùng trực tiếp
  const fiveMinutes = 5 * 60 * 1000;
  const isExpiring = acc.tokenExpiresAt && (acc.tokenExpiresAt.getTime() - Date.now() < fiveMinutes);

  if (!isExpiring || !acc.refreshToken) {
    return decryptToken(acc.accessToken);
  }

  logger.log(`⏳ [ensureToken] Token của tài khoản ${acc.displayName} (${acc.platform}) sắp hết hạn hoặc đã hết hạn. Đang thực hiện tự động refresh...`);
  const decryptedRefreshToken = decryptToken(acc.refreshToken);

  let newAccessToken = '';
  let newRefreshToken = acc.refreshToken;
  let expiresIn = 3600; // Mặc định 1 giờ

  try {
    if (acc.platform === 'youtube') {
      const response = await axios.post('https://oauth2.googleapis.com/token', {
        client_id: process.env.GOOGLE_CLIENT_ID || 'mock_google_client_id',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || 'mock_google_client_secret',
        refresh_token: decryptedRefreshToken,
        grant_type: 'refresh_token'
      });
      
      newAccessToken = response.data.access_token;
      expiresIn = response.data.expires_in;
      if (response.data.refresh_token) {
        newRefreshToken = encryptToken(response.data.refresh_token);
      }
    } else if (acc.platform === 'tiktok') {
      const response = await axios.post(
        'https://open.tiktokapis.com/v2/oauth/token/',
        new URLSearchParams({
          client_key: process.env.TIKTOK_CLIENT_KEY || 'mock_tiktok_client_key',
          client_secret: process.env.TIKTOK_CLIENT_SECRET || 'mock_tiktok_client_secret',
          grant_type: 'refresh_token',
          refresh_token: decryptedRefreshToken
        }).toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        }
      );

      newAccessToken = response.data.access_token;
      expiresIn = response.data.expires_in;
      if (response.data.refresh_token) {
        newRefreshToken = encryptToken(response.data.refresh_token);
      }
    } else {
      // Facebook hoặc mock mode: trả về accessToken hiện tại
      return decryptToken(acc.accessToken);
    }

    if (newAccessToken) {
      const encryptedAccessToken = encryptToken(newAccessToken);
      const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000);

      await prisma.socialAccount.update({
        where: { id: socialAccountId },
        data: {
          accessToken: encryptedAccessToken,
          refreshToken: newRefreshToken,
          tokenExpiresAt,
          status: 'active'
        }
      });

      logger.log(`✅ [ensureToken] Làm mới token thành công cho tài khoản ${acc.displayName} (${acc.platform}).`);
      return newAccessToken;
    }
  } catch (err: any) {
    logger.error(`❌ [ensureToken] Làm mới token thất bại cho tài khoản ${acc.displayName} (${acc.platform}): ${err.message}`);
    // Fallback nếu refresh token là mock hoặc đang test
    if (decryptedRefreshToken.startsWith('mock_')) {
      logger.log(`⚠️ [ensureToken] Phát hiện mock refresh token, dùng luôn token cũ.`);
      return decryptToken(acc.accessToken);
    }
    throw err;
  }

  return decryptToken(acc.accessToken);
}

// Danh sách các Project OAuth dự phòng cho YouTube Quota Rotation trong Worker
const googleProjects = [
  { projectId: 'project-primary', clientId: 'primary_client_id' },
  { projectId: 'project-backup-1', clientId: 'backup1_client_id' },
  { projectId: 'project-backup-2', clientId: 'backup2_client_id' }
];
let currentProjectIndex = 0;

type PublishResult = { success: boolean; publishedPostId?: string; error?: string };

async function publishPost(
  post: Post & { mediaAssets: MediaAsset[] },
  platform: Platform,
  socialAccount: SocialAccount,
): Promise<PublishResult> {
  const accessToken = await ensureToken(socialAccount.id);
  const media = toMediaSources(post.mediaAssets, post.workspaceId);
  // Kiểm tra trước circuit breaker: tệp sai của một khách không được làm ngắt nền tảng của mọi khách.
  if (platform !== 'facebook') requireVideoFile(media, platform);

  logger.log(`Đang tiến hành đăng tải bài viết lên [${platform.toUpperCase()}] cho tài khoản ${socialAccount.displayName}...`);

  if (accessToken.startsWith('mock_') || process.env.NODE_ENV === 'test') {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return {
      success: true,
      publishedPostId: `${platform}_post_mock_${Math.random().toString(36).substring(7)}`,
    };
  }

  // Thực thi an toàn qua Resilience wrapper
  return executeResiliently<PublishResult>(platform, async () => {
    if (platform === 'facebook') {
      return await publishToFacebook(post.content, media, accessToken, socialAccount.platformAccountId);
    } else if (platform === 'youtube') {
      return await publishToYouTube(post.title || '', post.content, media, accessToken);
    } else if (platform === 'tiktok') {
      return await publishToTikTok(post.content, media, accessToken);
    }
    throw new Error(`Nền tảng ${platform} không được hỗ trợ`);
  });
}

// Khởi chạy BullMQ Worker
export function startPublishWorker() {
  const redisHost = process.env.REDIS_HOST || 'localhost';
  const redisPort = parseInt(process.env.REDIS_PORT || '6379', 10);

  const connection = new IORedis({
    host: redisHost,
    port: redisPort,
    maxRetriesPerRequest: null,
  });

  logger.log(`Worker connected to Redis at ${redisHost}:${redisPort}`);

  // Cấu hình concurrency riêng biệt per-worker và gán các queues tương ứng
  const worker = new Worker(
    'publishing-queue',
    async (job: Job) => {
      const { scheduleId } = job.data;
      logger.log(`📥 Đang xử lý Job ID ${job.id} cho Schedule ${scheduleId}...`);

      // TENANT ISOLATION GATE (Req 10.2, 10.3, 10.4): resolve the owning workspace from the
      // schedule's stored foreign keys BEFORE reading/mutating any resource for publishing.
      // Any workspace hint in job.data is ignored — the resolver derives tenancy purely from
      // post.workspaceId + socialAccount.workspaceId.
      const resolution = await resolveOwningWorkspace(prisma, scheduleId);
      if (!resolution.ok) {
        const reason = resolution.reason; // 'unresolvable' | 'cross_workspace_mismatch'
        const haltMessage = `Worker tenant isolation halt: ${reason} for schedule ${scheduleId}`;
        logger.error(`🛑 ${haltMessage}`);

        // Mutate NOTHING for publishing. Mark the schedule + its post failed and write a
        // failure AuditLog (reason only — never tokens/secrets), reusing the dead-letter audit
        // style. All wrapped in try/catch so a missing schedule/post never crashes the halt.
        try {
          const failed = await prisma.schedule.findUnique({
            where: { id: scheduleId },
            include: {
              post: { select: { id: true } },
              socialAccount: { select: { workspaceId: true } },
            },
          });

          if (failed) {
            await prisma.schedule.update({
              where: { id: scheduleId },
              data: { status: 'failed', errorLog: haltMessage },
            });

            if (failed.post?.id) {
              await prisma.post.update({
                where: { id: failed.post.id },
                data: { status: 'failed' },
              });
            }

            let ownerId: string | null = null;
            if (failed.socialAccount?.workspaceId) {
              const workspace = await prisma.workspace.findUnique({
                where: { id: failed.socialAccount.workspaceId },
                select: { ownerId: true },
              });
              ownerId = workspace?.ownerId ?? null;
            }

            await prisma.auditLog.create({
              data: {
                userId: ownerId,
                action: 'publish_post_tenant_isolation_halt',
                details: `Job ${job.id} cho Schedule ${scheduleId} bị chặn do cô lập tenant (reason: ${reason}). Không đọc/ghi tài nguyên đăng bài.`,
                outcome: reason,
              },
            });
          } else {
            // Missing schedule — still record a failure AuditLog identifying the job + reason.
            await prisma.auditLog.create({
              data: {
                userId: null,
                action: 'publish_post_tenant_isolation_halt',
                details: `Job ${job.id} cho Schedule ${scheduleId} bị chặn do cô lập tenant (reason: ${reason}). Schedule không tồn tại.`,
                outcome: reason,
              },
            });
          }
        } catch (haltErr: any) {
          logger.error(
            `⚠️ Không thể ghi nhận sự kiện tenant-isolation halt cho job ${job.id} (vẫn throw để BullMQ đánh dấu thất bại): ${haltErr.message}`,
          );
        }

        // Throw so BullMQ marks the job failed and reuses the existing retry/dead-letter
        // handling + worker.on('failed') observability already in this file.
        throw new Error(haltMessage);
      }

      const schedule = await prisma.schedule.findUnique({
        where: { id: scheduleId },
        include: {
          post: {
            include: {
              mediaAssets: true,
            },
          },
          socialAccount: true,
        },
      });

      if (!schedule) {
        logger.error(`Không tìm thấy Schedule ID ${scheduleId}`);
        return;
      }

      const { post, socialAccount, platform } = schedule;

      // Nhận bài để đăng (chuyển sang 'publishing'), trừ khi giờ đăng đã được dời hoặc bài đã có job khác lo.
      const plannedFor = job.data.scheduledAt ? new Date(job.data.scheduledAt) : undefined;
      const isOwnRetry = job.attemptsMade > 0 || job.stalledCounter > 0;
      if (!(await claimSchedule(prisma, scheduleId, plannedFor, isOwnRetry))) {
        logger.log(`⏭️ Bỏ qua Job ${job.id}: Schedule ${scheduleId} đã được dời giờ hoặc đã xử lý.`);
        return;
      }

      try {
        // Lần thử trước đã đăng xong nhưng chưa ghi được vào database: chỉ ghi lại, không đăng lần nữa.
        const publishResult: PublishResult = job.data.accepted
          ? { success: true, ...job.data.accepted }
          : await publishPost(post, platform, socialAccount);

        if (publishResult.success) {
          await job
            .updateData({ ...job.data, accepted: { publishedPostId: publishResult.publishedPostId } })
            .catch((err: Error) => logger.warn(`⚠️ Chưa ghi được vào Redis rằng Job ${job.id} đã đăng: ${err.message}`));

          await prisma.schedule.update({
            where: { id: scheduleId },
            data: {
              status: 'published',
              publishedPostId: publishResult.publishedPostId,
              errorLog: null,
            },
          });

          // HONEST DATA: KHÔNG bịa số liệu. Trước đây khối này dùng Math.random() để
          // fabricate reach/views/engagement — tạo dữ liệu giả mạo trên dashboard. Đã loại bỏ.
          //
          // Thay vào đó: upsert một bản ghi Analytics khởi tạo TOÀN BỘ giá trị = 0 (theo
          // default của schema) để "có một dòng tồn tại" cho schedule vừa đăng, nhưng KHÔNG
          // chứa bất kỳ con số giả nào. Số liệu THẬT sẽ được job đồng bộ định kỳ trong API
          // process (SchedulerService.syncRealAnalytics) ghi đè vào đây qua getInsights().
          //
          // - create chỉ truyền scheduleId → mọi metric = 0 (pending/chưa đồng bộ).
          // - update: {} → nếu bản ghi đã tồn tại (đăng lại / re-sync) thì GIỮ NGUYÊN số
          //   liệu thật đã có, không ghi đè về 0.
          // Dashboard nhận diện trạng thái 'pending' qua việc tất cả metric = 0 (không dùng
          // sự tồn tại của dòng làm tín hiệu đã-đồng-bộ).
          try {
            await prisma.analytics.upsert({
              where: { scheduleId },
              create: { scheduleId },
              update: {},
            });
          } catch (analyticsErr: any) {
            logger.warn(
              `⚠️ Không thể khởi tạo bản ghi Analytics zero cho schedule ${scheduleId} (không ảnh hưởng đăng bài): ${analyticsErr.message}`,
            );
          }

          await checkAndUpdateOverallPostStatus(post.id);

          logger.log(`🎉 Đăng bài thành công lên [${platform.toUpperCase()}]! Post ID: ${publishResult.publishedPostId}`);

          // Audit log (non-blocking — should not crash the publish flow)
          try {
            const workspace = await prisma.workspace.findUnique({
              where: { id: socialAccount.workspaceId },
              select: { ownerId: true },
            });
            if (workspace?.ownerId) {
              await prisma.auditLog.create({
                data: {
                  userId: workspace.ownerId,
                  action: 'publish_post_success',
                  details: `Đăng bài viết lên ${platform.toUpperCase()} thành công. ID bài viết: ${publishResult.publishedPostId}`,
                },
              });
            }
          } catch (auditErr: any) {
            logger.warn(`⚠️ Audit log ghi thất bại (không ảnh hưởng đăng bài): ${auditErr.message}`);
          }
        } else {
          throw new Error(publishResult.error || 'Lỗi không xác định khi đăng bài');
        }
      } catch (error: any) {
        // Nền tảng đã nhận bài: giữ 'publishing' để không ai dời bài rồi đăng lại; lần thử sau chỉ ghi kết quả.
        if (job.data.accepted) throw error;

        let errorMsg = error.message;
        if (error.response?.data?.error) {
          const fbErr = error.response.data.error;
          errorMsg = `[FB API Error ${fbErr.code}]: ${fbErr.message} (Type: ${fbErr.type})`;
          logger.error(`[Facebook Detail] Error details: ${JSON.stringify(fbErr)}`);
        } else if (error.response?.data) {
          logger.error(`[API Response Error Data] ${JSON.stringify(error.response.data)}`);
          errorMsg = `${error.message} - ${JSON.stringify(error.response.data)}`;
        }
        logger.error(`💥 Đăng bài lên [${platform.toUpperCase()}] thất bại: ${errorMsg}`);
        
        await prisma.schedule.update({
          where: { id: scheduleId },
          data: {
            status: 'failed',
            errorLog: errorMsg,
          },
        });

        await prisma.post.update({
          where: { id: post.id },
          data: { status: 'failed' },
        });

        throw error;
      }
    },
    {
      connection,
      concurrency: 5, // Worker đa luồng nạp 5 jobs đồng thời
    }
  );

  // Phân biệt một lần thử THẤT BẠI TẠM THỜI (sẽ được BullMQ thử lại theo backoff) với
  // THẤT BẠI CUỐI CÙNG (đã hết số lần thử cấu hình → điều kiện Dead-Letter).
  // BullMQ chỉ đặt job.finishedOn khi không thử lại nữa (hết lượt, lỗi không thể thử lại, treo quá số lần).
  worker.on('failed', async (job, err) => {
    if (!job) {
      logger.error(`❌ Một job thất bại nhưng không có thông tin job: ${err?.message}`);
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;
    const attemptsMade = job.attemptsMade ?? 0;
    const isFinalFailure = job.finishedOn !== undefined;

    if (!isFinalFailure) {
      // Thất bại tạm thời — BullMQ sẽ tự động thử lại theo cấu hình backoff.
      logger.warn(
        `⚠️ Job ${job.id} thất bại ở lần thử ${attemptsMade}/${maxAttempts}: ${err.message}. Sẽ thử lại theo backoff.`,
      );
      logJobOutcome({
        jobId: job.id,
        queue: QUEUE_NAME,
        outcome: 'retrying',
        scheduleId: job.data?.scheduleId,
        attemptsMade,
        maxAttempts,
        reason: err.message,
      });
      return;
    }

    // THẤT BẠI CUỐI CÙNG — đã hết số lần thử lại → đưa job vào Dead_Letter_Store.
    // Vì removeOnFail=false (cấu hình ở scheduler.service.ts) job thất bại được GIỮ LẠI trong
    // Redis (failed set) để giám sát — đây chính là Dead_Letter_Store.
    const scheduleId = job.data?.scheduleId;
    logger.error(
      `❌ [DEAD-LETTER] Job ${job.id} (Schedule ${scheduleId}) thất bại hoàn toàn sau ${attemptsMade}/${maxAttempts} lần thử. Lý do: ${err.message}`,
    );

    // Observability for the dead-letter event (all sinks no-op when unconfigured):
    //  - structured JSON outcome log (Req 12.1)
    //  - Publish_Job failure metric (Req 12.3)
    //  - Sentry capture of the final failure (Req 12.2)
    //  - Alert that a job was moved to the Dead_Letter_Store (Req 12.5)
    logJobOutcome({
      jobId: job.id,
      queue: QUEUE_NAME,
      outcome: 'dead_letter',
      scheduleId,
      attemptsMade,
      maxAttempts,
      reason: err.message,
    });
    recordPublishJobFailure({ platform: job.data?.platform });
    captureException(err);
    void sendAlert({
      type: 'dead_letter',
      message: `Publish_Job ${job.id} moved to Dead_Letter_Store after ${attemptsMade}/${maxAttempts} attempts: ${err.message}`,
      jobId: job.id,
      queue: QUEUE_NAME,
      scheduleId,
      attemptsMade,
      maxAttempts,
    });

    // Ghi nhận sự kiện dead-letter một cách BỀN VỮNG & KHÔNG CHẶN: toàn bộ được bọc trong
    // try/catch để không bao giờ throw ra khỏi event handler. KHÔNG ghi token/secret.
    try {
      if (scheduleId) {
        const schedule = await prisma.schedule.findUnique({
          where: { id: scheduleId },
          include: { socialAccount: true },
        });

        if (schedule) {
          // Đảm bảo lý do thất bại cuối cùng được lưu vào errorLog (processor thường đã set,
          // nhưng đảm bảo cả khi lỗi xảy ra ngoài khối catch của processor).
          await prisma.schedule.update({
            where: { id: scheduleId },
            data: { status: 'failed', errorLog: err.message },
          });

          // Bản ghi dead-letter riêng biệt trong AuditLog (không chứa token/secret).
          const workspace = await prisma.workspace.findUnique({
            where: { id: schedule.socialAccount.workspaceId },
            select: { ownerId: true },
          });
          await prisma.auditLog.create({
            data: {
              userId: workspace?.ownerId ?? null,
              action: 'publish_post_dead_letter',
              details: `Job ${job.id} cho Schedule ${scheduleId} (${schedule.platform.toUpperCase()}) đã chuyển vào Dead_Letter_Store sau ${attemptsMade}/${maxAttempts} lần thử. Lý do: ${err.message}`,
            },
          });
        }
      }
    } catch (deadLetterErr: any) {
      logger.error(
        `⚠️ Không thể ghi nhận sự kiện dead-letter cho job ${job?.id} (không ảnh hưởng luồng worker): ${deadLetterErr.message}`,
      );
    }
  });

  worker.on('completed', (job) => {
    logger.log(`✓ Job ${job.id} hoàn thành thành công.`);
    // Structured JSON job-outcome log (Req 12.1): jobId/queue/outcome/durationMs.
    logJobOutcome({
      jobId: job.id,
      queue: QUEUE_NAME,
      outcome: 'completed',
      durationMs:
        job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : undefined,
      scheduleId: job.data?.scheduleId,
    });
  });
}

/** Theo redirect buộc axios giữ cả tệp trong bộ nhớ để gửi lại; các API này không redirect khi tải lên. */
const STREAMED_UPLOAD = { maxRedirects: 0, maxContentLength: Infinity, maxBodyLength: Infinity };

/**
 * Facebook Graph API helper
 */
export async function publishToFacebook(content: string, media: MediaSource[], token: string, pageId: string) {
  const baseUrl = 'https://graph.facebook.com/v22.0';
  let response;

  if (media.length > 0) {
    const [source] = media;
    const formData = new FormData();
    formData.append('access_token', token);
    formData.append(source.isVideo ? 'description' : 'caption', content);
    const endpoint = `${baseUrl}/${pageId}/${source.isVideo ? 'videos' : 'photos'}`;
    if (source.kind === 'file') {
      response = await withLocalCopy(source, async ({ path }) => {
        formData.append('source', await openAsBlob(path, { type: source.mimeType }), source.name);
        return axios.post(endpoint, formData, STREAMED_UPLOAD);
      });
    } else {
      formData.append(source.isVideo ? 'file_url' : 'url', source.url);
      response = await axios.post(endpoint, formData);
    }
  } else {
    response = await axios.post(`${baseUrl}/${pageId}/feed`, {
      message: content,
      access_token: token,
    });
  }

  // Phân tích BUC header cảnh báo rate-limiting
  const bucUsageHeader = response.headers?.['x-business-use-case-usage'];
  if (bucUsageHeader) {
    try {
      const usageData = JSON.parse(bucUsageHeader);
      for (const key of Object.keys(usageData)) {
        const stats = usageData[key]?.[0];
        if (stats) {
          const maxPercent = Math.max(stats.call_count || 0, stats.total_cputime || 0, stats.total_time || 0);
          if (maxPercent > 75) {
            logger.warn(`⚠️ [BUC LIMIT] Tài khoản FB ${key} tiệm cận giới hạn (${maxPercent}%).`);
          }
        }
      }
    } catch {}
  }

  return { success: true, publishedPostId: response.data.id };
}

/**
 * YouTube API helper (Tích hợp Quota project rotation)
 */
export async function publishToYouTube(title: string, description: string, media: MediaSource[], token: string) {
  const video = requireVideoFile(media, 'youtube');
  let attempts = 0;
  const maxProjectRetries = googleProjects.length;

  while (attempts < maxProjectRetries) {
    const activeProject = googleProjects[currentProjectIndex];
    logger.log(`[Worker YouTube] Dùng Project: ${activeProject.projectId}`);

    try {
      const metadata = {
        snippet: { title: title.substring(0, 100), description, categoryId: '22' },
        status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
      };

      const uploadResponse = await withLocalCopy(video, async ({ path, size }) => {
        logger.log(`[Worker YouTube] Video size: ${(size / 1024 / 1024).toFixed(2)} MB`);

        // BƯỚC 1: Khởi tạo Resumable Upload Session
        const initResponse = await axios.post(
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
          metadata,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Type': video.mimeType,
              'X-Upload-Content-Length': size.toString(),
            },
          }
        );

        const uploadUrl = initResponse.headers['location'];
        if (!uploadUrl) {
          throw new Error('Google không trả về upload URL cho Resumable Upload');
        }

        // BƯỚC 2: Upload video binary
        return axios.put(uploadUrl, createReadStream(path), {
          ...STREAMED_UPLOAD,
          headers: { 'Content-Type': video.mimeType, 'Content-Length': size.toString() },
        });
      });

      return { success: true, publishedPostId: uploadResponse.data.id };

    } catch (error: any) {
      const gError = error.response?.data?.error;
      const isQuotaExceeded = gError?.errors?.[0]?.reason === 'quotaExceeded';

      if (isQuotaExceeded) {
        logger.warn(`🚨 [Worker Quota Exceeded] Hết hạn ngạch project ${activeProject.projectId}. Đổi project...`);
        currentProjectIndex = (currentProjectIndex + 1) % googleProjects.length;
        attempts++;
      } else {
        throw error;
      }
    }
  }

  throw new Error('QUOTA_EXCEEDED_ALL: Hết hạn ngạch ở tất cả các dự án YouTube Data API');
}

/**
 * TikTok API helper (Tích hợp Draft/Inbox mode fallback)
 */
export async function publishToTikTok(content: string, media: MediaSource[], token: string) {
  const video = requireVideoFile(media, 'tiktok');
  return withLocalCopy(video, ({ path, size }) => sendToTikTok(content, video.mimeType, path, size, token));
}

async function sendToTikTok(content: string, mimeType: string, path: string, videoSize: number, token: string) {
  const baseUrl = 'https://open.tiktokapis.com/v2';
  const sourceInfo = {
    source: 'FILE_UPLOAD',
    video_size: videoSize,
    chunk_size: videoSize,
    total_chunk_count: 1,
  };
  let resInit;

  try {
    // 1. Thử Direct Publish
    resInit = await axios.post(
      `${baseUrl}/post/publish/video/init/`,
      {
        post_info: { title: content.substring(0, 150), privacy_level: 'PUBLIC_TO_EVERYONE' },
        source_info: sourceInfo,
      },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );
  } catch (apiError: any) {
    const errCode = apiError.response?.data?.error?.code;
    // Lỗi scope hoặc chưa Audit -> Fallback sang Draft/Inbox mode
    if (errCode === 'scope_not_aligned' || apiError.response?.status === 403) {
      logger.warn(`⚠️ [Worker TikTok Fallback] Chuyển đổi sang đăng chế độ Nháp (Draft/Inbox mode)...`);
      
      resInit = await axios.post(
        `${baseUrl}/post/publish/inbox/video/init/`,
        {
          source_info: sourceInfo,
        },
        { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
      );
    } else {
      throw apiError;
    }
  }

  const uploadUrl = resInit.data.data?.upload_url;
  const publishId = resInit.data.data?.publish_id;

  await axios.put(uploadUrl, createReadStream(path), {
    ...STREAMED_UPLOAD,
    headers: {
      'Content-Type': mimeType,
      'Content-Length': videoSize.toString(),
      'Content-Range': `bytes 0-${videoSize - 1}/${videoSize}`,
    },
  });

  return { success: true, publishedPostId: publishId };
}

/**
 * Cập nhật status của Post chính
 */
async function checkAndUpdateOverallPostStatus(postId: string) {
  const postSchedules = await prisma.schedule.findMany({
    where: { postId },
  });

  const allPublished = postSchedules.every((s) => s.status === 'published');
  if (allPublished) {
    await prisma.post.update({
      where: { id: postId },
      data: { status: 'published' },
    });
  }
}
