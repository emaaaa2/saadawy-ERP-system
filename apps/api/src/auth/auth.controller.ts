import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { parse } from '../common/validation';
import { AppRequest, AuthUser } from './auth.types';
import { AuthService } from './auth.service';
import { AllowWhilePasswordChange, auditCtx, CurrentUser, Public } from './decorators';
import { passwordSchema } from './password';
import { SessionService, toMe } from './session.service';

const loginSchema = z.object({
  username: z.string().trim().min(1, 'أدخل اسم المستخدم').max(50),
  password: z.string().max(128).default(''), // empty works only for an account with no password
});

const changePasswordSchema = z.object({
  currentPassword: z.string().max(128).default(''),
  newPassword: passwordSchema,
});

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const { username, password } = parse(loginSchema, body);
    const token = await this.auth.login(username, password, req.ip, req.header('user-agent'));
    this.sessions.setCookies(res, token);
    const user = (await this.sessions.resolve(token))!;
    return toMe(user, this.sessions.csrfFor(token));
  }

  /** Sign-in without the page on the owner's own computer (AUTO_LOGIN_USER); 204 = show the sign-in page. */
  @Public()
  @Post('auto')
  async auto(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const token = await this.auth.autoLogin(req.header('host'), req.ip, req.header('user-agent'));
    if (!token) {
      res.status(204);
      return;
    }
    this.sessions.setCookies(res, token);
    const user = (await this.sessions.resolve(token))!;
    return toMe(user, this.sessions.csrfFor(token));
  }

  @AllowWhilePasswordChange()
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    await this.sessions.revoke(user.sessionId, user.id);
    await this.audit.recordStandalone(auditCtx(req), { action: 'auth.logout', entityType: 'UserSession', entityId: user.sessionId });
    this.sessions.clearCookies(res);
    return { ok: true };
  }

  @AllowWhilePasswordChange()
  @Get('me')
  me(@CurrentUser() user: AuthUser, @Req() req: AppRequest) {
    return toMe(user, this.sessions.csrfFor(req.sessionToken!));
  }

  @AllowWhilePasswordChange()
  @Post('change-password')
  @HttpCode(200)
  async changePassword(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    const { currentPassword, newPassword } = parse(changePasswordSchema, body);
    await this.auth.changePassword(user.id, user.sessionId, currentPassword, newPassword, req.ip);
    return { ok: true };
  }
}
