import { Injectable } from '@nestjs/common';
import { ShopifyService } from '../integration/shopify/shopify.service';
import { CsAuditService } from './cs-audit.service';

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
  constructor(private readonly shopify: ShopifyService, private readonly audit: CsAuditService) {}

  findOrders(orgId: string, q: { orderNumber?: string; email?: string; limit?: number }) {
    return this.shopify.csFindOrders(orgId, q);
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
