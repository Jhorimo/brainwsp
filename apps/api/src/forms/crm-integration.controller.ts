import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CrmSignatureGuard } from './crm-signature.guard';
import { FormsService } from './forms.service';

@ApiTags('Forms')
@UseGuards(CrmSignatureGuard)
@Controller('integrations/crm/:connection')
export class CrmIntegrationController {
  constructor(private readonly service: FormsService) {}

  @Get('users')
  users(@Param('connection') connection: string) {
    return this.service.usersForCrm(connection);
  }
}
