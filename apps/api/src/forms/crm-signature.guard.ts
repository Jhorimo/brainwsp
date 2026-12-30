import { CanActivate, ExecutionContext, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { decryptApiSecret } from '../common/utils/secret';
import { PrismaService } from '../prisma/prisma.service';
import { verifyCrmRequest } from './crm-signature';

// Peticiones del servidor del CRM, firmadas con el secreto de su conexión sobre el cuerpo tal como
// llegó (`rawBody`, ver main.ts). No usa ApiCredentialGuard: esa llave es de una empresa para
// enviar mensajes, y esta solo debe servir para una conexión con el CRM.
@Injectable()
export class CrmSignatureGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { rawBody?: Buffer }>();
    const connection = await this.prisma.crmConnection.findFirst({ where: { id: String(request.params.connection), active: true }, select: { secretEncrypted: true } });
    if (!connection) throw new NotFoundException('Conexión no disponible');
    const timestamp = String(request.headers['x-timestamp'] ?? '');
    const signature = String(request.headers['x-firma'] ?? '');
    if (!verifyCrmRequest(decryptApiSecret(connection.secretEncrypted), timestamp, signature, request.rawBody)) throw new UnauthorizedException('No autorizado');
    return true;
  }
}
