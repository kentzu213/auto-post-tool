import {
  Controller,
  ForbiddenException,
  Get,
  Logger,
  NotFoundException,
  Post,
  Req,
  Res,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CookieOptions, Request, Response } from 'express';

import { authMode, izziConfig } from '../../common/config/auth-mode';
import { AuthService } from '../auth/auth.service';
import { Public } from '../auth/decorators/public.decorator';
import { HANDOFF_TTL_SECONDS, IzziSsoService, IzziUnavailableError } from './izzi-sso.service';

/** Page that swaps the handover cookie for a session. */
const HANDOFF_PAGE = '/izzi';
const LOGIN_EXPIRED = '/login?izzi=expired';
const LOGIN_UNAVAILABLE = '/login?izzi=unavailable';

@ApiTags('Izzi account')
@Controller('auth')
export class IzziSsoController {
  private readonly logger = new Logger(IzziSsoController.name);

  constructor(
    private readonly sso: IzziSsoService,
    private readonly auth: AuthService,
  ) {}

  @Get('mode')
  @Public()
  @ApiOperation({ summary: 'Cách đăng nhập đang dùng' })
  mode() {
    return { mode: authMode() };
  }

  /** The Izzi AI app opens Auto Post by posting a one-time ticket here as a form. */
  @Post('izzi-sso')
  @Public()
  @ApiOperation({ summary: 'Mở Auto Post bằng vé một lần của tài khoản Izzi' })
  async open(@Req() req: Request, @Res() res: Response) {
    this.requireIzziMode();
    const { publicOrigin } = izziConfig();
    const origin = req.headers.origin;
    // An embedded desktop view submits the form with `Origin: null`.
    if (origin && origin !== 'null' && origin !== publicOrigin) throw new ForbiddenException();
    // So does a sandboxed frame on someone else's page. The desktop app navigates by itself
    // (`none`), a page that submits the form for its visitor does not.
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'none' && site !== 'same-origin') throw new ForbiddenException();
    if (!req.is('application/x-www-form-urlencoded')) throw new UnsupportedMediaTypeException();

    res.setHeader('Cache-Control', 'no-store');
    const ticket = typeof req.body?.ticket === 'string' ? req.body.ticket.trim() : '';
    if (!ticket) return res.redirect(303, LOGIN_EXPIRED);

    try {
      const identity = await this.sso.verifyTicket(ticket);
      if (!identity) return res.redirect(303, LOGIN_EXPIRED);
      const session = await this.sso.resolveTenant(identity);
      const cookie = this.handoffCookie();
      res.cookie(cookie.name, this.sso.createHandoff(session), {
        ...cookie.options,
        maxAge: HANDOFF_TTL_SECONDS * 1000,
      });
      return res.redirect(303, HANDOFF_PAGE);
    } catch (err) {
      if (!(err instanceof IzziUnavailableError)) throw err;
      this.logger.error(err.message);
      return res.redirect(303, LOGIN_UNAVAILABLE);
    }
  }

  @Post('izzi-session')
  @Public()
  @ApiOperation({ summary: 'Đổi cookie bàn giao lấy phiên làm việc' })
  async session(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.requireIzziMode();
    const cookie = this.handoffCookie();
    const { userId, workspaceId } = this.sso.consumeHandoff(readCookie(req, cookie.name));
    res.clearCookie(cookie.name, cookie.options);
    res.setHeader('Cache-Control', 'no-store');
    return this.auth.issueWorkspaceSession(userId, workspaceId);
  }

  private requireIzziMode(): void {
    if (authMode() !== 'izzi') throw new NotFoundException();
  }

  private handoffCookie(): { name: string; options: CookieOptions } {
    const secure = izziConfig().publicOrigin.startsWith('https://');
    return {
      name: secure ? '__Host-autopost_sso' : 'autopost_sso',
      options: { httpOnly: true, secure, sameSite: 'strict', path: '/' },
    };
  }
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
