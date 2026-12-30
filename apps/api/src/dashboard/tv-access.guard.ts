import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import type { Request } from 'express';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import type { JwtUser } from '../common/types/jwt-user';
import { isActiveUser } from '../common/utils/active-user';
import { PrismaService } from '../prisma/prisma.service';
import { tvDeviceSecret } from './tv-device';

const ALLOW_TV_DEVICE = 'allowTvDevice';
// Marca lo poco que un televisor conectado con código puede pedir (ver el tablero).
export const AllowTvDevice = () => SetMetadata(ALLOW_TV_DEVICE, true);
export const TV_DEVICE_ROLE = 'TV';
const BOARD_ROLES: UserRole[] = [UserRole.OWNER, UserRole.ADMIN, UserRole.SUPERVISOR];
const SEEN_EVERY_MS = 60_000;

// Guard del tablero: entra un usuario con rol suficiente (o los de @Roles del método) o,
// solo donde está @AllowTvDevice, un televisor aprobado. El televisor se comprueba contra la
// base en cada petición: desconectarlo desde el panel lo corta al instante.
@Injectable()
export class TvAccessGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly prisma: PrismaService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user?: JwtUser }>();
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : (request.query.token as string | undefined);
    if (!token) throw new UnauthorizedException('Token requerido');

    let user: JwtUser | null = null;
    try {
      user = await this.jwt.verifyAsync<JwtUser>(token, { secret: process.env.JWT_SECRET || 'development-only-secret-change-me' });
    } catch { /* no es de un usuario: puede ser de un televisor */ }
    if (user) {
      if (!(await isActiveUser(this.prisma, user.sub))) throw new UnauthorizedException('Usuario desactivado');
      const roles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [context.getHandler(), context.getClass()]) ?? BOARD_ROLES;
      if (!roles.includes(user.role)) throw new ForbiddenException('No tienes permiso para ver el tablero.');
      request.user = user;
      return true;
    }

    const allowDevice = this.reflector.getAllAndOverride<boolean>(ALLOW_TV_DEVICE, [context.getHandler(), context.getClass()]);
    if (!allowDevice) throw new UnauthorizedException('Token inválido o vencido');
    let deviceId: string;
    try {
      deviceId = (await this.jwt.verifyAsync<{ sub: string }>(token, { secret: tvDeviceSecret() })).sub;
    } catch {
      throw new UnauthorizedException('Token inválido o vencido');
    }
    const now = new Date();
    const device = await this.prisma.tvDevice.findFirst({
      where: { id: deviceId, status: 'ACTIVE', expiresAt: { gt: now }, companyId: { not: null } },
      select: { id: true, companyId: true, name: true, lastSeenAt: true },
    });
    if (!device?.companyId) throw new UnauthorizedException('Este televisor ya no está conectado');
    if (!device.lastSeenAt || now.getTime() - device.lastSeenAt.getTime() > SEEN_EVERY_MS) {
      void this.prisma.tvDevice.update({ where: { id: device.id }, data: { lastSeenAt: now } }).catch(() => undefined);
    }
    request.user = { sub: device.id, companyId: device.companyId, email: '', name: device.name || 'Televisor', role: TV_DEVICE_ROLE as unknown as UserRole };
    return true;
  }
}
