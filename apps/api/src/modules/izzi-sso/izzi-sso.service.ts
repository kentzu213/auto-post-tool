import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import axios from 'axios';
import * as bcrypt from 'bcrypt';
import { createHash, createHmac, randomBytes } from 'crypto';

import { izziConfig } from '../../common/config/auth-mode';
import { PrismaService } from '../../prisma/prisma.service';

export const IZZI_APP_ID = 'km-auto-post';
export const HANDOFF_TTL_SECONDS = 60;

const VERIFY_PATH = '/internal/knowlead/verify-ticket';
const VERIFY_TIMEOUT_MS = 10_000;
const IZZI_ID_RE = /^[\w.-]{1,120}$/;
const DEFAULT_USER_NAME = 'Tài khoản Izzi';
const FIRST_OPEN_ATTEMPTS = 3;

export interface IzziIdentity {
  accountId: string;
  workspaceId: string;
  accountLabel?: string;
}

/** The Auto Post user and workspace behind one Izzi account + Izzi workspace. */
export interface TenantSession {
  userId: string;
  workspaceId: string;
}

/** Izzi did not answer or answered with an error of its own; the ticket itself may be fine. */
export class IzziUnavailableError extends Error {}

@Injectable()
export class IzziSsoService {
  private readonly logger = new Logger(IzziSsoService.name);

  /** Handover proofs already exchanged → when they expire and can be forgotten. */
  private readonly usedHandoffs = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  /** Asks Izzi who the ticket belongs to. `null` means the ticket is not acceptable. */
  async verifyTicket(ticket: string): Promise<IzziIdentity | null> {
    const { publicOrigin, backendUrl, bridgeSecret } = izziConfig();
    const rawBody = JSON.stringify({ ticket, appId: IZZI_APP_ID, origin: publicOrigin });
    const timestamp = String(Math.floor(Date.now() / 1000));

    let status: number;
    let data: any;
    try {
      const res = await axios.post(`${backendUrl}${VERIFY_PATH}`, rawBody, {
        headers: {
          'Content-Type': 'application/json',
          'X-Izzi-App-Id': IZZI_APP_ID,
          'X-Izzi-Timestamp': timestamp,
          'X-Izzi-Bridge-Signature': this.sign(bridgeSecret, timestamp, rawBody),
        },
        timeout: VERIFY_TIMEOUT_MS,
        maxRedirects: 0,
        validateStatus: () => true,
      });
      status = res.status;
      data = res.data;
    } catch (err: any) {
      throw new IzziUnavailableError(`Izzi did not answer: ${err.code ?? 'network error'}`);
    }

    if (status === 400 || status === 401) return null;
    if (status !== 200) throw new IzziUnavailableError(`Izzi answered ${status}`);

    const valid =
      data?.ok === true &&
      data.appId === IZZI_APP_ID &&
      data.origin === publicOrigin &&
      typeof data.accountId === 'string' &&
      IZZI_ID_RE.test(data.accountId) &&
      typeof data.workspaceId === 'string' &&
      IZZI_ID_RE.test(data.workspaceId);
    if (!valid) return null;

    return {
      accountId: data.accountId,
      workspaceId: data.workspaceId,
      ...(typeof data.accountLabel === 'string' && data.accountLabel
        ? { accountLabel: data.accountLabel.slice(0, 120) }
        : {}),
    };
  }

  /** Same canonical string as `buildBridgeSigningPayload` in izzi-backend. */
  private sign(secret: string, timestamp: string, rawBody: string): string {
    const bodyHash = createHash('sha256').update(rawBody).digest('hex');
    const payload = ['POST', VERIFY_PATH, timestamp, '', '', IZZI_APP_ID, '', bodyHash].join('\n');
    return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  }

  /**
   * Finds or creates the workspace of an Izzi identity. Keyed by Izzi ids only: matching an older
   * Auto Post account by email would let whoever registered that email first share the data.
   */
  async resolveTenant(identity: IzziIdentity): Promise<TenantSession> {
    for (let attempt = 1; ; attempt++) {
      const existing = await this.findTenant(identity);
      if (existing) return existing;
      try {
        return await this.createTenant(identity);
      } catch (err: any) {
        // The app was opened twice at once and the other request won: use its workspace.
        if (err?.code !== 'P2002' || attempt === FIRST_OPEN_ATTEMPTS) throw err;
      }
    }
  }

  private async findTenant(identity: IzziIdentity): Promise<TenantSession | null> {
    const tenant = await this.prisma.izziTenant.findUnique({
      where: {
        accountId_izziWorkspaceId: {
          accountId: identity.accountId,
          izziWorkspaceId: identity.workspaceId,
        },
      },
      include: { workspace: { select: { ownerId: true } } },
    });
    if (!tenant) return null;

    const userId = tenant.workspace.ownerId;
    await this.prisma.izziTenant.update({
      where: { id: tenant.id },
      data: { lastSeenAt: new Date() },
    });
    if (identity.accountLabel) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { name: identity.accountLabel },
      });
    }
    return { userId, workspaceId: tenant.workspaceId };
  }

  private async createTenant(identity: IzziIdentity): Promise<TenantSession> {
    const name = identity.accountLabel ?? DEFAULT_USER_NAME;
    const accountHash = createHash('sha256').update(identity.accountId).digest('hex');
    // Nobody knows this password, and password login is closed in this mode anyway.
    const password = await bcrypt.hash(randomBytes(32).toString('hex'), 10);

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.upsert({
        where: { email: `izzi-${accountHash.slice(0, 32)}@izzi.invalid` },
        create: { email: `izzi-${accountHash.slice(0, 32)}@izzi.invalid`, name, password },
        update: { name },
      });
      const workspace = await tx.workspace.create({
        data: { name: 'Izzi AI', ownerId: user.id },
      });
      await tx.teamMember.create({
        data: { workspaceId: workspace.id, userId: user.id, role: 'owner' },
      });
      await tx.izziTenant.create({
        data: {
          accountId: identity.accountId,
          izziWorkspaceId: identity.workspaceId,
          workspaceId: workspace.id,
        },
      });
      this.logger.log(`New Izzi workspace ${workspace.id}`);
      return { userId: user.id, workspaceId: workspace.id };
    });
  }

  /** Short-lived proof carried by the handover cookie; not usable as an API token. */
  createHandoff(session: TenantSession): string {
    return this.jwt.sign(
      { workspaceId: session.workspaceId },
      {
        subject: session.userId,
        jwtid: randomBytes(16).toString('base64url'),
        secret: this.handoffSecret(),
        expiresIn: HANDOFF_TTL_SECONDS,
      },
    );
  }

  /** Reads the proof and uses it up: each one opens a single session. */
  consumeHandoff(token: string | undefined): TenantSession {
    const refused = new UnauthorizedException('Phiên mở từ Izzi AI không hợp lệ hoặc đã hết hạn');
    let claims: { sub: string; workspaceId: string; jti: string; exp: number };
    try {
      claims = this.jwt.verify(token ?? '', { secret: this.handoffSecret() });
    } catch {
      throw refused;
    }

    const now = Date.now() / 1000;
    for (const [jti, expiresAt] of this.usedHandoffs) {
      if (expiresAt < now) this.usedHandoffs.delete(jti);
    }
    if (this.usedHandoffs.has(claims.jti)) throw refused;
    this.usedHandoffs.set(claims.jti, claims.exp);
    return { userId: claims.sub, workspaceId: claims.workspaceId };
  }

  private handoffSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET environment variable is required');
    return `${secret}:izzi-handoff`;
  }
}
