import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { AllowWhilePasswordChange, auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { parse, uuid } from '../common/validation';
import { createUserSchema, resetPasswordSchema, updateUserSchema, UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @RequirePermission('users.manage')
  list(@Query('q') q?: string) {
    return this.users.list(q ? z.string().max(50).parse(q) : undefined);
  }

  // Before ':id' so "employee-options" is not taken for an id.
  @Get('employee-options')
  @RequirePermission('users.manage')
  employeeOptions() {
    return this.users.employeeOptions();
  }

  @Get(':id')
  @RequirePermission('users.manage')
  get(@Param('id') id: string) {
    return this.users.get(parse(uuid, id));
  }

  @Post()
  @RequirePermission('users.manage')
  create(@CurrentUser() actor: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.users.create(actor, auditCtx(req), parse(createUserSchema, body));
  }

  @Patch(':id')
  @RequirePermission('users.manage')
  update(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.users.update(actor, auditCtx(req), parse(uuid, id), parse(updateUserSchema, body));
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @RequirePermission('users.manage')
  resetPassword(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.users.resetPassword(actor, auditCtx(req), parse(uuid, id), parse(resetPasswordSchema, body).newPassword);
  }

  @Post(':id/unlock')
  @HttpCode(200)
  @RequirePermission('users.manage')
  unlock(@Param('id') id: string, @Req() req: AppRequest) {
    return this.users.unlock(auditCtx(req), parse(uuid, id));
  }

  @Get(':id/sessions')
  @RequirePermission('users.manage')
  sessions(@Param('id') id: string) {
    return this.users.sessions(parse(uuid, id));
  }

  @Get(':id/login-attempts')
  @RequirePermission('users.manage')
  attempts(@Param('id') id: string) {
    return this.users.loginAttempts(parse(uuid, id));
  }
}

/** Sessions of the signed-in user, and revocation (own sessions, or anyone's with users.manage). */
@Controller('sessions')
export class SessionsController {
  constructor(private readonly users: UsersService) {}

  @AllowWhilePasswordChange()
  @Get('mine')
  async mine(@CurrentUser() user: AuthUser) {
    const rows = await this.users.sessions(user.id);
    return rows.map((s) => ({ ...s, current: s.id === user.sessionId }));
  }

  @Delete(':id')
  revoke(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.users.revokeSession(actor, auditCtx(req), parse(uuid, id));
  }
}
