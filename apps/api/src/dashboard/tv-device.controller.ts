import { BadRequestException, Body, Controller, HttpException, Post, Req, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { hashSecret, newCode, newDeviceSecret, RateLimiter, sameSecret, TV_CODE_TTL_MS, tvDeviceSecret } from './tv-device';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Lo que usa el televisor ANTES de estar conectado: pedir un código y preguntar si ya lo
// aprobaron. Es público a propósito (el televisor no tiene usuario); por eso no devuelve
// ningún dato de ninguna empresa y va con límite por dirección.
@ApiTags('Dashboard')
@Controller('tv-devices')
export class TvDeviceController {
  private readonly pairLimit = new RateLimiter(20, 10 * 60_000);
  private readonly pollLimit = new RateLimiter(90, 60_000);

  constructor(private readonly prisma: PrismaService, private readonly jwt: JwtService) {}

  private guard(limiter: RateLimiter, req: Request) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (!limiter.allow(forwarded || req.ip || 'unknown')) throw new HttpException('Demasiados intentos. Espera un momento.', 429);
  }

  private read(body: unknown) {
    const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const deviceId = typeof raw.deviceId === 'string' && UUID.test(raw.deviceId) ? raw.deviceId : null;
    const secret = typeof raw.secret === 'string' && raw.secret.length <= 128 ? raw.secret : null;
    return { deviceId, secret };
  }

  private async freshCode() {
    const now = new Date();
    // Un código vencido deja de ocupar su número.
    await this.prisma.tvDevice.updateMany({ where: { code: { not: null }, codeExpiresAt: { lt: now } }, data: { code: null } });
    const live = await this.prisma.tvDevice.findMany({ where: { code: { not: null } }, select: { code: true } });
    return { code: newCode(new Set(live.map((row) => row.code as string))), codeExpiresAt: new Date(now.getTime() + TV_CODE_TTL_MS) };
  }

  // Pide un código. Con `deviceId` + `secret` de un pedido anterior renueva el mismo aparato
  // (el código vence a los 2 minutos y la pantalla pide otro sola) en vez de crear filas nuevas.
  @Post('pair')
  async pair(@Req() req: Request, @Body() body: unknown) {
    this.guard(this.pairLimit, req);
    const { deviceId, secret } = this.read(body);
    await this.prisma.tvDevice.deleteMany({ where: { status: 'PENDING', createdAt: { lt: new Date(Date.now() - 24 * 3600_000) } } });

    const existing = deviceId && secret
      ? await this.prisma.tvDevice.findFirst({ where: { id: deviceId, status: 'PENDING' }, select: { id: true, secretHash: true } })
      : null;
    const fresh = await this.freshCode();
    const expiresInSeconds = Math.round(TV_CODE_TTL_MS / 1000);
    if (existing && secret && sameSecret(secret, existing.secretHash)) {
      await this.prisma.tvDevice.update({ where: { id: existing.id }, data: fresh });
      return { deviceId: existing.id, code: fresh.code, expiresInSeconds };
    }
    const newSecret = newDeviceSecret();
    const device = await this.prisma.tvDevice.create({
      data: { ...fresh, secretHash: hashSecret(newSecret), userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null },
      select: { id: true },
    });
    return { deviceId: device.id, secret: newSecret, code: fresh.code, expiresInSeconds };
  }

  // El televisor pregunta cada pocos segundos. Al aprobarlo recibe su credencial, que solo
  // abre el tablero de la empresa que lo aprobó.
  @Post('poll')
  async poll(@Req() req: Request, @Body() body: unknown) {
    this.guard(this.pollLimit, req);
    const { deviceId, secret } = this.read(body);
    if (!deviceId || !secret) throw new BadRequestException('Faltan datos del televisor');
    const device = await this.prisma.tvDevice.findUnique({
      where: { id: deviceId },
      select: { id: true, secretHash: true, status: true, companyId: true, expiresAt: true, code: true, codeExpiresAt: true },
    });
    if (!device || !sameSecret(secret, device.secretHash)) throw new UnauthorizedException('Televisor desconocido');
    const now = Date.now();
    if (device.status === 'PENDING') {
      return { status: 'pending', codeValid: Boolean(device.code && device.codeExpiresAt && device.codeExpiresAt.getTime() > now) };
    }
    if (device.status === 'ACTIVE' && device.companyId && device.expiresAt && device.expiresAt.getTime() > now) {
      const seconds = Math.max(60, Math.floor((device.expiresAt.getTime() - now) / 1000));
      const token = await this.jwt.signAsync({ sub: device.id, companyId: device.companyId, kind: 'tv' }, { secret: tvDeviceSecret(), expiresIn: seconds });
      return { status: 'approved', token };
    }
    return { status: 'revoked' };
  }
}
