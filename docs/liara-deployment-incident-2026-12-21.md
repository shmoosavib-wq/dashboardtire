# سابقهٔ خطای استقرار در Liara

## رخداد ۲۱ دسامبر ۲۰۲۶

در فرایند ساخت برنامه، مرحلهٔ تولید Prisma Client با این خطا متوقف شد:

```text
/bin/bash: line 1: prisma: command not found
npm run prisma:generate failed with exit code 127
workspace: bnpl-sales-api
```

این خطا نشان می‌داد Prisma CLI در محیط workspace مربوط به API در دسترس نبوده است. در آن زمان اسکریپت `liara_pre_build.sh` نصب وابستگی‌ها را به نصب خودکار Liara واگذار می‌کرد؛ نصب خودکار، باینری محلی Prisma را برای اسکریپت `prisma:generate` فراهم نکرده بود. لاگ، نبودن CLI را ثابت می‌کند؛ علت داخلی دقیق رفتار نصب Liara از روی لاگ به‌تنهایی قابل اثبات نیست.

## اصلاح ثبت‌شده

در commit `5e2a88f` اسکریپت `liara_pre_build.sh` به اجرای زیر تغییر کرد تا وابستگی‌های workspace، از جمله ابزارهای build و Prisma، پیش از build نصب شوند:

```sh
npm ci --include=dev
```

اسکریپت build اصلی در ریشه، `npm run db:generate` را اجرا می‌کند و سپس API و وب را می‌سازد. Prisma در `api` یک وابستگی توسعه‌ای است؛ بنابراین نصب production-only برای مرحلهٔ build کافی نیست.

## چک‌لیست پیشگیری و عیب‌یابی

- `liara_pre_build.sh` باید از ریشهٔ مخزن `npm ci --include=dev` را اجرا کند. این مرحله را به نصب ضمنی Liara واگذار نکنید و آن را به `npm ci --omit=dev` تغییر ندهید.
- `package-lock.json` و تنظیم workspaceهای ریشه را همراه تغییر وابستگی‌ها نگه دارید؛ از نصب جداگانه یا نسخهٔ سراسری Prisma استفاده نکنید.
- پیش از push، در محیط محلی `npm run test:unit` و `npm run build` را اجرا کنید. build باید تولید Prisma Client و ساخت هر دو workspace را با موفقیت تمام کند.
- اگر دوباره `prisma: command not found` یا exit code `127` دیده شد، لاگ مرحلهٔ install و سپس `liara_pre_build.sh` را بررسی کنید. صرفاً restart یا redeploy بدون اصلاح/تأیید نصب workspace احتمالاً همان خطا را تکرار می‌کند.
- موفقیت push را معادل انتشار موفق ندانید. در Liara باید اجرای build جدید و نتیجهٔ نهایی استقرار در لاگ/تاریخچه تأیید شود؛ بعد از آن health endpoint برنامه بررسی شود.

## محدودیت سابقه

این یادداشت بر اساس لاگ build و تغییر کد ثبت‌شده است. به تنظیمات داخلی Liara یا علت دقیق رفتار نصب خودکار دسترسی نداشتیم؛ پس علت قطعی فراتر از نبودن Prisma CLI در workspace ادعا نمی‌شود.
