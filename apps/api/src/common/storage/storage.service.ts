import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import type { Readable } from 'stream';

/**
 * Cloudflare-R2-Anbindung (S3-kompatibel).
 *
 * SICHERHEIT: Zugangsdaten werden ausschließlich aus Umgebungsvariablen gelesen —
 * es gibt KEINE hartcodierten Credentials als Fallback. Fehlen die Variablen,
 * bootet die API weiter, aber Datei-Operationen schlagen mit einer klaren
 * Fehlermeldung fehl (statt mit ungültigen/alten Schlüsseln zu arbeiten).
 * Es werden keine Teile der Zugangsdaten geloggt.
 *
 * Benötigte Variablen: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT,
 * R2_PUBLIC_URL (optional: R2_BUCKET, Standard "filapen-uploads").
 */
@Injectable()
export class StorageService {
  private readonly s3?: S3Client;
  private readonly bucket: string;
  private readonly publicUrl: string;
  private readonly configured: boolean;
  private readonly logger = new Logger(StorageService.name);

  constructor(private config: ConfigService) {
    this.bucket = this.config.get('R2_BUCKET') || 'filapen-uploads';
    this.publicUrl = this.config.get('R2_PUBLIC_URL') || '';

    const accessKeyId = this.config.get<string>('R2_ACCESS_KEY_ID');
    const secretAccessKey = this.config.get<string>('R2_SECRET_ACCESS_KEY');
    const endpoint = this.config.get<string>('R2_ENDPOINT');

    this.configured = Boolean(accessKeyId && secretAccessKey && endpoint && this.publicUrl);

    if (!this.configured) {
      this.logger.warn(
        'R2 ist nicht vollständig konfiguriert (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ENDPOINT / R2_PUBLIC_URL). ' +
          'Datei-Uploads und -Downloads sind deaktiviert, bis diese Umgebungsvariablen gesetzt sind.',
      );
      return;
    }

    // Keine Zugangsdaten (auch nicht teilweise) loggen.
    this.logger.log(`R2 konfiguriert: bucket=${this.bucket}`);
    this.s3 = new S3Client({
      region: 'auto',
      endpoint,
      credentials: { accessKeyId: accessKeyId as string, secretAccessKey: secretAccessKey as string },
    });
  }

  private client(): S3Client {
    if (!this.s3) {
      throw new ServiceUnavailableException(
        'Dateispeicher (R2) ist nicht konfiguriert. Bitte R2-Umgebungsvariablen setzen.',
      );
    }
    return this.s3;
  }

  async upload(key: string, body: Buffer, contentType: string): Promise<string> {
    this.logger.log(`Uploading ${key} (${contentType})`);
    await this.client().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
    const url = `${this.publicUrl}/${key}`;
    this.logger.log(`Upload complete: ${url}`);
    return url;
  }

  async delete(key: string): Promise<void> {
    this.logger.log(`Deleting ${key}`);
    await this.client().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /**
   * Holt Object-Body als Node-Stream + Metadaten — gedacht zum Proxy-Streamen
   * an den Browser (Download / Preview ueber unsere Auth, ohne dass der
   * Client direkt mit der R2-URL reden muss → keine CORS-Probleme +
   * Berechtigungspruefung moeglich).
   */
  async getObject(key: string): Promise<{ body: Readable; contentType?: string; contentLength?: number }> {
    const out = await this.client().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return {
      body: out.Body as Readable,
      contentType: out.ContentType,
      contentLength: typeof out.ContentLength === 'number' ? out.ContentLength : undefined,
    };
  }
}
