import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ModuleAccessGuard } from '../common/guards/module-access.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { DashboardController } from './dashboard.controller';
import { TvController } from './tv.controller';

@Module({ imports: [AuthModule], controllers: [DashboardController, TvController], providers: [ModuleAccessGuard, RolesGuard] })
export class DashboardModule {}
