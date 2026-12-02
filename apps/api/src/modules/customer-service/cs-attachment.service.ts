import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsOutlookService } from './cs-outlook.service';
import { StorageService } from '../../common/storage/storage.service';
import { ticketAgeCutoff } from './cs-wait.util';

/**
 * Kundenanhänge (Priorität 3): Import aus Outlook (gewöhnliche Dateianhänge + eingebettete CID-Bilder),
 * private Speicherung in R2 und AUSSCHLIESSLICH authentifizierter, lesender Zugriff (Proxy-Streaming über
 * den Hub bzw. die Bot-API). KEINE öffentlich zugänglichen Kundenanhänge: die R2-Public-URL wird nie
 * herausgegeben; der Zugriff läuft immer über getStream() mit vorheriger Berechtigungsprüfung.
 */
@Injectable()
export class CsAttachmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CsAuditService,
    private readonly outlook: CsOutlookService,
    private readonly storage: StorageService,
  ) {}

  /** Anhänge genau einer Nachricht importieren (idempotent über graphAttachmentId je Nachricht). */
  async importForMessage(orgId: string, mailbox: string, externalMessageId: string, ticketId: string, messageId: string | null): Promise<{ imported: number; failed: number; error?: boolean; errorMsg?: string; permanent?: boolean }> {
    let atts: any[];
    try {
      atts = await this.outlook.getMessageAttachments(mailbox, externalMessageId);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const m = msg.match(/graph_(\d{3})/);
      const status = m ? parseInt(m[1], 10) : null;
      // 4xx (außer 429) = dauerhaft (z. B. Nachricht/Anhang nicht abrufbar) → als geprüft markieren,
      // damit nicht endlos wiederholt wird. 5xx/429/Netzwerk = vorübergehend → erneut versuchen.
      const permanent = status !== null && status >= 400 && status < 500 && status !== 429;
      return { imported: 0, failed: 0, error: true, errorMsg: msg.slice(0, 180), permanent };
    }
    let imported = 0; let failed = 0;
    for (const a of atts) {
      const type = String(a?.['@odata.type'] ?? '');
      const name = (a?.name ?? 'anhang').toString();
      const contentType = (a?.contentType ?? 'application/octet-stream').toString();
      const isInline = !!a?.isInline;
      const contentId = a?.contentId ?? null;
      const graphAttachmentId = a?.id ?? null;
      // Doppelimport vermeiden (z. B. erneuter Backfill): gleicher graphAttachmentId am selben Ticket.
      if (graphAttachmentId) {
        const exists = await this.prisma.csTicketAttachment.findFirst({ where: { orgId, ticketId, graphAttachmentId }, select: { id: true } });
        if (exists) continue;
      }
      if (type.includes('fileAttachment') && typeof a?.contentBytes === 'string' && a.contentBytes.length) {
        try {
          const buf = Buffer.from(a.contentBytes, 'base64');
          const sha = createHash('sha256').update(buf).digest('hex');
          const safeName = name.replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'anhang';
          const key = `cs/${orgId}/${ticketId}/${randomUUID()}-${safeName}`;
          await this.storage.upload(key, buf, contentType);
          await this.prisma.csTicketAttachment.create({ data: { orgId, ticketId, messageId: messageId ?? undefined, externalMessageId, graphAttachmentId, name, contentType, size: a?.size ?? buf.length, isInline, contentId, storageKey: key, sha256: sha, status: 'available' } });
          imported++;
        } catch { failed++; }
      } else if (type.includes('itemAttachment') || type.includes('referenceAttachment')) {
        // Nicht direkt als Datei herunterladbar → nur Metadaten mit Hinweis, Quelle nicht verfügbar.
        await this.prisma.csTicketAttachment.create({ data: { orgId, ticketId, messageId: messageId ?? undefined, externalMessageId, graphAttachmentId, name, contentType, size: a?.size ?? undefined, isInline, contentId, storageKey: null, status: 'source_missing' } }).catch(() => { failed++; });
      }
    }
    return { imported, failed };
  }

  /**
   * Nachladen fehlender Anhänge bereits importierter, AKTIVER Tickets (≤30 Tage, nicht ausgeschlossen).
   * Markiert jede geprüfte Nachricht (attachmentsChecked), damit nicht in jedem Takt erneut gegen Graph
   * geprüft wird. Graph-Fehler lassen die Markierung offen (Wiederholung im nächsten Takt).
   */
  async backfill(orgId: string, opts: { max?: number } = {}): Promise<{ messagesChecked: number; imported: number; errors?: number }> {
    const max = Math.max(1, Math.min(opts.max ?? 15, 50));
    const cutoff = ticketAgeCutoff();
    const msgs = await this.prisma.$queryRaw<Array<{ id: string; external_message_id: string; ticket_id: string; mailbox: string }>>`
      SELECT m.id, m.external_message_id, m.ticket_id, t.mailbox
      FROM cs_ticket_messages m JOIN cs_tickets t ON t.id = m.ticket_id
      WHERE m.org_id = ${orgId}::uuid AND m.direction = 'inbound' AND m.attachments_checked = false
        AND m.external_message_id IS NOT NULL AND t.mailbox IS NOT NULL
        AND t.status <> 'age_excluded' AND t.last_customer_message_at >= ${cutoff}
      ORDER BY m.created_at DESC
      LIMIT ${max}`;
    let imported = 0; let messagesChecked = 0; let errors = 0; let firstError: string | null = null;
    for (const m of msgs) {
      const r = await this.importForMessage(orgId, m.mailbox, m.external_message_id, m.ticket_id, m.id);
      imported += r.imported;
      if (r.error && !r.permanent) { errors++; if (!firstError) firstError = r.errorMsg ?? 'unknown'; continue; } // vorübergehend → erneut im nächsten Takt
      // Erfolg ODER dauerhafter Fehler → als geprüft markieren (kein endloses Wiederholen).
      if (r.error && r.permanent) { errors++; if (!firstError) firstError = r.errorMsg ?? 'unknown'; }
      await this.prisma.csTicketMessage.update({ where: { id: m.id }, data: { attachmentsChecked: true } }).catch(() => undefined);
      messagesChecked++;
    }
    if (imported) await this.audit.log(orgId, { actorType: 'system', action: 'attachment.imported', entityType: 'attachment', summary: `${imported} Kundenanhang/-anhänge aus Outlook nachgeladen (${messagesChecked} Nachricht(en) geprüft)` });
    else if (errors && firstError) await this.audit.log(orgId, { actorType: 'system', action: 'attachment.import_error', entityType: 'attachment', summary: `Anhang-Import: ${errors} Fehler (Beispiel: ${firstError})` });
    return { messagesChecked, imported, errors };
  }

  /** Anhangliste eines Tickets (Metadaten, ohne Bytes). */
  async list(orgId: string, ticketId: string) {
    const rows = await this.prisma.csTicketAttachment.findMany({ where: { orgId, ticketId }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, contentType: true, size: true, isInline: true, contentId: true, status: true, createdAt: true } });
    return rows.map((r) => ({ ...r, available: r.status === 'available' }));
  }

  /** Geschützter Stream (für authentifizierten Proxy-Download/Preview). null = nicht verfügbar. */
  async getStream(orgId: string, attId: string) {
    const a = await this.prisma.csTicketAttachment.findFirst({ where: { id: attId, orgId } });
    if (!a || !a.storageKey || a.status !== 'available') return null;
    try {
      const obj = await this.storage.getObject(a.storageKey);
      return { body: obj.body, contentType: a.contentType ?? obj.contentType ?? 'application/octet-stream', contentLength: obj.contentLength, name: a.name ?? 'anhang' };
    } catch {
      return null;
    }
  }
}
