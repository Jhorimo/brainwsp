import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RolesGuard } from '../common/guards/roles.guard';
import { RealtimeModule } from '../realtime/realtime.module';
import { TeamController } from './team.controller';
import { TeamService } from './team.service';

@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [TeamController],
  providers: [TeamService, RolesGuard],
  exports: [TeamService],
})
export class TeamModule {}
