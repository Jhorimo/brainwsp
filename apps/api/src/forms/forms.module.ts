import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CrmClientService } from './crm-client.service';
import { CrmIntegrationController } from './crm-integration.controller';
import { CrmSignatureGuard } from './crm-signature.guard';
import { FormsController } from './forms.controller';
import { FormsService } from './forms.service';

@Module({
  imports: [AuthModule],
  controllers: [FormsController, CrmIntegrationController],
  providers: [FormsService, CrmClientService, CrmSignatureGuard],
})
export class FormsModule {}
