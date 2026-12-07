import { Module } from '@nestjs/common';
import { ArmaghanSmsClient } from './sms-provider.service';
import { SmsReminderWorker } from './sms-reminder.worker';

@Module({ providers: [ArmaghanSmsClient, SmsReminderWorker] })
export class SmsRemindersModule {}
