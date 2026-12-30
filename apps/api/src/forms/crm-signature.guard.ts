import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { decryptApiSecret } from '../common/utils/secret';
import { PrismaService } from '../prisma/prisma.service';
import { verifyCrmRequest } from './crm-signature';

// Peticiones del servidor del CRM, firmadas con el secreto de su conexión. Solo para rutas sin
// cuerpo. No usa ApiCredentialGuard: esa llave es de una empresa para enviar mensajes, y esta
// solo debe servir para una conexión con el CRM.
@Injectable()
export class CrmSignatureGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const connection = await this.prisma.crmConnection.findFirst({ where: { id: String(request.params.connection), active: true }, select: { secretEncrypted: true } });
    const timestamp = String(request.headers['x-timestamp'] ?? '');
    const signature = String(request.headers['x-firma'] ?? '');
    if (!connection || !verifyCrmRequest(decryptApiSecret(connection.secretEncrypted), timestamp, signature)) throw new UnauthorizedException('No autorizado');
    return true;
  }
}
