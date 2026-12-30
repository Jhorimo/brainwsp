import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { join } from 'node:path';
import { AuthModule } from './auth/auth.module';
import { AdminModule } from './admin/admin.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { ApiCredentialsModule } from './api-credentials/api-credentials.module';
import { AutomationsModule } from './automations/automations.module';
import { BillingModule } from './billing/billing.module';
import { CalendarModule } from './calendar/calendar.module';
import { CommonModule } from './common/common.module';
import { ConversationsModule } from './conversations/conversations.module';
import { CrmModule } from './crm/crm.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { FeedbackModule } from './feedback/feedback.module';
import { FormsModule } from './forms/forms.module';
import { HealthModule } from './health/health.module';
import { IncidentsModule } from './incidents/incidents.module';
import { InstancesModule } from './instances/instances.module';
import { MediaModule } from './media/media.module';
import { MessagesModule } from './messages/messages.module';
import { PrismaModule } from './prisma/prisma.module';
import { QueueModule } from './queue/queue.module';
import { QuickRepliesModule } from './quick-replies/quick-replies.module';
import { RealtimeModule } from './realtime/realtime.module';
import { StickersModule } from './stickers/stickers.module';
import { StorageModule } from './storage/storage.module';
import { SystemSettingsModule } from './system-settings/system-settings.module';
import { TeamModule } from './team/team.module';
import { UserDeviceModule } from './user-device/user-device.module';
import { WidgetModule } from './widget/widget.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Works both with `nest start` (src) and compiled `dist` output.
      // Docker injects env vars directly, so a missing file is harmless there.
      envFilePath: [join(__dirname, '../../../.env'), '.env'],
    }),
    // Habilita @Cron(...) — usado por SystemSettingsService para la purga diaria de
    // media vieja (ver system-settings.service.ts#purgeOldMedia).
    ScheduleModule.forRoot(),
    PrismaModule,
    CommonModule,
    QueueModule,
    StorageModule,
    AuthModule,
    ApiCredentialsModule,
    InstancesModule,
    MessagesModule,
    UserDeviceModule,
    ConversationsModule,
    RealtimeModule,
    MediaModule,
    TeamModule,
    CrmModule,
    FormsModule,
    DashboardModule,
    FeedbackModule,
    IncidentsModule,
    StickersModule,
    QuickRepliesModule,
    CalendarModule,
    AutomationsModule,
    BillingModule,
    AdminModule,
    AnnouncementsModule,
    SystemSettingsModule,
    HealthModule,
    WidgetModule,
  ],
})
export class AppModule {}
