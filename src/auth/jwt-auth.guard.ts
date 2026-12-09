import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { User } from '../users/user.schema';
import { AuthUser, IS_PUBLIC } from './auth.decorators';

/** Global guard: every route needs `Authorization: Bearer <token>` unless marked @Public(). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    @InjectModel(User.name) private readonly users: Model<User>
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; user?: AuthUser }>();
    const [type, token] = (req.headers.authorization ?? '').split(' ');
    if (type !== 'Bearer' || !token) throw new UnauthorizedException('Please log in.');
    let payload: AuthUser;
    try {
      payload = await this.jwt.verifyAsync<AuthUser>(token, { algorithms: ['HS256'] });
    } catch {
      throw new UnauthorizedException('Your session has expired. Please log in again.');
    }
    // A token outlives a deleted account and a password change, so check both. Tokens from before `v` count as version 0.
    const u = await this.users.findById(payload.sub, { tokenVersion: 1 }).lean().catch(() => null);
    if (!u) throw new UnauthorizedException('Your account no longer exists.');
    if ((u.tokenVersion ?? 0) !== (payload.v ?? 0)) throw new UnauthorizedException('Your password was changed. Please log in again.');
    req.user = payload;
    return true;
  }
}
