import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SmsReminderStatus, SmsReminderType } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { ArmaghanSmsClient } from './sms-provider.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_INTERVAL_MS = 15 * 60 * 1000;
const tehranDate = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Tehran',
});
const jalaliDate = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Tehran',
});
const persianNumber = new Intl.NumberFormat('fa-IR');

function dateKey(date: Date): string {
  const parts = tehranDate.formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function shiftDateKey(key: string, days: number): string {
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

function dateRange(key: string) {
  const from = new Date(`${key}T00:00:00.000Z`);
  return { gte: from, lt: new Date(from.getTime() + DAY_MS) };
}

function reminderText(type: SmsReminderType, driverName: string, installment?: { number: number; amount: bigint; dueAt: Date }) {
  if (type === SmsReminderType.INTENT_FOLLOW_UP) {
    return `سلام ${driverName} عزیز، چند روزی از اعلام تمایل شما برای خریدتان از صبابار گذشته. درصورتی که همچنان قصد دارید خرید خود را کامل کنید با تیم پشتیبانی در ارتباط باشید\n09962859680`;
  }
  if (!installment) throw new Error('SMS_INSTALLMENT_MISSING');
  const amount = persianNumber.format(installment.amount);
  const dueDate = jalaliDate.format(installment.dueAt);
  return `سلام ${driverName} عزیز، قسط ${persianNumber.format(installment.number)} به مبلغ ${amount} تومان در تاریخ ${dueDate} سررسید می‌شود. لطفاً برای پرداخت به موقع قسط خود برنامه‌ریزی نمایید. پیشاپیش از همکاری شما کمال تشکر را داریم\nصبابار`;
}

@Injectable()
export class SmsReminderWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SmsReminderWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly sms: ArmaghanSmsClient) {}

  onModuleInit() {
    if (process.env.SMS_REMINDERS_ENABLED !== 'true') return;
    this.timer = setInterval(() => void this.runSafely(), REMINDER_INTERVAL_MS);
    this.timer.unref();
    void this.runSafely();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async runSafely() {
    if (this.running || process.env.SMS_REMINDERS_ENABLED !== 'true') return;
    this.running = true;
    try {
      if (!this.sms.isConfigured()) {
        this.logger.warn('SMS reminders are enabled but provider configuration is incomplete.');
        return;
      }
      await this.enqueueReminders();
      await this.sendPendingReminders();
    } catch {
      this.logger.error('SMS reminder cycle failed; details were omitted to protect provider credentials and customer data.');
    } finally {
      this.running = false;
    }
  }

  private async enqueueReminders() {
    const now = new Date();
    const threeDaysAgo = new Date(now.getTime() - 3 * DAY_MS);
    const prospects = await this.prisma.driver.findMany({
      where: { currentStage: 'NEED_DECLARED', archivedAt: null, createdAt: { lte: threeDaysAgo } },
      select: { id: true },
    });
    if (prospects.length) {
      await this.prisma.smsReminderDelivery.createMany({
        data: prospects.map(({ id }) => ({
          dedupeKey: `intent:${id}`,
          type: SmsReminderType.INTENT_FOLLOW_UP,
          driverId: id,
        })),
        skipDuplicates: true,
      });
    }

    const installmentDay = shiftDateKey(dateKey(now), 5);
    const installments = await this.prisma.driverInstallment.findMany({
      where: { paidAt: null, dueAt: dateRange(installmentDay), purchase: { deletedAt: null } },
      select: { id: true, driverId: true },
    });
    if (installments.length) {
      await this.prisma.smsReminderDelivery.createMany({
        data: installments.map((installment) => ({
          dedupeKey: `installment:${installment.id}`,
          type: SmsReminderType.INSTALLMENT_DUE,
          driverId: installment.driverId,
          installmentId: installment.id,
        })),
        skipDuplicates: true,
      });
    }

    // A worker restart during a provider call has an ambiguous outcome. Do not resend automatically.
    await this.prisma.smsReminderDelivery.updateMany({
      where: { status: SmsReminderStatus.SENDING, claimedAt: { lt: new Date(now.getTime() - 5 * 60 * 1000) } },
      data: { status: SmsReminderStatus.FAILED, lastErrorCode: 'SMS_RESULT_UNKNOWN', claimedAt: null },
    });
  }

  private async sendPendingReminders() {
    const pending = await this.prisma.smsReminderDelivery.findMany({
      where: { status: SmsReminderStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: 100,
      include: {
        driver: { select: { fullName: true, mobile: true, currentStage: true, archivedAt: true } },
        installment: { include: { purchase: { select: { deletedAt: true } } } },
      },
    });

    for (const reminder of pending) {
      const claim = await this.prisma.smsReminderDelivery.updateMany({
        where: { id: reminder.id, status: SmsReminderStatus.PENDING },
        data: { status: SmsReminderStatus.SENDING, claimedAt: new Date(), attempts: { increment: 1 } },
      });
      if (!claim.count) continue;

      const eligible = reminder.type === SmsReminderType.INTENT_FOLLOW_UP
        ? reminder.driver.currentStage === 'NEED_DECLARED' && reminder.driver.archivedAt === null
        : reminder.installment !== null
          && reminder.installment.purchase.deletedAt === null
          && reminder.installment.paidAt === null
          && reminder.installment.dueAt.getTime() > Date.now();
      if (!eligible || !reminder.driver.mobile) {
        await this.prisma.smsReminderDelivery.update({
          where: { id: reminder.id },
          data: { status: SmsReminderStatus.SKIPPED, lastErrorCode: 'REMINDER_NO_LONGER_ELIGIBLE', claimedAt: null },
        });
        continue;
      }

      try {
        const text = reminderText(reminder.type, reminder.driver.fullName, reminder.installment || undefined);
        await this.sms.send(reminder.driver.mobile, text);
        await this.prisma.smsReminderDelivery.update({
          where: { id: reminder.id },
          data: { status: SmsReminderStatus.SENT, sentAt: new Date(), lastErrorCode: null, claimedAt: null },
        });
        this.logger.log(`SMS reminder sent (${reminder.type}, ${reminder.id}).`);
      } catch (error) {
        const code = error instanceof Error && /^SMS_[A-Z0-9_-]+$/.test(error.message) ? error.message.slice(0, 100) : 'SMS_SEND_FAILED';
        await this.prisma.smsReminderDelivery.update({
          where: { id: reminder.id },
          data: { status: SmsReminderStatus.FAILED, lastErrorCode: code, claimedAt: null },
        });
        this.logger.warn(`SMS reminder failed (${reminder.type}, ${reminder.id}, ${code}).`);
      }
    }
  }
}
