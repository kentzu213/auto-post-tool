import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { IzziSsoController } from './izzi-sso.controller';
import { IzziSsoService } from './izzi-sso.service';

@Module({
  imports: [AuthModule, PrismaModule, JwtModule.register({})],
  controllers: [IzziSsoController],
  providers: [IzziSsoService],
})
export class IzziSsoModule {}
