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

  /** Verbindungs-/Verfügbarkeitsstatus der Shopify-Integration (nur lesend). */
  async status(orgId: string) {
    const r = await this.shopify.csFindOrders(orgId, {});
    return { provider: 'shopify', connected: r.connected };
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
}
