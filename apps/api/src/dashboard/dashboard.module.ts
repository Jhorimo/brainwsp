import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ModuleAccessGuard } from '../common/guards/module-access.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { DashboardController } from './dashboard.controller';
import { TvAccessGuard } from './tv-access.guard';
import { TvController } from './tv.controller';
import { TvDeviceController } from './tv-device.controller';

@Module({ imports: [AuthModule], controllers: [DashboardController, TvController, TvDeviceController], providers: [ModuleAccessGuard, RolesGuard, TvAccessGuard] })
export class DashboardModule {}
