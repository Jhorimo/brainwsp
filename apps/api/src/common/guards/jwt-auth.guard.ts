import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtUser } from '../types/jwt-user';
import { isActiveUser } from '../utils/active-user';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user?: JwtUser }>();
    const header = request.headers.authorization;
    // <img>/<video>/<audio> tags can't send an Authorization header, so media
    // URLs fall back to a `?token=` query param carrying the same JWT.
    const token = header?.startsWith('Bearer ') ? header.slice(7) : (request.query.token as string | undefined);
    if (!token) throw new UnauthorizedException('Token requerido');

    let user: JwtUser;
    try {
      user = await this.jwtService.verifyAsync<JwtUser>(token, {
        secret: process.env.JWT_SECRET || 'development-only-secret-change-me',
      });
    } catch {
      throw new UnauthorizedException('Token inválido o vencido');
    }
    if (!(await isActiveUser(this.prisma, user.sub))) throw new UnauthorizedException('Usuario desactivado');
    request.user = user;
    return true;
  }
}
