import { Injectable, Logger } from '@nestjs/common';
import { ShopifyService } from '../integration/shopify/shopify.service';
import { CsAuditService } from './cs-audit.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Kundenservice-Brücke zur BESTEHENDEN Shopify-Integration (keine Parallel-Integration).
 * Reine Delegation an `ShopifyService` (gleiche Credentials/Tabelle/Client).
 *
 *  - Lesen (findOrders / getOrderStatus): für Lea, um Bestellungen zu finden und
 *    Status/Zahlung/Versand/Tracking/Lieferadresse zu prüfen. Verändert nichts.
 *  - Schreiben (updateShippingAddress): ECHTE Kundenaktion. Wird ausschließlich von der
 *    zentralen Freigabekontrolle (cs-approval) im Produktivbetrieb aufgerufen — niemals
 *    direkt von Bots und nicht während der Tests (Gate läuft dort simuliert).
 */
@Injectable()
export class CsShopifyService {
  private readonly logger = new Logger('CsShopify');
  constructor(private readonly shopify: ShopifyService, private readonly audit: CsAuditService, private readonly prisma: PrismaService) {}

  findOrders(orgId: string, q: { orderNumber?: string; email?: string; limit?: number }) {
    return this.shopify.csFindOrders(orgId, q);
  }

  /**
   * AB14 — VERIFIZIERT eine erkannte Bestellnummer gegen die echten Shopify-Daten UND die Kundenidentität
   * (E-Mail-Abgleich). NUR lesend, KEINE Schreibrechte. Ergebnis wird DAUERHAFT am Ticket gespeichert:
   *  - Treffer mit passender Kunden-E-Mail → orderNumberVerified=true, orderInfo (Positionen/Status/Adresse),
   *    product aus den Bestellpositionen übernommen.
   *  - Bestellung existiert, aber E-Mail passt NICHT → bleibt unverifiziert (keine ungeprüfte Zuordnung).
   *  - Keine Bestellung / Shopify nicht verbunden → bleibt unverifiziert.
   * orderVerifyAttemptAt begrenzt Wiederholungen (kein Dauer-Polling bei Nicht-Treffern).
   */
  async verifyTicketOrder(orgId: string, ticketId: string, opts: { force?: boolean } = {}): Promise<{ verified: boolean; reason: string }> {
    const t = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { id: true, ticketNo: true, orderNumber: true, customerEmail: true, orderNumberVerified: true, product: true } });
    if (!t) return { verified: false, reason: 'not_found' };
    if (!t.orderNumber) return { verified: false, reason: 'no_order_number' };
    if (t.orderNumberVerified === true && !opts.force) return { verified: true, reason: 'already_verified' };
    let res: { connected: boolean; orders: any[] };
    try { res = await this.shopify.csFindOrders(orgId, { orderNumber: t.orderNumber, limit: 10 }); }
    catch (e: any) { this.logger.warn(`verifyTicketOrder ${t.ticketNo}: ${String(e?.message ?? e).slice(0, 100)}`); await this.touchAttempt(ticketId); return { verified: false, reason: 'shopify_error' }; }
    if (!res.connected) { await this.touchAttempt(ticketId); return { verified: false, reason: 'shopify_not_connected' }; }
    const want = (t.orderNumber || '').replace(/^#/, '');
    const candidates = res.orders.filter((o) => (o.name || '').replace(/^#/, '') === want || String(o.id) === want);
    // Kundenidentität: E-Mail muss übereinstimmen (keine ungeprüfte Zuordnung allein über die Nummer).
    const email = (t.customerEmail || '').toLowerCase().trim();
    const match = candidates.find((o) => email && (o.email || '').toLowerCase().trim() === email) || null;
    if (!match) {
      await this.touchAttempt(ticketId);
      // Bestellung existiert, aber Identität passt nicht → ausdrücklich NICHT verifizieren.
      const reason = candidates.length ? 'identity_mismatch' : 'order_not_found';
      await this.audit.log(orgId, { actorType: 'system', action: 'ticket.order_verify_failed', entityType: 'ticket', entityId: ticketId, ticketId, summary: `Bestellnummer ${t.orderNumber} nicht verifiziert (${reason})` }).catch(() => undefined);
      return { verified: false, reason };
    }
    const orderInfo = {
      externalId: match.id, name: match.name, email: match.email, customerName: match.customerName,
      financialStatus: match.financialStatus, fulfillmentStatus: match.fulfillmentStatus, cancelledAt: match.cancelledAt ?? null,
      totalPrice: match.totalPrice, currency: match.currency,
      lineItems: (match.lineItems || []).map((li: any) => ({ title: li.title, variant: li.variant, sku: li.sku, quantity: li.quantity, fulfillmentStatus: li.fulfillmentStatus })),
      fulfillments: (match.fulfillments || []).map((f: any) => ({ shipmentStatus: f.shipmentStatus, trackingNumber: f.trackingNumber, trackingCompany: f.trackingCompany })),
      shippingAddress: match.shippingAddress ?? null,
      verifiedAt: new Date().toISOString(),
    };
    const productSummary = (match.lineItems || []).map((li: any) => `${li.quantity ?? 1}× ${li.title ?? ''}${li.variant ? ` (${li.variant})` : ''}`.trim()).filter(Boolean).join(', ').slice(0, 255) || null;
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { orderNumberVerified: true, orderInfo: orderInfo as any, orderVerifiedAt: new Date(), orderVerifyAttemptAt: new Date(), product: t.product || productSummary } });
    await this.audit.log(orgId, { actorType: 'system', action: 'ticket.order_verified', entityType: 'ticket', entityId: ticketId, ticketId, summary: `Bestellung ${match.name} verifiziert (E-Mail-Abgleich) und dem Ticket zugeordnet` }).catch(() => undefined);
    return { verified: true, reason: 'verified' };
  }

  private async touchAttempt(ticketId: string) {
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { orderVerifyAttemptAt: new Date() } }).catch(() => undefined);
  }

  /** Scheduler-Batch: erkannte, noch nicht verifizierte Bestellnummern gegen Shopify prüfen (ratenbegrenzt). */
  async verifyBatch(orgId: string, max = 5): Promise<{ verified: number; checked: number }> {
    const cutoff = new Date(Date.now() - 6 * 3600 * 1000); // erneuter Versuch frühestens nach 6 h
    const rows = await this.prisma.csTicket.findMany({
      where: { orgId, orderNumber: { not: null }, orderNumberVerified: false, status: { notIn: ['age_excluded'] }, OR: [{ orderVerifyAttemptAt: null }, { orderVerifyAttemptAt: { lt: cutoff } }] },
      orderBy: [{ orderVerifyAttemptAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'desc' }], take: max, select: { id: true },
    }).catch(() => [] as Array<{ id: string }>);
    let verified = 0;
    for (const r of rows) { const res = await this.verifyTicketOrder(orgId, r.id).catch(() => ({ verified: false })); if (res.verified) verified++; }
    return { verified, checked: rows.length };
  }

  getOrderStatus(orgId: string, orderExternalId: string) {
    return this.shopify.csGetOrderStatus(orgId, orderExternalId);
  }

  /** Verbindungstest (nur lesend): Shop-Erreichbarkeit + tatsächlich erteilte Scopes. Audit → letzter Zugriff. */
  async testConnection(orgId: string, actor: { userId?: string; name?: string | null }) {
    const r = await this.shopify.csTestConnection(orgId);
    if (r.connected) {
      await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name ?? undefined, action: 'shopify.connection_test', entityType: 'integration', summary: `Shopify OK: ${r.shopName ?? r.domain ?? ''}${r.writeOrdersGranted ? ' · write_orders' : ''}` });
    }
    return r;
  }

  /**
   * Lieferadresse ändern — NUR aus der Freigabekontrolle. Dokumentiert die echte Aktion.
   * Setzt write_orders-Scope (Reconnect) + Produktivbetrieb voraus.
   */
  async updateShippingAddress(orgId: string, orderExternalId: string, address: Record<string, any>, actor: { botId?: string; name?: string }) {
    const res = await this.shopify.csUpdateShippingAddress(orgId, orderExternalId, address);
    await this.audit.log(orgId, {
      actorType: 'bot', actorId: actor.botId, actorName: actor.name,
      action: res.ok ? 'shopify.address_changed' : 'shopify.address_change_failed',
      entityType: 'order', entityId: String(orderExternalId),
      summary: res.ok ? `Lieferadresse geändert (Bestellung ${orderExternalId})` : `Adressänderung fehlgeschlagen: ${res.error}`,
    });
    return res;
  }

  /** write_orders-Scope tatsächlich erteilt? (für die Freigabekontrolle vor einer Bestellnotiz). */
  hasWriteOrders(orgId: string) {
    return this.shopify.csHasWriteOrders(orgId);
  }

  /**
   * Bestellnotiz ergänzen — NUR aus der Freigabekontrolle. Hängt einen Eintrag an die Shopify-Order-Note
   * an (bestehende Notizen bleiben erhalten, keine Dubletten, Re-Read-Verifikation). Dokumentiert die Aktion.
   */
  async addOrderNote(orgId: string, orderExternalId: string, entry: { marker: string; text: string }, actor: { botId?: string; name?: string }) {
    const res = await this.shopify.csAddOrderNote(orgId, orderExternalId, entry);
    await this.audit.log(orgId, {
      actorType: 'bot', actorId: actor.botId, actorName: actor.name,
      action: res.ok ? 'shopify.order_note_added' : 'shopify.order_note_failed',
      entityType: 'order', entityId: String(orderExternalId),
      summary: res.ok ? (res.alreadyPresent ? `Bestellnotiz bereits vorhanden (Bestellung ${orderExternalId}) — kein Doppeleintrag` : `Bestellnotiz ergänzt (Bestellung ${orderExternalId})`) : `Bestellnotiz fehlgeschlagen: ${res.error}`,
    });
    return res;
  }
}
