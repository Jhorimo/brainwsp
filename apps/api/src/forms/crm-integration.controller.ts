import { Body, Controller, HttpCode, HttpException, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RateLimiter } from '../dashboard/tv-device';
import { CrmSignatureGuard } from './crm-signature.guard';
import { CheckUserDto } from './forms.dto';
import { FormsService } from './forms.service';

@ApiTags('Forms')
@UseGuards(CrmSignatureGuard)
@Controller('integrations/crm/:connection')
export class CrmIntegrationController {
  // Va después de la firma: solo cuenta lo que pide el propio CRM.
  private readonly limit = new RateLimiter(30, 60_000);

  constructor(private readonly service: FormsService) {}

  @Post('check-user')
  @HttpCode(200)
  checkUser(@Param('connection') connection: string, @Body() dto: CheckUserDto) {
    if (!this.limit.allow(connection)) throw new HttpException('Demasiadas consultas seguidas. Espera un momento.', HttpStatus.TOO_MANY_REQUESTS);
    return this.service.checkUser(connection, dto.correo, dto.habilitar === true);
  }
}
