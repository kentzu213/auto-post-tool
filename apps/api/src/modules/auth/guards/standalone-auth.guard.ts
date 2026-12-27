import { CanActivate, ForbiddenException, Injectable } from '@nestjs/common';

import { authMode } from '../../../common/config/auth-mode';

/** Closes Auto Post's own registration and logins while it runs on Izzi accounts. */
@Injectable()
export class StandaloneAuthGuard implements CanActivate {
  canActivate(): boolean {
    if (authMode() === 'izzi') {
      throw new ForbiddenException(
        'Auto Post dùng tài khoản Izzi. Hãy mở Auto Post từ ứng dụng Izzi AI.',
      );
    }
    return true;
  }
}
