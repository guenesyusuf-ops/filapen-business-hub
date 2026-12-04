import {
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import { PrismaService } from '../../../prisma/prisma.service';
import { AggregationService } from '../../finance/profit/aggregation.service';
import { ShopifyRateLimiter } from './shopify-rate-limiter';
import {
  FAST_API_TIMEOUT_MS,
  STANDARD_EXTERNAL_TIMEOUT_MS,
} from '../../../common/http/timeouts';
import { ContactSyncService, ShopifyCustomerPayload } from '../../email-marketing/contact-sync.service';
import {
  ShopifyOrder,
  ShopifyRefundPayload,
  ShopifyProduct,
  ShopifyOAuthTokenResponse,
  ShopifyPaginationInfo,
} from './shopify.types';

@Injectable()
export class ShopifyService {
  private readonly logger = new Logger(ShopifyService.name);
  private readonly rateLimiters = new Map<string, ShopifyRateLimiter>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional() private readonly aggregationService?: AggregationService,
    @Optional() private readonly contactSync?: ContactSyncService,
  ) {}

  // ---------------------------------------------------------------------------
  // OAuth
  // ---------------------------------------------------------------------------

  /**
   * Generate the Shopify OAuth authorization URL.
   * The `state` parameter is a signed JWT containing the orgId so we can
   * attribute the callback to the correct organization.
   */
  /**
   * Öffentliche API-Basis-URL (einzelne Origin). API_URL kann mehrere Origins enthalten
   * (kommagetrennt, geteilt mit CORS) — für OAuth-redirect_uri und Webhook-Adressen darf
   * aber NUR eine einzelne, saubere URL verwendet werden, sonst lehnt Shopify sie ab
   * ("redirect_uri is not whitelisted").
   */
  private apiBaseUrl(): string {
    return this.configService.getOrThrow<string>('API_URL').split(',')[0].trim().replace(/\/+$/, '');
  }

  getAuthUrl(orgId: string, shopDomain: string): string {
    const clientId = this.configService.getOrThrow<string>('SHOPIFY_API_KEY');
    const apiUrl = this.apiBaseUrl();
    const secret =
      this.configService.get<string>('API_SECRET') ||
      this.configService.get<string>('SHOPIFY_API_SECRET');
    if (!secret) {
      throw new BadRequestException(
        'Missing API_SECRET or SHOPIFY_API_SECRET environment variable',
      );
    }

    const normalizedShop = this.normalizeShopDomain(shopDomain);

    const state = jwt.sign({ orgId, shop: normalizedShop }, secret, {
      expiresIn: '10m',
    });

    // Scopes: read for dashboards/analytics, write_merchant_managed_fulfillment_orders
    // for the shipping module to hinterlegen Sendungsnummer + Order auf "fulfilled" setzen.
    // Note: after adding write scopes, the user MUST disconnect+reconnect Shopify so the
    // new access token is issued with the new permissions (Shopify caches the grant).
    const scopes =
      'read_orders,write_orders,read_products,read_inventory,read_reports,read_analytics,read_customers,write_merchant_managed_fulfillment_orders';
    const redirectUri = `${apiUrl}/api/auth/shopify/callback`;

    const params = new URLSearchParams({
      client_id: clientId,
      scope: scopes,
      redirect_uri: redirectUri,
      state,
    });

    return `https://${normalizedShop}/admin/oauth/authorize?${params.toString()}`;
  }

  /**
   * Handle the OAuth callback: verify state, exchange code for token,
   * persist the integration, register webhooks, and kick off backfill.
   */
  async handleCallback(
    code: string,
    shop: string,
    state: string,
  ): Promise<{ integrationId: string }> {
    const secret = this.configService.getOrThrow<string>('API_SECRET');

    // 1. Verify state JWT
    let payload: { orgId: string; shop: string };
    try {
      payload = jwt.verify(state, secret) as { orgId: string; shop: string };
    } catch {
      throw new UnauthorizedException('Invalid or expired state token');
    }

    const orgId = payload.orgId;
    const normalizedShop = this.normalizeShopDomain(shop);

    // 2. Exchange authorization code for access token
    const tokenResponse = await this.exchangeCodeForToken(normalizedShop, code);

    // 3. Encrypt credentials and create/update Integration record
    const encryptedCredentials = this.encryptCredentials({
      accessToken: tokenResponse.access_token,
      scope: tokenResponse.scope,
      shopDomain: normalizedShop,
    });

    const integration = await this.prisma.integration.upsert({
      where: {
        orgId_type: { orgId, type: 'shopify' },
      },
      update: {
        status: 'connected',
        credentials: encryptedCredentials,
        scopes: tokenResponse.scope.split(','),
        updatedAt: new Date(),
      },
      create: {
        orgId,
        type: 'shopify',
        status: 'connected',
        credentials: encryptedCredentials,
        scopes: tokenResponse.scope.split(','),
      },
    });

    // 4. Create/update Shop record
    await this.prisma.shop.upsert({
      where: {
        orgId_domain: { orgId, domain: normalizedShop },
      },
      update: {
        name: normalizedShop.replace('.myshopify.com', ''),
        integrationId: integration.id,
      },
      create: {
        orgId,
        integrationId: integration.id,
        platform: 'shopify',
        name: normalizedShop.replace('.myshopify.com', ''),
        domain: normalizedShop,
      },
    });

    // 5. Register webhooks with Shopify
    await this.registerWebhooks(normalizedShop, tokenResponse.access_token);

    // 6. Start initial backfill (synchronous for now — no Redis queue)
    this.logger.log(`Starting backfill for integration ${integration.id}`);
    this.backfill(integration.id).catch((err) => {
      this.logger.error(`Backfill failed for ${integration.id}: ${err.message}`);
    });
    // Previously queued via BullMQ:
    // await this.syncQueue.add('backfill', { integrationId: integration.id }, {
    this.logger.log(
      `Shopify integration created for org ${orgId}, shop ${normalizedShop}`,
    );

    return { integrationId: integration.id };
  }

  // ---------------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------------

  /**
   * Register all required webhook subscriptions with Shopify.
   * Deletes existing hooks first to avoid duplicates, then creates fresh ones.
   */
  async registerWebhooks(
    shopDomain: string,
    accessToken: string,
  ): Promise<void> {
    const apiUrl = this.apiBaseUrl();
    const webhookAddress = `${apiUrl}/webhooks/shopify`;

    const topics = [
      'orders/create',
      'orders/updated',
      'orders/cancelled',
      'refunds/create',
      'products/create',
      'products/update',
      'app/uninstalled',
      // Email Marketing topics
      'customers/create',
      'customers/update',
      'customers/delete',
      'checkouts/create',
      'checkouts/update',
    ];

    // Delete all existing webhooks
    const existingWebhooks = await this.shopifyApiGet<{
      webhooks: Array<{ id: number }>;
    }>(shopDomain, accessToken, '/admin/api/2024-01/webhooks.json');

    for (const wh of existingWebhooks.webhooks || []) {
      await this.shopifyApiDelete(
        shopDomain,
        accessToken,
        `/admin/api/2024-01/webhooks/${wh.id}.json`,
      );
    }

    // Create new webhooks
    for (const topic of topics) {
      await this.shopifyApiPost(
        shopDomain,
        accessToken,
        '/admin/api/2024-01/webhooks.json',
        {
          webhook: {
            topic,
            address: webhookAddress,
            format: 'json',
          },
        },
      );
    }

    this.logger.log(
      `Registered ${topics.length} webhooks for ${shopDomain}`,
    );
  }

  /**
   * Verify the HMAC signature on an incoming Shopify webhook.
   * Uses timing-safe comparison to prevent timing attacks.
   */
  verifyWebhookHmac(rawBody: Buffer, hmacHeader: string): boolean {
    const secret = this.configService.getOrThrow<string>('SHOPIFY_API_SECRET');
    const computed = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('base64');

    try {
      return crypto.timingSafeEqual(
        Buffer.from(computed),
        Buffer.from(hmacHeader),
      );
    } catch {
      // Lengths differ
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Order processing
  // ---------------------------------------------------------------------------

  /**
   * Upsert a Shopify order into the local database.
   * Handles line items, COGS lookup, first-order detection, and reaggregation.
   */
  async upsertOrder(
    orgId: string,
    integrationId: string,
    shopifyOrder: ShopifyOrder,
  ): Promise<{ orderId: string; action: 'created' | 'updated' }> {
    const externalId = String(shopifyOrder.id);

    // Find the shop for this integration
    const shop = await this.prisma.shop.findFirst({
      where: { orgId, integration: { id: integrationId } },
    });

    if (!shop) {
      throw new BadRequestException(
        `No shop found for integration ${integrationId}`,
      );
    }

    // Determine if this is the customer's first order
    let isFirstOrder = false;
    if (shopifyOrder.customer?.id) {
      const priorOrderCount = await this.prisma.order.count({
        where: {
          orgId,
          customerId: String(shopifyOrder.customer.id),
        },
      });
      isFirstOrder = priorOrderCount === 0;
    }

    // Map Shopify financial status
    const financialStatusMap: Record<string, string> = {
      paid: 'paid',
      partially_paid: 'partially_paid',
      refunded: 'refunded',
      partially_refunded: 'partially_refunded',
      pending: 'pending',
      authorized: 'pending',
      voided: 'pending',
    };

    // Map Shopify fulfillment status
    const fulfillmentStatusMap: Record<string, string> = {
      fulfilled: 'fulfilled',
      partial: 'partial',
      null: 'unfulfilled',
    };

    // Map order status
    let orderStatus: 'open' | 'closed' | 'cancelled' = 'open';
    if (shopifyOrder.cancelled_at) {
      orderStatus = 'cancelled';
    } else if (shopifyOrder.closed_at) {
      orderStatus = 'closed';
    }

    const emailHash = shopifyOrder.email
      ? crypto.createHash('sha256').update(shopifyOrder.email.toLowerCase()).digest('hex')
      : null;

    const totalShipping = shopifyOrder.total_shipping_price_set?.shop_money?.amount
      ? parseFloat(shopifyOrder.total_shipping_price_set.shop_money.amount)
      : 0;

    const discountCodes = (shopifyOrder.discount_codes || []).map((dc) => ({
      code: dc.code,
      amount: dc.amount,
      type: dc.type,
    }));

    const tags = shopifyOrder.tags
      ? shopifyOrder.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

    const placedAt = new Date(
      shopifyOrder.processed_at || shopifyOrder.created_at,
    );

    const countryCode =
      shopifyOrder.billing_address?.country_code ??
      shopifyOrder.shipping_address?.country_code ??
      null;

    const provinceCode =
      shopifyOrder.billing_address?.province_code ??
      shopifyOrder.shipping_address?.province_code ??
      null;

    // Execute in a transaction (extended timeout for orders with many line items/refunds)
    const result = await this.prisma.$transaction(async (tx) => {
      // Check if order already exists
      const existingOrder = await tx.order.findUnique({
        where: {
          orgId_externalId: { orgId, externalId },
        },
        select: { id: true },
      });

      const action: 'created' | 'updated' = existingOrder
        ? 'updated'
        : 'created';

      // Upsert the order
      const order = await tx.order.upsert({
        where: {
          orgId_externalId: { orgId, externalId },
        },
        update: {
          orderNumber: String(shopifyOrder.order_number),
          status: orderStatus,
          financialStatus:
            (financialStatusMap[shopifyOrder.financial_status] as any) ??
            'pending',
          fulfillmentStatus:
            (fulfillmentStatusMap[
              shopifyOrder.fulfillment_status ?? 'null'
            ] as any) ?? 'unfulfilled',
          customerId: shopifyOrder.customer?.id
            ? String(shopifyOrder.customer.id)
            : null,
          emailHash,
          currency: shopifyOrder.currency,
          subtotalPrice: parseFloat(shopifyOrder.subtotal_price) || 0,
          totalDiscounts: parseFloat(shopifyOrder.total_discounts) || 0,
          totalShipping: totalShipping,
          totalTax: parseFloat(shopifyOrder.total_tax) || 0,
          totalPrice: parseFloat(shopifyOrder.total_price) || 0,
          paymentGateway: shopifyOrder.payment_gateway_names?.[0] ?? null,
          isFirstOrder,
          sourceName: shopifyOrder.source_name ?? null,
          tags,
          landingSite: shopifyOrder.landing_site ?? null,
          referringSite: shopifyOrder.referring_site ?? null,
          discountCodes,
          countryCode,
          provinceCode,
          shippingAddress: (shopifyOrder.shipping_address || null) as any,
          customerName: this.extractRecipientName(shopifyOrder),
          customerEmail: shopifyOrder.email || shopifyOrder.customer?.email || null,
          customerPhone: shopifyOrder.shipping_address?.phone || (shopifyOrder.customer as any)?.phone || null,
          placedAt,
          updatedAt: new Date(),
        },
        create: {
          orgId,
          shopId: shop.id,
          externalId,
          orderNumber: String(shopifyOrder.order_number),
          status: orderStatus,
          financialStatus:
            (financialStatusMap[shopifyOrder.financial_status] as any) ??
            'pending',
          fulfillmentStatus:
            (fulfillmentStatusMap[
              shopifyOrder.fulfillment_status ?? 'null'
            ] as any) ?? 'unfulfilled',
          customerId: shopifyOrder.customer?.id
            ? String(shopifyOrder.customer.id)
            : null,
          emailHash,
          currency: shopifyOrder.currency,
          subtotalPrice: parseFloat(shopifyOrder.subtotal_price) || 0,
          totalDiscounts: parseFloat(shopifyOrder.total_discounts) || 0,
          totalShipping: totalShipping,
          totalTax: parseFloat(shopifyOrder.total_tax) || 0,
          totalPrice: parseFloat(shopifyOrder.total_price) || 0,
          paymentGateway: shopifyOrder.payment_gateway_names?.[0] ?? null,
          isFirstOrder,
          sourceName: shopifyOrder.source_name ?? null,
          tags,
          landingSite: shopifyOrder.landing_site ?? null,
          referringSite: shopifyOrder.referring_site ?? null,
          discountCodes,
          countryCode,
          provinceCode,
          shippingAddress: (shopifyOrder.shipping_address || null) as any,
          customerName: this.extractRecipientName(shopifyOrder),
          customerEmail: shopifyOrder.email || shopifyOrder.customer?.email || null,
          customerPhone: shopifyOrder.shipping_address?.phone || (shopifyOrder.customer as any)?.phone || null,
          placedAt,
        },
      });

      // Delete existing line items and recreate
      await tx.orderLineItem.deleteMany({
        where: { orderId: order.id, orgId },
      });

      // Build line items with COGS lookup
      for (const li of shopifyOrder.line_items) {
        let productVariantId: string | null = null;
        let unitCogs: number | null = null;
        let lineCogs: number | null = null;

        if (li.variant_id) {
          const variant = await tx.productVariant.findUnique({
            where: {
              orgId_externalId: {
                orgId,
                externalId: String(li.variant_id),
              },
            },
            select: { id: true, cogs: true },
          });

          if (variant) {
            productVariantId = variant.id;
            if (variant.cogs !== null) {
              unitCogs = Number(variant.cogs);
              lineCogs = unitCogs * li.quantity;
            }
          }
        }

        const lineTotal =
          parseFloat(li.price) * li.quantity -
          parseFloat(li.total_discount || '0');

        await tx.orderLineItem.create({
          data: {
            orgId,
            orderId: order.id,
            productVariantId,
            externalId: String(li.id),
            title: li.variant_title
              ? `${li.title} - ${li.variant_title}`
              : li.title,
            sku: li.sku ?? null,
            quantity: li.quantity,
            unitPrice: parseFloat(li.price) || 0,
            totalDiscount: parseFloat(li.total_discount || '0'),
            lineTotal,
            unitCogs,
            lineCogs,
            fulfillmentStatus: li.fulfillment_status ?? null,
          },
        });
      }

      return { orderId: order.id, action };
    }, { timeout: 30000, maxWait: 10000 });

    /**
     * Erstattungen aus der Bestellung selbst uebernehmen.
     *
     * Das ist NICHT redundant zum refunds/create-Webhook, sondern die
     * verlaessliche Quelle. Vorher war der Webhook der einzige Schreiber, und
     * er hatte noch nie zugestellt: die Tabelle refunds war leer und
     * orders.total_refunded bei allen 7.741 Bestellungen 0 — obwohl 248
     * Bestellungen den Status refunded/partially_refunded trugen. Jede
     * Umsatzzahl der Shopify-Auswertung war dadurch dauerhaft zu hoch.
     *
     * Die Bestell-API liefert `refunds[]` bei JEDEM Abruf mit. Damit heilt
     * sich der Zustand bei jedem Sync von selbst, auch rueckwirkend, und ein
     * verlorener Webhook kann nichts mehr kaputt machen.
     *
     * Bewusst ausserhalb der Transaktion oben: die Bestellung ist damit auch
     * dann gespeichert, wenn eine einzelne Erstattung Probleme macht.
     */
    if (shopifyOrder.refunds?.length) {
      try {
        await this.persistRefunds(orgId, result.orderId, shopifyOrder.refunds);
      } catch (err: any) {
        this.logger.error(
          `Erstattungen fuer Bestellung ${externalId} konnten nicht uebernommen werden: ${err?.message ?? err}`,
        );
      }
    }

    // Enqueue reaggregation for the affected date (outside transaction)
    await this.enqueueReaggregation(orgId, placedAt);

    return result;
  }

  /**
   * Rechnet eine Shopify-Erstattung in die drei Groessen um, die die
   * Auswertung braucht.
   *
   * Shopify zeigt eine Erstattung an zwei Stellen: den Nettobetrag in der
   * Zeile "Verkaufsstornierungen" und den Steueranteil als Minderung der
   * Steuerzeile. Beides getrennt zu kennen ist die Voraussetzung dafuer, dass
   * unsere Zahlen mit Shopify uebereinstimmen.
   *
   * Vorgehen: der BRUTTO-Betrag ist fuehrend, die Steuer wird daraus
   * herausgerechnet. Netto ergibt sich als Differenz.
   *
   *   brutto = Summe der erfolgreichen Erstattungs-Transaktionen
   *   steuer = Steuer der zurueckgenommenen Ware + Steuer der Versanderstattung
   *   netto  = brutto - steuer
   *
   * Warum nicht netto direkt aus den Positionen summieren: order_adjustments
   * enthaelt zwei grundverschiedene Arten. `shipping_refund` ist eine echte
   * Versanderstattung, `refund_discrepancy` dagegen nur der Ausgleich zwischen
   * rechnerischem und tatsaechlich erstattetem Betrag. Zaehlt man beide als
   * Erstattung, kommt Unsinn heraus — nachgemessen an Erstattung
   * 1142998204684: leere refund_line_items, tatsaechlich zurueckgezahlt 12,74,
   * aus den Adjustments aufsummiert aber 38,22. Netto war damit groesser als
   * brutto.
   *
   * Der Brutto-Betrag aus den Transaktionen ist das Geld, das das Konto
   * wirklich verlassen hat, und damit die verlaesslichste Groesse. Die
   * Ableitung netto = brutto - steuer stellt zugleich sicher, dass
   * netto + steuer immer exakt brutto ergibt — sonst passt die
   * Umsatz-Aufschluesselung in sich nicht zusammen.
   *
   * Fehlen Transaktionen (kommt bei Payload-Varianten vor), wird brutto aus
   * Ware plus Versanderstattung gebildet, damit die Zeile nicht auf 0 faellt.
   */
  private rechneErstattung(refund: ShopifyRefundPayload): {
    brutto: number;
    netto: number;
    steuer: number;
    zeitpunkt: Date;
  } {
    const zahl = (v: string | undefined | null) => {
      const n = parseFloat(String(v ?? '0'));
      return Number.isFinite(n) ? n : 0;
    };

    let wareNetto = 0;
    let steuer = 0;

    for (const rli of refund.refund_line_items ?? []) {
      wareNetto += zahl(rli.subtotal);
      steuer += zahl(rli.total_tax);
    }

    // Nur echte Versanderstattungen. refund_discrepancy und andere Arten
    // bewusst NICHT — siehe Begruendung oben.
    let versandNetto = 0;
    for (const adj of refund.order_adjustments ?? []) {
      if (adj.kind !== 'shipping_refund') continue;
      versandNetto += Math.abs(zahl(adj.amount));
      steuer += Math.abs(zahl(adj.tax_amount));
    }

    const ausTransaktionen = (refund.transactions ?? [])
      .filter((t) => t.kind === 'refund' && t.status === 'success')
      .reduce((summe, t) => summe + zahl(t.amount), 0);

    const brutto = ausTransaktionen > 0
      ? ausTransaktionen
      : wareNetto + versandNetto + steuer;

    // Steuer kann nicht groesser sein als das zurueckgezahlte Geld. Wuerde es
    // vorkommen, waere die Steuerzeile zu stark gemindert und der Nettoumsatz
    // zu hoch — deshalb hier begrenzen statt still falsch rechnen.
    const steuerBegrenzt = Math.min(steuer, brutto);
    const netto = brutto - steuerBegrenzt;

    // processed_at ist Shopifys Ausfuehrungszeitpunkt, created_at der
    // Anlagezeitpunkt. Shopify datiert die Erstattung nach der Ausfuehrung.
    const roh = refund.processed_at || refund.created_at;
    const zeitpunkt = roh ? new Date(roh) : new Date();

    const rund = (n: number) => Math.round(n * 100) / 100;
    return {
      brutto: rund(brutto),
      netto: rund(netto),
      steuer: rund(steuerBegrenzt),
      zeitpunkt,
    };
  }

  /**
   * Schreibt Erstattungen einer Bestellung und zieht orders.total_refunded
   * nach. Idempotent ueber (orgId, externalId) — ein zweiter Sync derselben
   * Bestellung aendert nichts.
   *
   * Gemeinsame Stelle fuer beide Wege: den Webhook und den regulaeren Sync.
   */
  private async persistRefunds(
    orgId: string,
    orderId: string,
    refunds: ShopifyRefundPayload[],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      for (const refund of refunds) {
        const { brutto, netto, steuer, zeitpunkt } = this.rechneErstattung(refund);

        const refundLineItems = (refund.refund_line_items ?? []).map((rli) => ({
          lineItemExternalId: String(rli.line_item_id),
          quantity: rli.quantity,
          subtotal: parseFloat(rli.subtotal),
          totalTax: parseFloat(rli.total_tax),
          restockType: rli.restock_type,
        }));

        await tx.refund.upsert({
          where: { orgId_externalId: { orgId, externalId: String(refund.id) } },
          update: {
            amount: brutto,
            netAmount: netto,
            taxAmount: steuer,
            processedAt: zeitpunkt,
            note: refund.note ?? null,
            refundLineItems,
          },
          create: {
            orgId,
            orderId,
            externalId: String(refund.id),
            amount: brutto,
            netAmount: netto,
            taxAmount: steuer,
            processedAt: zeitpunkt,
            reason: refund.note ?? null,
            note: refund.note ?? null,
            refundLineItems,
          },
        });
      }

      // total_refunded aus allen Erstattungen der Bestellung neu bilden,
      // nicht aufaddieren — sonst verdoppelt ein zweiter Sync den Betrag.
      const summe = await tx.refund.aggregate({
        where: { orderId, orgId },
        _sum: { amount: true },
      });

      await tx.order.update({
        where: { id: orderId },
        data: { totalRefunded: Number(summe._sum.amount ?? 0) },
      });
    }, { timeout: 30000, maxWait: 10000 });
  }

  // ---------------------------------------------------------------------------
  // Refund processing
  // ---------------------------------------------------------------------------

  /**
   * Process a Shopify refund: create the Refund record, update the order's
   * totalRefunded, and trigger reaggregation.
   */
  async processRefund(
    orgId: string,
    integrationId: string,
    shopifyRefund: ShopifyRefundPayload,
  ): Promise<void> {
    const externalOrderId = String(shopifyRefund.order_id);
    const externalRefundId = String(shopifyRefund.id);

    const order = await this.prisma.order.findUnique({
      where: { orgId_externalId: { orgId, externalId: externalOrderId } },
      select: { id: true, placedAt: true },
    });

    if (!order) {
      this.logger.warn(
        `Order ${externalOrderId} not found for refund ${externalRefundId}`,
      );
      return;
    }

    // Gemeinsame Stelle mit dem regulaeren Sync. Beide Wege muessen exakt
    // gleich rechnen, sonst haengt das Ergebnis davon ab, welcher zuerst kam.
    await this.persistRefunds(orgId, order.id, [shopifyRefund]);

    /**
     * financialStatus wird hier bewusst NICHT angefasst.
     *
     * Vorher setzte diese Stelle den Status auf 'partially_refunded', sobald
     * irgendein Betrag erstattet war — auch bei einer vollstaendigen
     * Erstattung, die Shopify als 'refunded' fuehrt. Den echten Status liefert
     * der Bestell-Sync aus dem financial_status des Payloads.
     */

    await this.enqueueReaggregation(orgId, order.placedAt);

    this.logger.log(
      `Processed refund ${externalRefundId} for order ${externalOrderId}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Product processing
  // ---------------------------------------------------------------------------

  /**
   * Upsert a Shopify product and its variants.
   * Preserves existing COGS values that were manually entered.
   */
  /**
   * Shopify liefert das Gewicht in zwei Varianten:
   *   - variant.grams (Integer, immer in Gramm) — bevorzugt wenn vorhanden
   *   - variant.weight (Float) + variant.weight_unit ("g" | "kg" | "oz" | "lb")
   * Gibt das Gewicht in Gramm zurück (0 falls nichts gepflegt).
   */
  private shopifyVariantWeightGrams(sv: { grams?: number; weight?: number; weight_unit?: string }): number {
    if (typeof sv.grams === 'number' && sv.grams > 0) return Math.round(sv.grams);
    if (typeof sv.weight === 'number' && sv.weight > 0) {
      const unit = (sv.weight_unit || 'g').toLowerCase();
      if (unit === 'kg') return Math.round(sv.weight * 1000);
      if (unit === 'oz') return Math.round(sv.weight * 28.3495);
      if (unit === 'lb') return Math.round(sv.weight * 453.592);
      return Math.round(sv.weight);
    }
    return 0;
  }

  async upsertProduct(
    orgId: string,
    integrationId: string,
    shopifyProduct: ShopifyProduct,
  ): Promise<void> {
    const externalProductId = String(shopifyProduct.id);

    // Find the shop
    const shop = await this.prisma.shop.findFirst({
      where: { orgId, integration: { id: integrationId } },
    });

    if (!shop) {
      throw new BadRequestException(
        `No shop found for integration ${integrationId}`,
      );
    }

    const statusMap: Record<string, string> = {
      active: 'active',
      archived: 'archived',
      draft: 'draft',
    };

    const imageUrl =
      shopifyProduct.image?.src ?? shopifyProduct.images?.[0]?.src ?? null;
    const description = shopifyProduct.body_html ?? null;

    // Variant-Bild-Aufloesung: Shopify verknuepft Varianten mit Bildern auf
    // zwei Wegen — variant.image_id ODER image.variant_ids. Wir bauen eine
    // Map imageId->src + variantId->imageId, damit der Variant-Upsert unten
    // direkt seinen Bild-URL kennt. Fallback ist das Produkt-Default-Bild.
    const imageById = new Map<number, string>();
    const variantToImageId = new Map<number, number>();
    for (const img of shopifyProduct.images ?? []) {
      if (img.id && img.src) imageById.set(img.id, img.src);
      for (const vid of img.variant_ids ?? []) {
        // Nur ueberschreiben wenn noch nichts gesetzt — image.position sortiert
        // die Bilder nach User-Reihenfolge in Shopify.
        if (!variantToImageId.has(vid)) variantToImageId.set(vid, img.id);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Upsert product
      const product = await tx.product.upsert({
        where: {
          orgId_externalId: { orgId, externalId: externalProductId },
        },
        update: {
          title: shopifyProduct.title,
          description,
          handle: shopifyProduct.handle ?? null,
          imageUrl,
          status: (statusMap[shopifyProduct.status] as any) ?? 'active',
          category: shopifyProduct.product_type ?? null,
          vendor: shopifyProduct.vendor ?? null,
          updatedAt: new Date(),
        },
        create: {
          orgId,
          shopId: shop.id,
          externalId: externalProductId,
          title: shopifyProduct.title,
          description,
          handle: shopifyProduct.handle ?? null,
          imageUrl,
          status: (statusMap[shopifyProduct.status] as any) ?? 'active',
          category: shopifyProduct.product_type ?? null,
          vendor: shopifyProduct.vendor ?? null,
        },
      });

      // Upsert each variant, preserving existing COGS
      for (const sv of shopifyProduct.variants) {
        const externalVariantId = String(sv.id);

        // Check for existing variant to preserve COGS
        const existingVariant = await tx.productVariant.findUnique({
          where: {
            orgId_externalId: { orgId, externalId: externalVariantId },
          },
          select: { cogs: true, cogsCurrency: true, cogsUpdatedAt: true },
        });

        const variantWeightG = this.shopifyVariantWeightGrams(sv);

        // Variant-Bild bestimmen: 1. image_id direkt am Variant, sonst
        // 2. eine Auflistung ueber image.variant_ids, sonst 3. null (Frontend
        // faellt dann auf product.imageUrl zurueck).
        const explicitImageId = sv.image_id ?? null;
        const linkedImageId = variantToImageId.get(sv.id) ?? null;
        const variantImageUrl =
          (explicitImageId && imageById.get(explicitImageId)) ||
          (linkedImageId && imageById.get(linkedImageId)) ||
          null;

        await tx.productVariant.upsert({
          where: {
            orgId_externalId: { orgId, externalId: externalVariantId },
          },
          update: {
            title: sv.title,
            sku: sv.sku ?? null,
            barcode: sv.barcode ?? null,
            price: parseFloat(sv.price) || 0,
            compareAtPrice: sv.compare_at_price
              ? parseFloat(sv.compare_at_price)
              : null,
            inventoryQuantity: sv.inventory_quantity ?? 0,
            weightG: variantWeightG,
            imageUrl: variantImageUrl,
            // Preserve existing COGS - do not overwrite
            updatedAt: new Date(),
          },
          create: {
            orgId,
            productId: product.id,
            externalId: externalVariantId,
            title: sv.title,
            sku: sv.sku ?? null,
            barcode: sv.barcode ?? null,
            price: parseFloat(sv.price) || 0,
            compareAtPrice: sv.compare_at_price
              ? parseFloat(sv.compare_at_price)
              : null,
            inventoryQuantity: sv.inventory_quantity ?? 0,
            weightG: variantWeightG,
            imageUrl: variantImageUrl,
            // No COGS on initial creation - user must supply manually or via CSV
            cogs: existingVariant?.cogs ?? null,
            cogsCurrency: existingVariant?.cogsCurrency ?? null,
            cogsUpdatedAt: existingVariant?.cogsUpdatedAt ?? null,
          },
        });
      }
    }, { timeout: 30000, maxWait: 10000 });

    this.logger.log(
      `Upserted product ${shopifyProduct.title} (${shopifyProduct.variants.length} variants)`,
    );
  }

  // ---------------------------------------------------------------------------
  // Backfill
  // ---------------------------------------------------------------------------

  /**
   * Initial backfill: fetch all products then 12 months of orders
   * using cursor-based pagination.
   */
  /**
   * Dedizierter Product-only Sync (kein Order-Backfill).
   * Zieht alle aktiven + archivierten Shopify-Produkte und macht upsert.
   * Deutlich billiger als backfill() — Sekunden statt Minuten, keine 12
   * Monate Order-Historie noch mal.
   */
  async syncProducts(
    integrationId: string,
  ): Promise<{ products: number }> {
    const integration = await this.prisma.integration.findUniqueOrThrow({
      where: { id: integrationId },
    });
    const orgId = integration.orgId;
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );
    const rateLimiter = this.getRateLimiter(shopDomain);

    let totalProducts = 0;
    for (const status of ['active', 'archived'] as const) {
      let nextUrl: string | null =
        `/admin/api/2024-01/products.json?limit=250&status=${status}`;
      while (nextUrl) {
        await rateLimiter.waitIfNeeded();
        const response = await this.shopifyApiGetWithPagination<{
          products: ShopifyProduct[];
        }>(shopDomain, accessToken, nextUrl);
        for (const product of response.data.products) {
          await this.upsertProduct(orgId, integrationId, product);
          totalProducts++;
        }
        nextUrl = response.pagination.nextPageUrl;
      }
    }

    // Self-heal: Webhooks neu registrieren. Falls diese Integration noch
    // vor Einfuehrung des products/create Topics verbunden wurde, faellt der
    // Topic hier nachtraeglich auf den Shop. Ohne diesen Aufruf wuerde die
    // Shopify-Seite weiterhin bei neuen Produkten keinen Event senden.
    try {
      await this.registerWebhooks(shopDomain, accessToken);
    } catch (err) {
      this.logger.warn(
        `syncProducts: webhook re-registration failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.logger.log(
      `syncProducts: integration=${integrationId} products=${totalProducts}`,
    );
    return { products: totalProducts };
  }

  async backfill(
    integrationId: string,
  ): Promise<{ orders: number; products: number }> {
    const integration = await this.prisma.integration.findUniqueOrThrow({
      where: { id: integrationId },
      include: { shops: true },
    });

    const orgId = integration.orgId;
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );
    const rateLimiter = this.getRateLimiter(shopDomain);

    // Check if another backfill is already running for this integration
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    const runningSync = await this.prisma.syncLog.findFirst({
      where: {
        integrationId,
        status: 'started',
        startedAt: { gte: fiveMinutesAgo },
      },
    });
    if (runningSync) {
      this.logger.warn(
        `Sync already in progress for integration ${integrationId} (since ${runningSync.startedAt}). Skipping.`,
      );
      return { orders: 0, products: 0 };
    }

    // Mark any older "started" syncs as failed (zombies from crashed processes)
    await this.prisma.syncLog.updateMany({
      where: {
        integrationId,
        status: 'started',
      },
      data: {
        status: 'failed',
        completedAt: new Date(),
      },
    });

    // Create sync log
    const syncLog = await this.prisma.syncLog.create({
      data: {
        orgId,
        integrationId,
        syncType: 'backfill',
        status: 'started',
      },
    });

    const startTime = Date.now();
    let totalProducts = 0;
    let totalOrders = 0;

    try {
      // --- Products first ---
      let nextProductsUrl: string | null =
        `/admin/api/2024-01/products.json?limit=250&status=active`;

      while (nextProductsUrl) {
        await rateLimiter.waitIfNeeded();
        const response = await this.shopifyApiGetWithPagination<{
          products: ShopifyProduct[];
        }>(shopDomain, accessToken, nextProductsUrl);

        for (const product of response.data.products) {
          await this.upsertProduct(orgId, integrationId, product);
          totalProducts++;
        }

        nextProductsUrl = response.pagination.nextPageUrl;
      }

      // Also fetch archived products
      let nextArchivedUrl: string | null =
        `/admin/api/2024-01/products.json?limit=250&status=archived`;

      while (nextArchivedUrl) {
        await rateLimiter.waitIfNeeded();
        const response = await this.shopifyApiGetWithPagination<{
          products: ShopifyProduct[];
        }>(shopDomain, accessToken, nextArchivedUrl);

        for (const product of response.data.products) {
          await this.upsertProduct(orgId, integrationId, product);
          totalProducts++;
        }

        nextArchivedUrl = response.pagination.nextPageUrl;
      }

      // --- Orders: 12 months back ---
      const twelveMonthsAgo = new Date();
      twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
      const createdAtMin = twelveMonthsAgo.toISOString();

      let nextOrdersUrl: string | null =
        `/admin/api/2024-01/orders.json?limit=250&status=any&created_at_min=${encodeURIComponent(createdAtMin)}`;

      while (nextOrdersUrl) {
        await rateLimiter.waitIfNeeded();
        const response = await this.shopifyApiGetWithPagination<{
          orders: ShopifyOrder[];
        }>(shopDomain, accessToken, nextOrdersUrl);

        for (const order of response.data.orders) {
          await this.upsertOrder(orgId, integrationId, order);
          totalOrders++;
        }

        // Update lastSyncedAt progressively after each page so the dashboard
        // shows progress and we don't lose state if the process crashes mid-sync
        await this.prisma.integration.update({
          where: { id: integrationId },
          data: { lastSyncedAt: new Date() },
        });

        nextOrdersUrl = response.pagination.nextPageUrl;
      }

      // --- Customers (for Email Marketing contacts) ---
      if (this.contactSync) {
        const shop = integration.shops[0];
        const shopId = shop?.id || null;
        let nextCustomersUrl: string | null =
          `/admin/api/2024-01/customers.json?limit=250`;
        let customerCount = 0;
        while (nextCustomersUrl) {
          try {
            await rateLimiter.waitIfNeeded();
            const response = await this.shopifyApiGetWithPagination<{
              customers: ShopifyCustomerPayload[];
            }>(shopDomain, accessToken, nextCustomersUrl);
            for (const customer of response.data.customers) {
              await this.contactSync.upsertFromShopifyCustomer(orgId, shopId, customer);
              customerCount++;
            }
            nextCustomersUrl = response.pagination.nextPageUrl;
          } catch (err: any) {
            this.logger.warn(`Customer backfill page failed: ${err?.message} — continuing`);
            break;
          }
        }
        this.logger.log(`Backfilled ${customerCount} Shopify customers as contacts`);
      }

      // Mark sync as completed
      await this.prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: 'completed',
          recordsProcessed: totalProducts + totalOrders,
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
        },
      });

      await this.prisma.integration.update({
        where: { id: integrationId },
        data: { lastSyncedAt: new Date() },
      });

      this.logger.log(
        `Backfill completed: ${totalProducts} products, ${totalOrders} orders`,
      );

      return { orders: totalOrders, products: totalProducts };
    } catch (error) {
      await this.prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: 'failed',
          recordsProcessed: totalProducts + totalOrders,
          errors: [
            {
              message: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            },
          ],
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
        },
      });

      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Reconciliation
  // ---------------------------------------------------------------------------

  /**
   * Scheduled reconciliation: compare orders updated in the last 7 hours
   * with what we have locally, and fix discrepancies.
   */
  async reconcile(
    integrationId: string,
  ): Promise<{ checked: number; fixed: number }> {
    const integration = await this.prisma.integration.findUniqueOrThrow({
      where: { id: integrationId },
    });

    const orgId = integration.orgId;
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );
    const rateLimiter = this.getRateLimiter(shopDomain);

    const syncLog = await this.prisma.syncLog.create({
      data: {
        orgId,
        integrationId,
        syncType: 'scheduled',
        status: 'started',
      },
    });

    const startTime = Date.now();
    let checked = 0;
    let fixed = 0;

    try {
      const sevenHoursAgo = new Date();
      sevenHoursAgo.setHours(sevenHoursAgo.getHours() - 7);
      const updatedAtMin = sevenHoursAgo.toISOString();

      let nextUrl: string | null =
        `/admin/api/2024-01/orders.json?limit=250&status=any&updated_at_min=${encodeURIComponent(updatedAtMin)}`;

      while (nextUrl) {
        await rateLimiter.waitIfNeeded();
        const response = await this.shopifyApiGetWithPagination<{
          orders: ShopifyOrder[];
        }>(shopDomain, accessToken, nextUrl);

        for (const shopifyOrder of response.data.orders) {
          checked++;

          // Check if local data differs
          const localOrder = await this.prisma.order.findUnique({
            where: {
              orgId_externalId: {
                orgId,
                externalId: String(shopifyOrder.id),
              },
            },
            select: {
              totalPrice: true,
              financialStatus: true,
              fulfillmentStatus: true,
              status: true,
              updatedAt: true,
            },
          });

          // Mehr Felder pruefen — sonst werden fulfilled/cancelled Updates
          // verschluckt und Orders bleiben im Versand-Modul kleben.
          const expectedStatus = shopifyOrder.cancelled_at
            ? 'cancelled'
            : shopifyOrder.closed_at
              ? 'closed'
              : 'open';
          const expectedFulfillment =
            shopifyOrder.fulfillment_status === 'fulfilled' ? 'fulfilled'
            : shopifyOrder.fulfillment_status === 'partial' ? 'partial'
            : 'unfulfilled';
          const needsUpdate =
            !localOrder ||
            Number(localOrder.totalPrice) !== parseFloat(shopifyOrder.total_price) ||
            localOrder.financialStatus !== shopifyOrder.financial_status ||
            localOrder.status !== expectedStatus ||
            localOrder.fulfillmentStatus !== expectedFulfillment;

          if (needsUpdate) {
            await this.upsertOrder(orgId, integrationId, shopifyOrder);
            fixed++;
          }
        }

        nextUrl = response.pagination.nextPageUrl;
      }

      await this.prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: 'completed',
          recordsProcessed: checked,
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
        },
      });

      await this.prisma.integration.update({
        where: { id: integrationId },
        data: { lastSyncedAt: new Date() },
      });

      this.logger.log(`Reconciliation: checked ${checked}, fixed ${fixed}`);

      return { checked, fixed };
    } catch (error) {
      await this.prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: 'failed',
          recordsProcessed: checked,
          errors: [
            {
              message: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            },
          ],
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
        },
      });

      throw error;
    }
  }

  /**
   * Holt aus Shopify ALLE Orders die in den letzten N Minuten erstellt
   * ODER aktualisiert wurden — unabhaengig davon ob sie schon lokal
   * existieren. Faengt verlorene orders/create-Webhooks ab.
   *
   * Wird vom Button "Aus Shopify nachladen" vor reconcileShippingOrders
   * aufgerufen. Idempotent (upsertOrder), safe als Blocking-Call.
   */
  async syncRecentOrders(
    integrationId: string,
    minutes: number = 60,
  ): Promise<{ pulled: number }> {
    const integration = await this.prisma.integration.findUnique({
      where: { id: integrationId },
    });
    if (!integration || integration.type !== 'shopify' || integration.status !== 'connected') {
      return { pulled: 0 };
    }
    const orgId = integration.orgId;
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );
    const rateLimiter = this.getRateLimiter(shopDomain);

    const since = new Date(Date.now() - minutes * 60_000).toISOString();
    let nextUrl: string | null =
      `/admin/api/2024-01/orders.json?limit=250&status=any&updated_at_min=${encodeURIComponent(since)}`;
    let pulled = 0;

    // Concurrency 8: Prod-Messungen zeigten sequenziellen for-await als
    // Bottleneck (45s bei ~30 Orders). upsertOrder ist idempotent per
    // (orgId, externalId), Race-Frei bei paralleler Ausfuehrung.
    // Rate-Limiting bezieht sich auf Shopify API-Calls — upserts sind
    // rein DB-Writes, kein Shopify-Traffic.
    const CONCURRENCY = 8;
    while (nextUrl) {
      await rateLimiter.waitIfNeeded();
      const response = await this.shopifyApiGetWithPagination<{
        orders: ShopifyOrder[];
      }>(shopDomain, accessToken, nextUrl);
      const orders = response.data.orders;
      let cursor = 0;
      const runOne = async (): Promise<void> => {
        while (true) {
          const idx = cursor++;
          if (idx >= orders.length) return;
          const so = orders[idx];
          try {
            await this.upsertOrder(orgId, integrationId, so);
            pulled++;
          } catch (err: any) {
            this.logger.warn(`syncRecentOrders: upsert failed for ${so.id}: ${err?.message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, orders.length) }, runOne));
      nextUrl = response.pagination.nextPageUrl;
    }
    this.logger.log(`syncRecentOrders: pulled ${pulled} orders (last ${minutes}min, concurrency=${CONCURRENCY})`);
    return { pulled };
  }

  /**
   * Gezielter Resync fuer das Versand-Modul:
   * Holt ALLE lokal-noch-unfulfilled-und-open Orders by-ID frisch von Shopify
   * und upsertet sie. Faengt alle Drift-Faelle ab in denen wir Webhooks
   * verpasst haben oder Reconciliation auf Felder/Fenster nicht reagiert.
   *
   * Strategie:
   *   1. Hole alle lokalen Orders mit status='open' UND fulfillmentStatus IN
   *      ('unfulfilled','partial') — das sind die Bestellungen, die im
   *      Versand-Modul auftauchen und potenziell stale sind
   *   2. Batches a 50 IDs an Shopify (ids=… Query Parameter, max 250)
   *   3. Upsert jede Order — entdeckt Cancel/Refund/Fulfillment-Drift
   *
   * Idempotent + sicher als Hintergrund-Job aufrufbar (z.B. beim Oeffnen
   * der Versand-Liste).
   */
  async reconcileShippingOrders(integrationId: string): Promise<{
    checked: number;
    fixed: number;
    skipped: number;
  }> {
    const integration = await this.prisma.integration.findUnique({
      where: { id: integrationId },
    });
    if (!integration || integration.type !== 'shopify' || integration.status !== 'connected') {
      return { checked: 0, fixed: 0, skipped: 0 };
    }
    const orgId = integration.orgId;
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );
    const rateLimiter = this.getRateLimiter(shopDomain);

    // 1) Kandidaten holen — die im Versand-Modul derzeit angezeigt werden
    const local = await this.prisma.order.findMany({
      where: {
        orgId,
        status: 'open',
        fulfillmentStatus: { in: ['unfulfilled', 'partial'] },
      },
      select: {
        externalId: true,
        fulfillmentStatus: true,
        status: true,
        financialStatus: true,
      },
    });

    if (local.length === 0) return { checked: 0, fixed: 0, skipped: 0 };

    let checked = 0;
    let fixed = 0;
    let skipped = 0;
    const BATCH = 50;
    const PARALLEL = 4; // Wieviele Batches gleichzeitig — Shopify-Rate-Limit ~2 calls/s, RateLimiter regelt

    // 2) Batches parallel pullen — der RateLimiter selbst sequenzialisiert
    //    intern wenn noetig, aber wir koennen das fetch+upsert pro Batch
    //    nebeneinander laufen lassen. Bei ~100 Orders kommt das von ~10s
    //    sequenziell auf ~3s parallel runter.
    const batches: typeof local[] = [];
    for (let i = 0; i < local.length; i += BATCH) {
      batches.push(local.slice(i, i + BATCH));
    }

    const processBatch = async (batch: typeof local) => {
      const ids = batch.map((o) => o.externalId).join(',');
      try {
        await rateLimiter.waitIfNeeded();
        const url = `/admin/api/2024-01/orders.json?ids=${encodeURIComponent(ids)}&status=any&limit=${BATCH}`;
        const res = await this.shopifyApiGet<{ orders: ShopifyOrder[] }>(
          shopDomain,
          accessToken,
          url,
        );
        // Inner fan-out: upserts can run in parallel (each is its own
        // transaction).
        const upserts = (res.orders ?? []).map(async (so) => {
          const localCopy = batch.find((o) => o.externalId === String(so.id));
          const expectedStatus = so.cancelled_at ? 'cancelled' : so.closed_at ? 'closed' : 'open';
          const expectedFulfillment =
            so.fulfillment_status === 'fulfilled' ? 'fulfilled'
            : so.fulfillment_status === 'partial' ? 'partial'
            : 'unfulfilled';
          const drift =
            !localCopy ||
            localCopy.status !== expectedStatus ||
            localCopy.fulfillmentStatus !== expectedFulfillment ||
            localCopy.financialStatus !== so.financial_status;
          checked++;
          if (drift) {
            await this.upsertOrder(orgId, integrationId, so);
            fixed++;
          } else {
            skipped++;
          }
        });
        await Promise.all(upserts);
      } catch (err: any) {
        this.logger.error(`reconcileShippingOrders batch failed: ${err?.message ?? err}`);
      }
    };

    // Worker-Pool: PARALLEL batches gleichzeitig
    const queue = [...batches];
    const workers = Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await processBatch(next);
      }
    });
    await Promise.all(workers);

    this.logger.log(`reconcileShippingOrders: checked=${checked} fixed=${fixed} skipped=${skipped} (of ${local.length} local)`);
    return { checked, fixed, skipped };
  }

  /**
   * Derive best-effort recipient name from a Shopify order payload.
   * Prefers shipping address name; falls back to customer first+last; then billing address.
   */
  private extractRecipientName(shopifyOrder: any): string | null {
    const ship = shopifyOrder.shipping_address;
    if (ship?.name) return String(ship.name).trim();
    const first = ship?.first_name || shopifyOrder.customer?.first_name;
    const last = ship?.last_name || shopifyOrder.customer?.last_name;
    const joined = [first, last].filter(Boolean).join(' ').trim();
    if (joined) return joined;
    const billing = shopifyOrder.billing_address;
    if (billing?.name) return String(billing.name).trim();
    return null;
  }

  // ---------------------------------------------------------------------------
  // Private helpers: Shopify HTTP client
  // ---------------------------------------------------------------------------

  private async shopifyApiGet<T>(
    shopDomain: string,
    accessToken: string,
    path: string,
  ): Promise<T> {
    const rateLimiter = this.getRateLimiter(shopDomain);
    await rateLimiter.waitIfNeeded();

    const url = path.startsWith('http')
      ? path
      : `https://${shopDomain}${path}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(STANDARD_EXTERNAL_TIMEOUT_MS),
    });

    rateLimiter.updateFromHeaders(
      Object.fromEntries(response.headers.entries()),
    );

    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      rateLimiter.handleTooManyRequests(
        retryAfter ? parseFloat(retryAfter) : undefined,
      );
      // Retry once after waiting
      await rateLimiter.waitIfNeeded();
      return this.shopifyApiGet(shopDomain, accessToken, path);
    }

    if (!response.ok) {
      const body = await response.text();
      throw new InternalServerErrorException(
        `Shopify API error ${response.status}: ${body}`,
      );
    }

    return response.json() as Promise<T>;
  }

  private async shopifyApiGetWithPagination<T>(
    shopDomain: string,
    accessToken: string,
    path: string,
  ): Promise<{ data: T; pagination: ShopifyPaginationInfo }> {
    const rateLimiter = this.getRateLimiter(shopDomain);
    await rateLimiter.waitIfNeeded();

    const url = path.startsWith('http')
      ? path
      : `https://${shopDomain}${path}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(STANDARD_EXTERNAL_TIMEOUT_MS),
    });

    rateLimiter.updateFromHeaders(
      Object.fromEntries(response.headers.entries()),
    );

    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      rateLimiter.handleTooManyRequests(
        retryAfter ? parseFloat(retryAfter) : undefined,
      );
      await rateLimiter.waitIfNeeded();
      return this.shopifyApiGetWithPagination(shopDomain, accessToken, path);
    }

    if (!response.ok) {
      const body = await response.text();
      throw new InternalServerErrorException(
        `Shopify API error ${response.status}: ${body}`,
      );
    }

    const pagination = this.parseLinkHeader(
      response.headers.get('Link') ?? '',
    );

    const data = (await response.json()) as T;
    return { data, pagination };
  }

  /**
   * Gemerkte Abfrageform fuer ShopifyQL. -1 = noch unbekannt. Statisch, damit
   * die Ermittlung nur einmal pro Prozess anfaellt.
   */
  private static qlForm: string | null = null;

  /**
   * Ermittelt die Auswahlmenge fuer shopifyqlQuery aus dem Schema.
   *
   * Warum ueberhaupt: zwei Rateversuche sind gescheitert. Erst gab es keinen
   * Typ TableResponse, dann kein Feld rowData auf ShopifyqlTableData. Das
   * Antwortschema unterscheidet sich zwischen API-Versionen, und jeder
   * Rateversuch kostet einen Deploy-Zyklus.
   *
   * Vorgehen: Rueckgabetyp von shopifyqlQuery bestimmen, dessen Felder holen,
   * und fuer objektartige Unterfelder eine Ebene tiefer gehen. Aus den
   * gefundenen Namen wird die Auswahlmenge zusammengesetzt. Ergebnis wird
   * fuer die Laufzeit des Prozesses gemerkt.
   */
  private async ermittleQlForm(
    shopDomain: string,
    accessToken: string,
  ): Promise<{ form: string | null; beschreibung: string }> {
    const frage = async (q: string) =>
      this.shopifyApiPost<any>(shopDomain, accessToken, '/admin/api/2024-01/graphql.json', { query: q });

    const typName = async (name: string): Promise<{
      name: string | null;
      felder: Array<{ name: string; kind: string; sub: string[] }>;
    }> => {
      const a = await frage(`{
        __type(name: "${name}") {
          name
          fields {
            name
            type { kind name ofType { kind name ofType { kind name } } }
          }
        }
      }`);
      const felder = (a?.data?.__type?.fields ?? []).map((f: any) => {
        // LIST/NON_NULL aufwickeln bis zum Kern
        let ty = f.type;
        while (ty?.ofType) ty = ty.ofType;
        return { name: f.name, kind: ty?.kind ?? 'SCALAR', typ: ty?.name ?? '', sub: [] as string[] };
      });
      return { name: a?.data?.__type?.name ?? null, felder };
    };

    try {
      // 1) Rueckgabetyp von shopifyqlQuery finden
      const wurzel = await frage(`{
        __type(name: "QueryRoot") { fields { name type { kind name ofType { kind name } } } }
      }`);
      const feld = (wurzel?.data?.__type?.fields ?? []).find(
        (f: any) => f.name === 'shopifyqlQuery',
      );
      if (!feld) return { form: null, beschreibung: 'shopifyqlQuery existiert nicht' };
      const antwortTyp = feld.type?.name ?? feld.type?.ofType?.name;
      if (!antwortTyp) return { form: null, beschreibung: 'Rueckgabetyp unbekannt' };

      // 2) Felder des Antworttyps
      const antwort = await typName(antwortTyp);
      const tabellenFeld = antwort.felder.find((f: any) => f.kind === 'OBJECT');
      if (!tabellenFeld) {
        return {
          form: null,
          beschreibung: `${antwortTyp} hat kein Objektfeld, nur [${antwort.felder.map((f: any) => f.name).join(',')}]`,
        };
      }

      // 3) Felder der Tabellenstruktur, eine Ebene tiefer
      const tabelle = await typName((tabellenFeld as any).typ);
      const teile: string[] = [];
      for (const f of tabelle.felder as any[]) {
        if (f.kind === 'OBJECT') {
          const unter = await typName(f.typ);
          const skalare = (unter.felder as any[])
            .filter((u) => u.kind !== 'OBJECT')
            .map((u) => u.name);
          if (skalare.length) teile.push(`${f.name} { ${skalare.join(' ')} }`);
        } else {
          teile.push(f.name);
        }
      }
      if (!teile.length) {
        return { form: null, beschreibung: `${(tabellenFeld as any).typ} hat keine nutzbaren Felder` };
      }

      const skalareAntwort = antwort.felder
        .filter((f: any) => f.kind !== 'OBJECT')
        .map((f: any) => f.name);

      const form = `{ ${skalareAntwort.join(' ')} ${tabellenFeld.name} { ${teile.join(' ')} } }`;
      return {
        form,
        beschreibung: `${antwortTyp}.${tabellenFeld.name}:${(tabellenFeld as any).typ} -> ${teile.join(' | ')}`,
      };
    } catch (err: any) {
      return {
        form: null,
        beschreibung: `Schema-Abfrage fehlgeschlagen: ${String(err?.message ?? err).slice(0, 200)}`,
      };
    }
  }

  /**
   * Holt die Umsatz-Aufschluesselung aus SHOPIFYS EIGENER Auswertung.
   *
   * Warum nicht weiter selbst rechnen: jede Kennzahl, die man nachbaut, weicht
   * an irgendeiner Stelle ab. Nachgemessen am 18.09.2026 — links unser
   * Nachbau aus den Rohdaten, rechts Shopify:
   *
   *   Bruttoumsatz           2.655,47   2.617,84
   *   Rabatte                  279,02     232,15
   *   Verkaufsstornierungen     85,68     161,59
   *   Versandgebuehren           36,20      26,96
   *   Gesamtumsatz           2.769,57   2.689,50
   *
   * Die Abweichungen haben verschiedene Ursachen: der Shop rechnet mit
   * Bruttopreisen, Rabatte und Versand tragen Steuer, Versandrabatte wurden
   * doppelt gezaehlt, und "Verkaufsstornierungen" umfasst bei Shopify mehr als
   * klassische Erstattungen. Alle Regeln einzeln nachzubilden hiesse, Shopifys
   * Rechenwerk dauerhaft zu spiegeln — inklusive jeder kuenftigen Aenderung.
   *
   * Deshalb ShopifyQL ueber die Admin-GraphQL-Schnittstelle. Die Zahlen sind
   * damit per Konstruktion identisch, nicht per Nachbau.
   *
   * Voraussetzung ist die Berechtigung read_reports; die Integration besitzt
   * sie (geprueft: scopes enthalten read_reports und read_analytics).
   *
   * Gibt null zurueck, wenn Shopify nicht antwortet oder die Abfrage
   * abgelehnt wird. Der Aufrufer faellt dann auf die eigene Berechnung
   * zurueck — die Seite darf nie leer bleiben, nur weil Shopify gerade
   * nicht erreichbar ist.
   */
  async fetchSalesBreakdown(
    integrationId: string,
    startDate: string,
    endDate: string,
  ): Promise<{
    daten: {
      grossSales: number;
      discounts: number;
      returns: number;
      netSales: number;
      shipping: number;
      taxes: number;
      totalSales: number;
    } | null;
    /**
     * Warum es nicht geklappt hat. Wird bis in die Antwort durchgereicht:
     * das Railway-Log ist im Zweifel nicht zur Hand, und "geht nicht" ohne
     * Grund kostet einen kompletten Deploy-Zyklus zum Nachsehen.
     */
    grund: string | null;
  }> {
    try {
      const integration = await this.prisma.integration.findUniqueOrThrow({
        where: { id: integrationId },
      });
      const { accessToken, shopDomain } = this.decryptCredentials(
        integration.credentials as Record<string, string>,
      );

      // SINCE/UNTIL erwarten Datumsangaben; der Zeitraum ist inklusive.
      const shopifyQl =
        'FROM sales SHOW gross_sales, discounts, sales_reversals, net_sales, ' +
        `shipping_charges, taxes, total_sales SINCE ${startDate} UNTIL ${endDate}`;

      /**
       * Die Auswahlmenge wird aus dem Schema ermittelt, nicht geraten.
       * Zwei Rateversuche sind gescheitert (kein Typ TableResponse, kein Feld
       * rowData) — jeder kostete einen Deploy-Zyklus.
       */
      if (!ShopifyService.qlForm) {
        const { form, beschreibung } = await this.ermittleQlForm(shopDomain, accessToken);
        if (!form) {
          const grund = `Abfrageform nicht ermittelbar: ${beschreibung}`;
          this.logger.warn(grund);
          return { daten: null, grund };
        }
        ShopifyService.qlForm = form;
        this.logger.log(`ShopifyQL-Form ermittelt: ${beschreibung}`);
      }

      const antwort = await this.shopifyApiPost<any>(
        shopDomain, accessToken, '/admin/api/2024-01/graphql.json',
        {
          query: `query Umsatz($ql: String!) { shopifyqlQuery(query: $ql) ${ShopifyService.qlForm} }`,
          variables: { ql: shopifyQl },
        },
      );

      if (antwort.errors?.length) {
        // Form nochmal ermitteln lassen — vielleicht hat sich das Schema geaendert.
        ShopifyService.qlForm = null;
        const grund = `abgelehnt: ${antwort.errors.map((e: any) => e.message).join('; ')}`;
        this.logger.warn(`ShopifyQL ${grund}`);
        return { daten: null, grund };
      }

      const ergebnis = antwort?.data?.shopifyqlQuery;
      const syntax = ergebnis?.parseErrors;
      if (syntax && String(syntax).trim() && String(syntax) !== 'null') {
        const grund = `ShopifyQL-Syntaxfehler: ${String(syntax).slice(0, 300)}`;
        this.logger.warn(grund);
        return { daten: null, grund };
      }

      /**
       * Allgemeine Auswertung: die Feldnamen der Tabellenstruktur sind aus dem
       * Schema gekommen und koennen sich aendern. Statt sie zu hartcodieren
       * werden Spalten und Zeilen an ihrer FORM erkannt — Spalten sind eine
       * Liste von Objekten mit name, Zeilen eine Liste von Listen.
       */
      const tabelle = Object.values(ergebnis ?? {}).find(
        (v) => v && typeof v === 'object' && !Array.isArray(v),
      ) as Record<string, unknown> | undefined;

      if (!tabelle) {
        const grund = 'ShopifyQL lieferte keine Tabellenstruktur';
        this.logger.warn(grund);
        return { daten: null, grund };
      }

      let spalten: string[] = [];
      let zeile: unknown[] | null = null;

      for (const wert of Object.values(tabelle)) {
        if (!Array.isArray(wert) || wert.length === 0) continue;
        const erstes = wert[0];
        if (Array.isArray(erstes)) {
          zeile = erstes as unknown[];
        } else if (erstes && typeof erstes === 'object' && 'name' in (erstes as any)) {
          spalten = (wert as any[]).map((c) => String(c.name));
        }
      }

      if (!spalten.length || !zeile) {
        const grund = `Tabelle unerwartet aufgebaut: felder=[${Object.keys(tabelle).join(',')}], spalten=${spalten.length}, zeile=${zeile ? 'ja' : 'nein'}`;
        this.logger.warn(grund);
        return { daten: null, grund };
      }

      const wert = (name: string): number => {
        const i = spalten.indexOf(name);
        if (i < 0) return 0;
        const n = parseFloat(String((zeile as unknown[])[i] ?? '0'));
        return Number.isFinite(n) ? n : 0;
      };

      // Shopify fuehrt Rabatte und Stornierungen negativ. Unsere Oberflaeche
      // stellt diese Zeilen selbst mit Minus dar, deshalb hier der Betrag.
      return {
        daten: {
          grossSales: wert('gross_sales'),
          discounts: Math.abs(wert('discounts')),
          returns: Math.abs(wert('sales_reversals')),
          netSales: wert('net_sales'),
          shipping: wert('shipping_charges'),
          taxes: wert('taxes'),
          totalSales: wert('total_sales'),
        },
        grund: null,
      };
    } catch (err: any) {
      const grund = `Aufruf fehlgeschlagen: ${String(err?.message ?? err).slice(0, 300)}`;
      this.logger.warn(`ShopifyQL ${grund}`);
      return { daten: null, grund };
    }
  }

  private async shopifyApiPost<T>(
    shopDomain: string,
    accessToken: string,
    path: string,
    body: unknown,
  ): Promise<T> {
    const rateLimiter = this.getRateLimiter(shopDomain);
    await rateLimiter.waitIfNeeded();

    const url = `https://${shopDomain}${path}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(STANDARD_EXTERNAL_TIMEOUT_MS),
    });

    rateLimiter.updateFromHeaders(
      Object.fromEntries(response.headers.entries()),
    );

    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      rateLimiter.handleTooManyRequests(
        retryAfter ? parseFloat(retryAfter) : undefined,
      );
      await rateLimiter.waitIfNeeded();
      return this.shopifyApiPost(shopDomain, accessToken, path, body);
    }

    if (!response.ok) {
      const errorBody = await response.text();
      throw new InternalServerErrorException(
        `Shopify API POST error ${response.status}: ${errorBody}`,
      );
    }

    return response.json() as Promise<T>;
  }

  private async shopifyApiDelete(
    shopDomain: string,
    accessToken: string,
    path: string,
  ): Promise<void> {
    const rateLimiter = this.getRateLimiter(shopDomain);
    await rateLimiter.waitIfNeeded();

    const url = `https://${shopDomain}${path}`;

    const response = await fetch(url, {
      method: 'DELETE',
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(FAST_API_TIMEOUT_MS),
    });

    rateLimiter.updateFromHeaders(
      Object.fromEntries(response.headers.entries()),
    );

    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      rateLimiter.handleTooManyRequests(
        retryAfter ? parseFloat(retryAfter) : undefined,
      );
      await rateLimiter.waitIfNeeded();
      return this.shopifyApiDelete(shopDomain, accessToken, path);
    }

    // 200 or 204 are both OK for DELETE
    if (!response.ok && response.status !== 404) {
      const body = await response.text();
      throw new InternalServerErrorException(
        `Shopify API DELETE error ${response.status}: ${body}`,
      );
    }
  }

  private async exchangeCodeForToken(
    shopDomain: string,
    code: string,
  ): Promise<ShopifyOAuthTokenResponse> {
    const clientId = this.configService.getOrThrow<string>('SHOPIFY_API_KEY');
    const clientSecret = this.configService.getOrThrow<string>(
      'SHOPIFY_API_SECRET',
    );

    const url = `https://${shopDomain}/admin/oauth/access_token`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
      }),
      signal: AbortSignal.timeout(FAST_API_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new InternalServerErrorException(
        `Failed to exchange Shopify OAuth code: ${response.status} ${body}`,
      );
    }

    return response.json() as Promise<ShopifyOAuthTokenResponse>;
  }

  // ---------------------------------------------------------------------------
  // Private helpers: encryption, aggregation, etc.
  // ---------------------------------------------------------------------------

  /**
   * Encrypt credentials before storing in the database.
   * Uses AES-256-GCM with a per-record random IV.
   */
  private encryptCredentials(
    data: Record<string, string>,
  ): Record<string, string> {
    const encryptionKey =
      this.configService.get<string>('CREDENTIALS_ENCRYPTION_KEY') ||
      this.configService.get<string>('ENCRYPTION_KEY') ||
      this.configService.get<string>('API_SECRET');
    if (!encryptionKey) {
      throw new Error('No encryption key configured (CREDENTIALS_ENCRYPTION_KEY or ENCRYPTION_KEY or API_SECRET)');
    }
    // Ensure 32-byte key for AES-256: hash if not already 64 hex chars
    const key = encryptionKey.length === 64
      ? Buffer.from(encryptionKey, 'hex')
      : crypto.createHash('sha256').update(encryptionKey).digest();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    const plaintext = JSON.stringify(data);
    let encrypted = cipher.update(plaintext, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return {
      encrypted,
      iv: iv.toString('hex'),
      authTag,
      algorithm: 'aes-256-gcm',
    };
  }

  /**
   * Mark a Shopify order as fulfilled with tracking info.
   * Uses the modern FulfillmentOrder API (2024-01):
   *   1. GET fulfillment_orders for the order → get fulfillment_order_id
   *   2. POST fulfillments with tracking_info + line_items_by_fulfillment_order
   *
   * Shopify emails the customer automatically (if notify_customer=true) and
   * marks the order as fulfilled/shipped.
   *
   * Fire-and-forget safe: returns { ok, error } — never throws.
   */
  async fulfillOrder(
    orgId: string,
    internalOrderId: string,
    params: {
      trackingNumber: string;
      trackingUrl?: string | null;
      carrierName: string; // e.g. "DHL"
      notifyCustomer?: boolean;
    },
  ): Promise<{ ok: boolean; error?: string; fulfillmentId?: number }> {
    try {
      const order = await this.prisma.order.findFirst({
        where: { id: internalOrderId, orgId },
        select: {
          externalId: true,
          shop: { select: { integrationId: true } },
        },
      });
      if (!order) return { ok: false, error: 'Order not found' };
      if (!order.shop?.integrationId) return { ok: false, error: 'Order has no integration' };

      const integration = await this.prisma.integration.findUnique({
        where: { id: order.shop.integrationId },
      });
      if (!integration || integration.type !== 'shopify') {
        return { ok: false, error: 'Integration is not Shopify' };
      }
      if (integration.status !== 'connected') {
        return { ok: false, error: `Integration status is '${integration.status}', not 'connected'` };
      }

      const { accessToken, shopDomain } = this.decryptCredentials(
        integration.credentials as Record<string, string>,
      );

      // 1) Find fulfillment orders that are still fulfillable
      const foResp = await this.shopifyApiGet<{
        fulfillment_orders: Array<{ id: number; status: string }>;
      }>(
        shopDomain,
        accessToken,
        `/admin/api/2024-01/orders/${order.externalId}/fulfillment_orders.json`,
      );

      const openFOs = (foResp.fulfillment_orders || []).filter((fo) =>
        ['open', 'in_progress', 'scheduled'].includes(fo.status),
      );

      if (openFOs.length === 0) {
        return {
          ok: false,
          error: `No open fulfillment orders — possibly already fulfilled or closed`,
        };
      }

      // 2) Create fulfillment with tracking info — covers ALL open FOs
      const body = {
        fulfillment: {
          message: `Versendet via ${params.carrierName}`,
          notify_customer: params.notifyCustomer ?? true,
          tracking_info: {
            number: params.trackingNumber,
            ...(params.trackingUrl ? { url: params.trackingUrl } : {}),
            company: params.carrierName,
          },
          line_items_by_fulfillment_order: openFOs.map((fo) => ({
            fulfillment_order_id: fo.id,
          })),
        },
      };

      const result = await this.shopifyApiPost<{
        fulfillment?: { id: number };
      }>(shopDomain, accessToken, '/admin/api/2024-01/fulfillments.json', body);

      this.logger.log(
        `Shopify fulfillment created for order ${order.externalId}: fulfillment_id=${result.fulfillment?.id}, tracking=${params.trackingNumber}`,
      );
      return { ok: true, fulfillmentId: result.fulfillment?.id };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      this.logger.warn(`fulfillOrder(${internalOrderId}) failed: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  /**
   * Decrypt credentials retrieved from the database.
   */
  decryptCredentials(
    encryptedData: Record<string, string>,
  ): { accessToken: string; shopDomain: string; scope: string } {
    const encryptionKey =
      this.configService.get<string>('CREDENTIALS_ENCRYPTION_KEY') ||
      this.configService.get<string>('ENCRYPTION_KEY') ||
      this.configService.get<string>('API_SECRET');
    if (!encryptionKey) {
      throw new Error('No encryption key configured');
    }
    const key = encryptionKey.length === 64
      ? Buffer.from(encryptionKey, 'hex')
      : crypto.createHash('sha256').update(encryptionKey).digest();
    const iv = Buffer.from(encryptedData.iv, 'hex');
    const authTag = Buffer.from(encryptedData.authTag, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedData.encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return JSON.parse(decrypted);
  }

  /**
   * Dropshipping-Rueckschreibung: erstellt in Shopify eine Fulfillment mit
   * Tracking-Nummer fuer die angegebenen Order-Line-Items (per Shopify-
   * line_item_id). notifyCustomer=true loest die Versand-Mail an den Kunden aus.
   *
   * Best-effort aus Sicht des Aufrufers: wirft bei Fehler, der Aufrufer
   * entscheidet ueber Wiederholung. Sind keine offenen Fulfillment-Orders mehr
   * vorhanden (bereits versendet), wird 'already_fulfilled' gemeldet.
   */
  async createTrackingFulfillment(
    orgId: string,
    orderExternalId: string,
    opts: {
      trackingNumber: string;
      trackingCompany?: string | null;
      notifyCustomer: boolean;
      lineItemExternalIds: string[];
    },
  ): Promise<{ status: 'fulfilled' | 'already_fulfilled'; fulfillmentId?: string }> {
    const integration = await this.prisma.integration.findFirst({
      where: { orgId, type: 'shopify' },
    });
    if (!integration) {
      throw new Error('Keine Shopify-Integration fuer diese Organisation');
    }
    const { accessToken, shopDomain } = this.decryptCredentials(
      integration.credentials as Record<string, string>,
    );

    const foResp = await this.shopifyApiGet<{ fulfillment_orders: any[] }>(
      shopDomain,
      accessToken,
      `/admin/api/2024-01/orders/${orderExternalId}/fulfillment_orders.json`,
    );

    const wantIds = new Set((opts.lineItemExternalIds ?? []).map((x) => String(x)));
    const groups: Array<{
      fulfillment_order_id: number;
      fulfillment_order_line_items: Array<{ id: number; quantity: number }>;
    }> = [];

    for (const fo of foResp.fulfillment_orders ?? []) {
      if (!['open', 'in_progress', 'scheduled'].includes(fo.status)) continue;
      const items = (fo.line_items ?? [])
        .filter((li: any) => wantIds.size === 0 || wantIds.has(String(li.line_item_id)))
        .map((li: any) => ({ id: li.id, quantity: li.fulfillable_quantity ?? li.quantity ?? 0 }))
        .filter((li: { quantity: number }) => li.quantity > 0);
      if (items.length > 0) {
        groups.push({ fulfillment_order_id: fo.id, fulfillment_order_line_items: items });
      }
    }

    if (groups.length === 0) {
      return { status: 'already_fulfilled' };
    }

    const body = {
      fulfillment: {
        line_items_by_fulfillment_order: groups,
        tracking_info: {
          number: opts.trackingNumber,
          company: opts.trackingCompany || undefined,
        },
        notify_customer: opts.notifyCustomer,
      },
    };

    const res = await this.shopifyApiPost<{ fulfillment: { id: number } }>(
      shopDomain,
      accessToken,
      `/admin/api/2024-01/fulfillments.json`,
      body,
    );
    return { status: 'fulfilled', fulfillmentId: String(res.fulfillment?.id ?? '') };
  }

  /**
   * Enqueue a DailyAggregate recalculation for the given date.
   * Uses a debounce key so rapid successive calls for the same date
   * get deduplicated by BullMQ.
   */
  private async enqueueReaggregation(orgId: string, date: Date): Promise<void> {
    const dateStr = date.toISOString().split('T')[0];
    if (this.aggregationService) {
      try {
        await this.aggregationService.recalculate(orgId, date);
        this.logger.debug(`Reaggregation completed for org=${orgId} date=${dateStr}`);
      } catch (err) {
        this.logger.error(`Reaggregation failed for org=${orgId} date=${dateStr}`, err);
      }
    } else {
      this.logger.warn(
        `AggregationService not available - skipping reaggregation for org=${orgId} date=${dateStr}`,
      );
    }
  }

  /**
   * Parse Shopify's Link header for cursor-based pagination.
   * Format: <https://shop.myshopify.com/admin/api/...?page_info=abc>; rel="next"
   */
  private parseLinkHeader(header: string): ShopifyPaginationInfo {
    const result: ShopifyPaginationInfo = {
      nextPageUrl: null,
      previousPageUrl: null,
    };

    if (!header) return result;

    const parts = header.split(',');
    for (const part of parts) {
      const match = part.match(/<([^>]+)>;\s*rel="(next|previous)"/);
      if (match) {
        const [, url, rel] = match;
        if (rel === 'next') {
          result.nextPageUrl = url;
        } else if (rel === 'previous') {
          result.previousPageUrl = url;
        }
      }
    }

    return result;
  }

  /**
   * Normalize a shop domain to the canonical .myshopify.com form.
   */
  private normalizeShopDomain(shop: string): string {
    let domain = shop.trim().toLowerCase();
    domain = domain.replace(/^https?:\/\//, '');
    domain = domain.replace(/\/$/, '');
    if (!domain.includes('.')) {
      domain = `${domain}.myshopify.com`;
    }
    return domain;
  }

  /**
   * Get or create a rate limiter instance per shop domain.
   */
  private getRateLimiter(shopDomain: string): ShopifyRateLimiter {
    let limiter = this.rateLimiters.get(shopDomain);
    if (!limiter) {
      limiter = new ShopifyRateLimiter();
      this.rateLimiters.set(shopDomain, limiter);
    }
    return limiter;
  }

  // =========================================================================
  // Kundenservice (CS) — Lese-/Schreibzugriffe über die BESTEHENDE Integration.
  // Reine Erweiterung (keine Parallel-Integration): nutzt dieselbe
  // Integration-Tabelle, decryptCredentials und den vorhandenen HTTP-Client.
  // =========================================================================

  /** Zugangsdaten der bestehenden Shopify-Integration (oder null, wenn nicht verbunden). */
  private async csCreds(orgId: string): Promise<{ accessToken: string; shopDomain: string } | null> {
    const integration = await this.prisma.integration.findFirst({ where: { orgId, type: 'shopify' } });
    if (!integration || integration.status !== 'connected') return null;
    try {
      const { accessToken, shopDomain } = this.decryptCredentials(integration.credentials as Record<string, string>);
      return { accessToken, shopDomain };
    } catch {
      return null;
    }
  }

  private csMapOrder(o: any) {
    const f = (o.fulfillments ?? []).map((x: any) => ({
      status: x.status ?? null,
      shipmentStatus: x.shipment_status ?? null,
      trackingNumber: (x.tracking_numbers && x.tracking_numbers[0]) ?? x.tracking_number ?? null,
      trackingUrl: (x.tracking_urls && x.tracking_urls[0]) ?? x.tracking_url ?? null,
      trackingCompany: x.tracking_company ?? null,
      createdAt: x.created_at ?? null,
    }));
    const a = o.shipping_address ?? null;
    // Bestellpositionen (nur lesend, bereits in der Standard-Order-Antwort enthalten) —
    // damit Lea/Grokbot erkennen, WELCHE Produkte bestellt wurden und welche Positionen
    // bereits versendet sind (z. B. Sonderregel KC-0181 zu 3D-Stift-Versandverzögerung).
    const items = (o.line_items ?? []).map((li: any) => ({
      title: li.title ?? li.name ?? null,
      variant: li.variant_title ?? null,
      sku: li.sku ?? null,
      quantity: li.quantity ?? null,
      fulfillableQuantity: li.fulfillable_quantity ?? null,
      fulfillmentStatus: li.fulfillment_status ?? null, // null | partial | fulfilled
      productId: li.product_id != null ? String(li.product_id) : null,
      variantId: li.variant_id != null ? String(li.variant_id) : null,
    }));
    return {
      id: String(o.id),
      name: o.name ?? null,
      createdAt: o.created_at ?? null,
      email: o.email ?? o.contact_email ?? null,
      customerName: a?.name ?? ([o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(' ') || null),
      financialStatus: o.financial_status ?? null,
      fulfillmentStatus: o.fulfillment_status ?? null,
      cancelledAt: o.cancelled_at ?? null,
      totalPrice: o.total_price ?? null,
      currency: o.currency ?? null,
      lineItems: items,
      lineItemCount: items.length,
      fulfillments: f,
      shippingAddress: a
        ? { name: a.name ?? null, company: a.company ?? null, address1: a.address1 ?? null, address2: a.address2 ?? null, zip: a.zip ?? null, city: a.city ?? null, province: a.province ?? null, country: a.country ?? null, countryCode: a.country_code ?? null, phone: a.phone ?? null }
        : null,
    };
  }

  /** CS: Bestellungen anhand Bestellnummer ODER E-Mail finden (nur lesend). */
  async csFindOrders(orgId: string, q: { orderNumber?: string; email?: string; limit?: number }): Promise<{ connected: boolean; orders: any[] }> {
    const creds = await this.csCreds(orgId);
    if (!creds) return { connected: false, orders: [] };
    const limit = Math.min(Math.max(q.limit ?? 10, 1), 50);
    if (q.orderNumber) {
      // Bestätigungs-/Bestellnummer robust suchen: der Shopify-`name`-Filter ist ein EXAKTER Treffer auf
      // den Bestellnamen (meist "#111206"). Eine vom Kunden genannte Nummer ("111206", "Bestellung 111206")
      // muss daher sowohl ohne als auch mit '#' probiert werden → einheitliche Treffer wie bei order-status.
      const raw = q.orderNumber.trim().replace(/^bestellung\s*/i, '').trim();
      const noHash = raw.replace(/^#/, '');
      const candidates = raw.startsWith('#') ? [raw, noHash] : [raw, `#${noHash}`];
      const seen = new Map<string, any>();
      for (const name of candidates) {
        if (!name) continue;
        const p = new URLSearchParams({ status: 'any', limit: String(limit), name });
        const data = await this.shopifyApiGet<{ orders: any[] }>(creds.shopDomain, creds.accessToken, `/admin/api/2024-01/orders.json?${p.toString()}`);
        for (const o of data.orders ?? []) seen.set(String(o.id), o);
        if (seen.size) break; // erster Kandidat mit Treffer gewinnt (kein überflüssiger zweiter Aufruf)
      }
      // §16 FALLBACK: der REST-`name`-Filter findet ÄLTERE Bestellungen (z. B. aus Vorjahren) nicht zuverlässig.
      // Bleibt die REST-Suche ohne Treffer, über die GraphQL-Admin-API nach dem exakten Bestellnamen suchen
      // (findet auch historische Bestellungen) und die gefundene(n) Bestellung(en) anschließend per REST
      // vollständig laden → einheitliche Abbildung über csMapOrder (nur lesend, keine zusätzlichen Rechte).
      if (!seen.size) {
        try {
          const gql = `{ orders(first: ${limit}, query: ${JSON.stringify(`name:#${noHash}`)}) { edges { node { legacyResourceId } } } }`;
          const resp = await this.shopifyApiPost<any>(creds.shopDomain, creds.accessToken, '/admin/api/2024-01/graphql.json', { query: gql });
          const ids = ((resp?.data?.orders?.edges ?? []) as any[])
            .map((e) => String(e?.node?.legacyResourceId ?? '').replace(/[^0-9]/g, ''))
            .filter(Boolean);
          for (const id of ids.slice(0, limit)) {
            try {
              const data = await this.shopifyApiGet<{ order: any }>(creds.shopDomain, creds.accessToken, `/admin/api/2024-01/orders/${id}.json`);
              if (data?.order) seen.set(String(data.order.id), data.order);
            } catch { /* einzelne Bestellung nicht ladbar → überspringen */ }
          }
        } catch { /* GraphQL-Fallback best-effort */ }
      }
      return { connected: true, orders: [...seen.values()].map((o) => this.csMapOrder(o)) };
    }
    if (q.email) {
      const params = new URLSearchParams({ status: 'any', limit: String(limit), email: q.email.trim().toLowerCase() });
      const data = await this.shopifyApiGet<{ orders: any[] }>(creds.shopDomain, creds.accessToken, `/admin/api/2024-01/orders.json?${params.toString()}`);
      return { connected: true, orders: (data.orders ?? []).map((o) => this.csMapOrder(o)) };
    }
    return { connected: true, orders: [] };
  }

  /** CS: Einzelne Bestellung mit Status/Zahlung/Versand/Tracking/Lieferadresse (nur lesend). */
  async csGetOrderStatus(orgId: string, orderExternalId: string): Promise<{ connected: boolean; order: any | null }> {
    const creds = await this.csCreds(orgId);
    if (!creds) return { connected: false, order: null };
    const id = String(orderExternalId).replace(/[^0-9]/g, '');
    if (!id) return { connected: true, order: null };
    try {
      const data = await this.shopifyApiGet<{ order: any }>(creds.shopDomain, creds.accessToken, `/admin/api/2024-01/orders/${id}.json`);
      return { connected: true, order: data.order ? this.csMapOrder(data.order) : null };
    } catch {
      return { connected: true, order: null };
    }
  }

  /**
   * CS: Lieferadresse einer Bestellung ändern (ECHTER Schreibzugriff, write_orders-Scope nötig).
   * Wird AUSSCHLIESSLICH von der zentralen Freigabekontrolle (cs-approval) im Produktivbetrieb
   * aufgerufen — niemals direkt von Bots und nicht während der Tests (Gate simuliert).
   */
  async csUpdateShippingAddress(orgId: string, orderExternalId: string, address: Record<string, any>): Promise<{ ok: boolean; order?: any; error?: string }> {
    const creds = await this.csCreds(orgId);
    if (!creds) return { ok: false, error: 'not_connected' };
    const id = String(orderExternalId).replace(/[^0-9]/g, '');
    if (!id) return { ok: false, error: 'invalid_order_id' };
    const shipping_address: Record<string, any> = {};
    for (const k of ['name', 'company', 'address1', 'address2', 'zip', 'city', 'province', 'country', 'country_code', 'phone']) {
      if (address[k] != null) shipping_address[k] = address[k];
    }
    try {
      const data = await this.shopifyApiPut<{ order: any }>(creds.shopDomain, creds.accessToken, `/admin/api/2024-01/orders/${id}.json`, { order: { id: Number(id), shipping_address } });
      return { ok: true, order: data.order ? this.csMapOrder(data.order) : undefined };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 200) };
    }
  }

  /**
   * CS: Eintrag in die Shopify-Bestellnotiz (Order-Note-Feld) ergänzen — ECHTER Schreibzugriff über die
   * offizielle GraphQL Admin API (orderUpdate), write_orders-Scope nötig. Wird AUSSCHLIESSLICH von der
   * zentralen Freigabekontrolle (cs-approval) aufgerufen, niemals direkt von Bots.
   *
   * Regeln (laut Auftrag):
   *  - Bestehende Notiz bleibt VOLLSTÄNDIG erhalten; der neue Eintrag wird ANGEHÄNGT, nie überschrieben.
   *  - Doppelte Einträge verhindern: enthält die aktuelle Notiz den eindeutigen `marker` bereits →
   *    kein erneutes Schreiben (alreadyPresent).
   *  - Gleichzeitige Änderungen berücksichtigen: die Notiz wird UNMITTELBAR vor dem Schreiben frisch
   *    gelesen und der neue Eintrag darauf aufgesetzt (minimales Fenster; das Note-Feld kennt kein CAS).
   *  - Nach dem Schreiben wird per Re-Read verifiziert, dass der Eintrag tatsächlich gespeichert wurde.
   */
  async csAddOrderNote(orgId: string, orderExternalId: string, entry: { marker: string; text: string }): Promise<{ ok: boolean; alreadyPresent?: boolean; note?: string; error?: string; scopeMissing?: boolean }> {
    const creds = await this.csCreds(orgId);
    if (!creds) return { ok: false, error: 'not_connected' };
    const id = String(orderExternalId).replace(/[^0-9]/g, '');
    if (!id) return { ok: false, error: 'invalid_order_id' };
    const gid = `gid://shopify/Order/${id}`;
    const gql = async (query: string, variables: any) =>
      this.shopifyApiPost<any>(creds.shopDomain, creds.accessToken, '/admin/api/2024-01/graphql.json', { query, variables });
    const permission = (e: any) => {
      const msg = JSON.stringify(e ?? '').toLowerCase();
      return msg.includes('access denied') || msg.includes('write_orders') || msg.includes('not approved') || msg.includes('merchant');
    };
    try {
      // 1. Notiz FRISCH lesen (unmittelbar vor dem Schreiben → gleichzeitige Änderungen berücksichtigen)
      const read = await gql('query($id:ID!){order(id:$id){id note}}', { id: gid });
      if (read?.errors?.length) return { ok: false, error: JSON.stringify(read.errors).slice(0, 200), scopeMissing: permission(read.errors) };
      if (!read?.data?.order) return { ok: false, error: 'order_not_found' };
      const existing: string = read.data.order.note ?? '';
      // 2. Dubletten verhindern
      if (existing && existing.includes(entry.marker)) return { ok: true, alreadyPresent: true, note: existing };
      // 3. Anhängen (bestehende Notiz bleibt vollständig erhalten)
      let newNote = existing && existing.trim().length ? `${existing}\n${entry.text}` : entry.text;
      if (newNote.length > 65000) newNote = newNote.slice(newNote.length - 65000); // Shopify-Limit (~65535) absichern
      // 4. Schreiben
      const upd = await gql('mutation($input:OrderInput!){orderUpdate(input:$input){order{id note} userErrors{field message}}}', { input: { id: gid, note: newNote } });
      if (upd?.errors?.length) return { ok: false, error: JSON.stringify(upd.errors).slice(0, 200), scopeMissing: permission(upd.errors) };
      const userErrors = upd?.data?.orderUpdate?.userErrors ?? [];
      if (userErrors.length) return { ok: false, error: userErrors.map((u: any) => u.message).join('; ').slice(0, 200), scopeMissing: permission(userErrors) };
      // 5. Verifizieren (Re-Read): ist der Eintrag jetzt tatsächlich gespeichert?
      const verify = await gql('query($id:ID!){order(id:$id){id note}}', { id: gid });
      const finalNote: string = verify?.data?.order?.note ?? upd?.data?.orderUpdate?.order?.note ?? '';
      if (!finalNote.includes(entry.marker)) return { ok: false, error: 'verifikation_fehlgeschlagen', note: finalNote };
      return { ok: true, note: finalNote };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 200), scopeMissing: permission(String(e?.message ?? e)) };
    }
  }

  /** CS: prüft, ob der write_orders-Scope tatsächlich erteilt ist (für die Freigabekontrolle). */
  async csHasWriteOrders(orgId: string): Promise<boolean> {
    const r = await this.csTestConnection(orgId);
    return !!r.writeOrdersGranted;
  }

  /**
   * CS: Verbindungstest (nur lesend). Prüft Shop-Erreichbarkeit (shop.json) und liest die
   * TATSÄCHLICH erteilten OAuth-Scopes (access_scopes.json) — authoritativ, nicht der gespeicherte Stand.
   */
  async csTestConnection(orgId: string): Promise<{ connected: boolean; shopName?: string; domain?: string; grantedScopes?: string[]; writeOrdersGranted?: boolean; error?: string }> {
    const creds = await this.csCreds(orgId);
    if (!creds) return { connected: false, error: 'not_connected' };
    try {
      const shop = await this.shopifyApiGet<{ shop: { name?: string; myshopify_domain?: string; domain?: string } }>(creds.shopDomain, creds.accessToken, '/admin/api/2024-01/shop.json');
      let grantedScopes: string[] = [];
      try {
        const sc = await this.shopifyApiGet<{ access_scopes: Array<{ handle: string }> }>(creds.shopDomain, creds.accessToken, '/admin/oauth/access_scopes.json');
        grantedScopes = (sc.access_scopes ?? []).map((s) => s.handle);
      } catch { /* access_scopes optional; Scopes bleiben leer */ }
      return {
        connected: true,
        shopName: shop.shop?.name,
        domain: shop.shop?.myshopify_domain ?? shop.shop?.domain ?? creds.shopDomain,
        grantedScopes,
        writeOrdersGranted: grantedScopes.includes('write_orders'),
      };
    } catch (e: any) {
      return { connected: false, error: String(e?.message ?? e).slice(0, 200) };
    }
  }

  private async shopifyApiPut<T>(shopDomain: string, accessToken: string, path: string, body: unknown): Promise<T> {
    const rateLimiter = this.getRateLimiter(shopDomain);
    await rateLimiter.waitIfNeeded();
    const response = await fetch(`https://${shopDomain}${path}`, {
      method: 'PUT',
      headers: { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(STANDARD_EXTERNAL_TIMEOUT_MS),
    });
    rateLimiter.updateFromHeaders(Object.fromEntries(response.headers.entries()));
    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      rateLimiter.handleTooManyRequests(retryAfter ? parseFloat(retryAfter) : undefined);
      await rateLimiter.waitIfNeeded();
      return this.shopifyApiPut(shopDomain, accessToken, path, body);
    }
    if (!response.ok) {
      const errorBody = await response.text();
      throw new InternalServerErrorException(`Shopify API PUT error ${response.status}: ${errorBody}`);
    }
    return response.json() as Promise<T>;
  }
}
