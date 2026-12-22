import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, StreamableFile, UnprocessableEntityException } from '@nestjs/common';
import { DocumentCategory, WorkflowStage } from '@prisma/client';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Response } from 'express';
import type { AuthenticatedUser } from '../common/auth';
import { PrismaService } from '../prisma.service';
import type { UploadDocumentDto } from './drivers.dto';
import { hasRole } from './workflow';

const MIME_EXTENSIONS: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'video/mp4': ['.mp4'],
};

const EXTENSION_MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4',
};

function validateSignature(mime: string, buffer: Buffer): boolean {
  if (mime === 'application/pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (mime === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/webp') return buffer.length > 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (mime === 'video/mp4') return buffer.length > 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  return false;
}

function safeOriginalName(input: string): string {
  // Multer/Busboy decodes legacy multipart filename bytes as Latin-1; browsers send UTF-8 bytes.
  const utf8Name = Buffer.from(input, 'latin1').toString('utf8');
  const decoded = utf8Name !== input && Buffer.from(utf8Name, 'utf8').toString('latin1') === input
    ? utf8Name
    : input;
  const name = decoded.split(/[\\/]/).pop() || 'document';
  return name.replace(/[\u0000-\u001f\u007f";]/g, '_').slice(0, 180) || 'document';
}

function encodedName(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
}

@Injectable()
export class DocumentsService {
  private readonly baseDir = resolve(process.env.FILE_STORAGE_DIR || 'private-files');
  private readonly liaraBucket = process.env.LIARA_BUCKET_NAME;
  private readonly liaraClient = this.createLiaraClient();
  // Kept only to read objects uploaded before the migration to Liara.
  private readonly storageUrl = process.env.SUPABASE_URL?.replace(/\/$/, '');
  private readonly storageBucket = process.env.SUPABASE_STORAGE_BUCKET;
  private readonly storageSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;

  constructor(private readonly prisma: PrismaService) {}

  private createLiaraClient(): S3Client | undefined {
    const endpoint = process.env.LIARA_ENDPOINT;
    const accessKey = process.env.LIARA_ACCESS_KEY;
    const secretKey = process.env.LIARA_SECRET_KEY;
    if (!endpoint || !accessKey || !secretKey || !process.env.LIARA_BUCKET_NAME) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error('LIARA_ENDPOINT must be a valid HTTPS URL');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('LIARA_ENDPOINT must be an HTTPS URL without credentials, query, or fragment');
    }
    return new S3Client({
      region: 'default',
      endpoint: parsed.toString().replace(/\/$/, ''),
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    });
  }

  async upload(driverId: string, input: UploadDocumentDto, file: Express.Multer.File, actor: AuthenticatedUser, purchaseId?: string) {
    const isInstallmentReceipt = input.category === DocumentCategory.INSTALLMENT_RECEIPT;
    if (isInstallmentReceipt) {
      if (!input.installmentId) throw new BadRequestException('برای رسید، قسط را مشخص کنید.');
      if (!hasRole(actor, 'LEGAL_FINANCE') && !hasRole(actor, 'SUPER_ADMIN')) {
        throw new ForbiddenException('برای بارگذاری رسید قسط دسترسی ندارید.');
      }
    } else if (input.installmentId) {
      throw new BadRequestException('شناسهٔ قسط فقط برای رسید پرداخت معتبر است.');
    }
    const driver = await this.prisma.driver.findUnique({ where: { id: driverId }, select: { id: true, archivedAt: true, currentStage: true, purchases: { where: { deletedAt: null, ...(purchaseId ? { id: purchaseId } : { sequence: 1 }) }, select: { id: true, currentStage: true } } } });
    if (!driver) throw new NotFoundException('پرونده پیدا نشد.');
    if (driver.archivedAt) throw new BadRequestException('پرونده آرشیو شده است.');
    const purchase = driver.purchases[0];
    if (!purchase) throw new NotFoundException('خرید این پرونده پیدا نشد.');
    const stage = isInstallmentReceipt ? null : input.stage || purchase.currentStage;
    if (isInstallmentReceipt) {
      const installment = await this.prisma.driverInstallment.findFirst({
        where: { id: input.installmentId, driverId, purchaseId: purchase.id, purchase: { deletedAt: null } },
        select: { id: true },
      });
      if (!installment) throw new NotFoundException('قسط این خرید پیدا نشد.');
    } else {
      this.assertUploadAccess(stage!, actor);
    }
    if (!file?.buffer?.length) throw new BadRequestException('فایل دریافت نشد.');
    const extension = extname(file.originalname).toLowerCase();
    const mime = EXTENSION_MIME[extension] || file.mimetype.toLowerCase();
    const max = input.category === 'SATISFACTION_VIDEO' ? Number(process.env.MAX_VIDEO_BYTES || 157286400) : Number(process.env.MAX_DOCUMENT_BYTES || 20971520);
    if (isInstallmentReceipt && mime === 'video/mp4') throw new UnprocessableEntityException('برای رسید قسط فقط PDF یا تصویر مجاز است.');
    if (!MIME_EXTENSIONS[mime]?.includes(extension)) throw new UnprocessableEntityException('فقط PDF، JPG، PNG یا MP4 مجاز است.');
    if (file.size > max) throw new UnprocessableEntityException('حجم فایل از حد مجاز بیشتر است.');
    if (!validateSignature(mime, file.buffer)) throw new UnprocessableEntityException('محتوای فایل با نوع اعلام‌شده سازگار نیست.');
    if (input.category === DocumentCategory.CUSTOM && !input.customTitle?.trim()) throw new BadRequestException('برای مدرک متفرقه عنوان وارد کنید.');
    if (input.category !== DocumentCategory.CUSTOM && !isInstallmentReceipt) {
      const existing = await this.prisma.driverDocument.findFirst({
        where: { driverId, purchaseId: purchase.id, category: input.category, deletedAt: null, OR: [{ stage }, { stage: null }] },
        select: { id: true },
      });
      if (existing) throw new ConflictException('این مدرک برای همین مرحله قبلاً بارگذاری شده است؛ برای جایگزینی، نسخهٔ فعلی را از پرونده حذف کنید.');
    }
    const liaraStorage = Boolean(this.liaraClient && this.liaraBucket);
    if (process.env.NODE_ENV === 'production' && !liaraStorage) {
      throw new UnprocessableEntityException('File storage is not configured for this deployment.');
    }
    const storageKey = liaraStorage ? `liara/${driverId}/${randomUUID()}` : randomUUID();
    const folder = resolve(this.baseDir, driverId);
    const target = resolve(folder, storageKey);
    const rel = relative(folder, target);
    if (rel.startsWith('..' + sep) || rel === '..') throw new BadRequestException('مسیر فایل معتبر نیست.');
    const originalName = safeOriginalName(file.originalname);
    if (liaraStorage) {
      await this.liaraClient!.send(new PutObjectCommand({
        Bucket: this.liaraBucket!, Key: storageKey, Body: file.buffer,
        ContentType: mime, ContentLength: file.size,
      }));
    }
    else {
      await mkdir(folder, { recursive: true });
      await writeFile(target, file.buffer, { flag: 'wx', mode: 0o600 });
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const document = await tx.driverDocument.create({
          data: {
            driverId,
            purchaseId: purchase.id,
            installmentId: isInstallmentReceipt ? input.installmentId : null,
            category: input.category,
            stage,
            customTitle: input.category === DocumentCategory.CUSTOM ? input.customTitle!.trim() : null,
            originalName,
            storageKey,
            mimeType: mime,
            sizeBytes: file.size,
            uploadedById: actor.id,
          },
        });
        await tx.auditEvent.create({
          data: {
            driverId,
            purchaseId: purchase.id,
            actorId: actor.id,
            eventType: isInstallmentReceipt ? 'INSTALLMENT_RECEIPT_UPLOADED' : 'DOCUMENT_UPLOADED',
            details: { documentId: document.id, category: input.category, title: document.customTitle, sizeBytes: file.size },
          },
        });
        return document;
      });
    } catch (error) {
      if (liaraStorage) await this.liaraClient!.send(new DeleteObjectCommand({ Bucket: this.liaraBucket!, Key: storageKey })).catch(() => undefined);
      else await unlink(target).catch(() => undefined);
      throw error;
    }
  }

  async download(driverId: string, documentId: string, actor: AuthenticatedUser, response: Response, purchaseId?: string) {
    const doc = await this.prisma.driverDocument.findFirst({ where: { id: documentId, driverId, deletedAt: null, ...(purchaseId ? { purchaseId, purchase: { deletedAt: null } } : {}) } });
    if (!doc) throw new NotFoundException('فایل پیدا نشد.');
    if (doc.category === DocumentCategory.INSTALLMENT_RECEIPT && !hasRole(actor, 'LEGAL_FINANCE') && !hasRole(actor, 'SUPER_ADMIN')) {
      throw new ForbiddenException('برای دانلود رسید قسط دسترسی ندارید.');
    }
    const isLiaraObject = doc.storageKey.startsWith('liara/');
    const isLegacySupabaseObject = doc.storageKey.includes('/') && !isLiaraObject;
    if (isLiaraObject || (isLegacySupabaseObject && this.storageUrl && this.storageBucket && this.storageSecret)) {
      await this.prisma.auditEvent.create({ data: { driverId, actorId: actor.id, eventType: 'DOCUMENT_DOWNLOADED', details: { documentId: doc.id, category: doc.category } } });
      response.setHeader('Content-Type', doc.mimeType);
      response.setHeader('Content-Length', String(doc.sizeBytes));
      response.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodedName(doc.originalName));
      response.setHeader('X-Content-Type-Options', 'nosniff');
      if (isLiaraObject) {
        if (!this.liaraClient || !this.liaraBucket) throw new UnprocessableEntityException('Liara file storage is not configured.');
        const stored = await this.liaraClient.send(new GetObjectCommand({ Bucket: this.liaraBucket, Key: doc.storageKey }));
        if (!stored.Body) throw new NotFoundException('Stored file not found.');
        return new StreamableFile(Readable.fromWeb(stored.Body.transformToWebStream() as unknown as import('node:stream/web').ReadableStream));
      }
      const stored = await this.storageRequest(doc.storageKey);
      if (!stored.body) throw new NotFoundException('Stored file not found.');
      return new StreamableFile(Readable.fromWeb(stored.body as import('node:stream/web').ReadableStream));
    }
    const folder = resolve(this.baseDir, driverId);
    const filePath = resolve(folder, doc.storageKey);
    const rel = relative(folder, filePath);
    if (rel.startsWith('..' + sep) || rel === '..') throw new NotFoundException('فایل پیدا نشد.');
    const metadata = await stat(filePath).catch(() => null);
    if (!metadata?.isFile()) throw new NotFoundException('فایل روی فضای ذخیره‌سازی موجود نیست.');
    await this.prisma.auditEvent.create({ data: { driverId, actorId: actor.id, eventType: 'DOCUMENT_DOWNLOADED', details: { documentId: doc.id, category: doc.category } } });
    response.setHeader('Content-Type', doc.mimeType);
    response.setHeader('Content-Length', String(doc.sizeBytes));
    response.setHeader('Content-Disposition', 'attachment; filename*=UTF-8\'\'' + encodedName(doc.originalName));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(createReadStream(filePath));
  }

  private async storageRequest(storageKey: string, init: RequestInit = {}) {
    if (!this.storageUrl || !this.storageBucket || !this.storageSecret) throw new Error('Remote file storage is not configured');
    const path = storageKey.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(`${this.storageUrl}/storage/v1/object/${encodeURIComponent(this.storageBucket)}/${path}`, {
      ...init,
      headers: { apikey: this.storageSecret, Authorization: `Bearer ${this.storageSecret}`, ...init.headers },
    });
    if (!response.ok) throw new Error(`Remote file storage returned ${response.status}`);
    return response;
  }

  async remove(driverId: string, documentId: string, actor: AuthenticatedUser, purchaseId?: string) {
    const document = await this.prisma.driverDocument.findFirst({
      where: { id: documentId, driverId, deletedAt: null, ...(purchaseId ? { purchaseId, purchase: { deletedAt: null } } : {}) },
      select: { id: true, category: true, customTitle: true, originalName: true },
    });
    if (!document) throw new NotFoundException('Ù…Ø¯Ø±Ú© Ù¾ÛŒØ¯Ø§ Ù†Ø´Ø¯.');

    if (document.category === DocumentCategory.INSTALLMENT_RECEIPT && !hasRole(actor, 'LEGAL_FINANCE') && !hasRole(actor, 'SUPER_ADMIN')) {
      throw new ForbiddenException('برای حذف رسید قسط دسترسی ندارید.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.driverDocument.update({ where: { id: document.id }, data: { deletedAt: new Date() } });
      await tx.auditEvent.create({
        data: {
          driverId,
          actorId: actor.id,
          eventType: 'DOCUMENT_DELETED',
          details: { documentId: document.id, category: document.category, title: document.customTitle, originalName: document.originalName },
        },
      });
    });
    return { success: true };
  }

  private assertUploadAccess(stage: WorkflowStage, actor: AuthenticatedUser) {
    if (actor.roles.includes('SUPER_ADMIN')) return;
    const legalStages: WorkflowStage[] = ['PROFORMA_PAYMENT_RESERVATION', 'CONTRACT_CHEQUE', 'DELIVERY_FINAL_DOCS'];
    const allowed = stage === 'CREDIT_REVIEW' ? hasRole(actor, 'CREDIT_APPROVER')
      : legalStages.includes(stage) ? hasRole(actor, 'SALES_OPERATIONS') || hasRole(actor, 'LEGAL_FINANCE')
      : hasRole(actor, 'SALES_OPERATIONS');
    if (!allowed) throw new ForbiddenException('برای بارگذاری مدرک دسترسی ندارید.');
  }
}
