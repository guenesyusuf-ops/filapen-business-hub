import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { isIgnorableLine, setEquals, MatchLine } from './ds-matching';

export interface DsSyncResult {
  scanned: number;
  created: number;
  updated: number;
}

interface RuleDef {
  id: string;
  mode: string; // 'subset' | 'exact'
  skus: Set<string>;
  partnerIds: string[];
}

/**
 * Kern des Dropshipping-Sync (Phase 1.5 — regelbasiert).
 *
 * Liest ausschliesslich die bereits lokal synchronisierten Shopify-Bestellungen
 * und stellt die passenden dem/den Dropshipper(n) bereit. Schreibt NUR in
 * ds_*-Tabellen.
 *
 * Matching ueber Regeln (ds_rules). Jede Regel hat einen Modus:
 *   - 'subset': Bestellung passt, wenn ALLE ihre Produkte aus der SKU-Menge der
 *     Regel stammen (kein fremdes Produkt, Menge egal).
 *   - 'exact':  Bestellung passt nur, wenn ihre Produkt-Menge GENAU der SKU-Menge
 *     der Regel entspricht.
 * Eine Bestellung wird uebernommen, sobald sie zu IRGENDEINER aktiven Regel passt.
 * Positionen ohne SKU gelten als "fremd" und schliessen eine Bestellung aus.
 *
 * Partner-Sichtbarkeit (ds_order_partners): Jede Regel kann MEHREREN Dropshippern
 * zugewiesen sein. Eine Bestellung wird fuer die Vereinigung der Partner ALLER
 * Regeln sichtbar, zu denen sie passt. Hat keine passende Regel einen Partner,
 * faellt der Sync auf den einzigen aktiven Partner zurueck (falls es genau einen
 * gibt), damit Einfach-Setups weiter ohne Zuweisung funktionieren.
 */
@Injectable()
export class DropshippingSyncService {
  private readonly logger = new Logger(DropshippingSyncService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** SKU → Bild-URL fuer eine Menge SKUs (Variante, sonst Produkt). */
  private async buildImageMap(orgId: string, skus: string[]): Promise<Map<string, string | null>> {
    const map = new Map<string, string | null>();
    if (skus.length === 0) return map;
    const variants = await this.prisma.productVariant.findMany({
      where: { orgId, sku: { in: skus } },
      select: { sku: true, imageUrl: true, product: { select: { imageUrl: true } } },
    });
    for (const v of variants) {
      if (!v.sku) continue;
      if (!map.has(v.sku)) map.set(v.sku, v.imageUrl ?? v.product?.imageUrl ?? null);
    }
    return map;
  }

  private async loadRules(orgId: string): Promise<RuleDef[]> {
    const rules = await this.prisma.dsRule.findMany({
      where: { orgId, active: true },
      select: {
        id: true, mode: true,
        skus: { select: { sku: true } },
        partners: { select: { partnerId: true } },
      },
    });
    return rules
      .map((r) => ({
        id: r.id,
        mode: r.mode,
        skus: new Set(r.skus.map((s) => s.sku)),
        partnerIds: r.partners.map((p) => p.partnerId),
      }))
      .filter((r) => r.skus.size > 0);
  }

  /**
   * Liefert ALLE Regeln, zu denen die Bestellung passt. Versand-/Rabatt-Pseudo-
   * Positionen werden ignoriert (zaehlen nicht als Produkt). Positionen ohne SKU
   * schliessen die Bestellung aus.
   */
  private matchingRules(allLineItems: Array<MatchLine>, rules: RuleDef[]): RuleDef[] {
    const lineItems = allLineItems.filter((li) => !isIgnorableLine(li));
    if (lineItems.some((li) => !li.sku)) return [];
    const skusInOrder = new Set<string>(lineItems.map((li) => li.sku as string));
    if (skusInOrder.size === 0) return [];
    const matched: RuleDef[] = [];
    for (const rule of rules) {
      if (rule.mode === 'exact') {
        if (setEquals(skusInOrder, rule.skus)) matched.push(rule);
      } else {
        let ok = true;
        for (const s of skusInOrder) if (!rule.skus.has(s)) { ok = false; break; }
        if (ok) matched.push(rule);
      }
    }
    return matched;
  }

  /** Partner-Vereinigung passender Regeln; Fallback auf Solo-Partner. */
  private resolveTargetPartners(matched: RuleDef[], soloPartnerId: string | null): string[] {
    const set = new Set<string>();
    for (const r of matched) for (const pid of r.partnerIds) set.add(pid);
    if (set.size === 0 && soloPartnerId) set.add(soloPartnerId);
    return [...set];
  }

  async syncOrg(orgId: string, trigger: 'cron' | 'manual' | 'initial'): Promise<DsSyncResult> {
    const log = await this.prisma.dsSyncLog.create({ data: { orgId, trigger, status: 'ok' } });

    let scanned = 0;
    let created = 0;
    let updated = 0;

    try {
      const rules = await this.loadRules(orgId);

      if (rules.length > 0) {
        const union = new Set<string>();
        for (const r of rules) for (const s of r.skus) union.add(s);
        const unionArr = [...union];

        const imageMap = await this.buildImageMap(orgId, unionArr);
        const soloPartnerId = await this.resolveSoloPartner(orgId);

        const orders = await this.prisma.order.findMany({
          where: {
            orgId,
            status: { not: 'cancelled' },
            financialStatus: 'paid',
            fulfillmentStatus: { in: ['unfulfilled', 'partial'] },
            lineItems: { some: { sku: { in: unionArr } } },
          },
          include: { lineItems: true },
        });
        scanned = orders.length;

        const matchedExternalIds: string[] = [];
        for (const o of orders) {
          const matched = this.matchingRules(o.lineItems, rules);
          if (matched.length === 0) continue;
          matchedExternalIds.push(o.externalId);
          // Treffer: Dropship-Positionen = alle echten Produkt-Positionen
          // (Versandzeilen ausgenommen).
          const dropItems = o.lineItems.filter((li: any) => !isIgnorableLine(li));
          const up = await this.upsertDsOrder(orgId, o, dropItems, imageMap);
          if (up.outcome === 'created') created++;
          else if (up.outcome === 'updated') updated++;

          const target = this.resolveTargetPartners(matched, soloPartnerId);
          await this.reconcileOrderPartners(orgId, up.dsOrderId, up.status, target);
        }

        // Veraltete Regel-Treffer aufraeumen: ds_orders, die der Dropshipper noch
        // nicht angefasst hat (status 'new') und die per Regel entstanden sind,
        // aber nicht mehr matchen. Manuelle Importe ('manual') bleiben unberuehrt.
        await this.prisma.dsOrder.deleteMany({
          where: {
            orgId, status: 'new', source: 'rule',
            orderExternalId: { notIn: matchedExternalIds.length ? matchedExternalIds : ['__none__'] },
          },
        });
      }

      await this.prisma.dsSyncLog.update({
        where: { id: log.id },
        data: { finishedAt: new Date(), ordersScanned: scanned, ordersCreated: created, ordersUpdated: updated, status: 'ok' },
      });
      return { scanned, created, updated };
    } catch (err: any) {
      this.logger.error(`Dropshipping-Sync fuer Org ${orgId} fehlgeschlagen`, err);
      await this.prisma.dsSyncLog.update({
        where: { id: log.id },
        data: { finishedAt: new Date(), status: 'error', error: String(err?.message ?? err).slice(0, 2000) },
      });
      throw err;
    }
  }

  /**
   * Manueller Import einer Bestellung per Bestellnummer — ignoriert die Regeln
   * fuer die Auswahl (Override). Dem Dropshipper werden NUR die Dropship-Produkte
   * gezeigt (SKUs, die in irgendeiner Regel vorkommen); gibt es noch keine Regeln,
   * alle. Partner-Sichtbarkeit: Partner passender Regeln, sonst Solo-Partner,
   * sonst alle aktiven Partner (damit die bewusst importierte Bestellung nicht
   * unsichtbar bleibt).
   */
  async importByOrderNumber(orgId: string, orderNumber: string): Promise<{ id: string; itemCount: number }> {
    const num = orderNumber.trim().replace(/^#/, '');
    if (!num) throw new BadRequestException('Bestellnummer fehlt');

    const order = await this.prisma.order.findFirst({
      where: { orgId, orderNumber: num },
      include: { lineItems: true },
    });
    if (!order) throw new NotFoundException(`Bestellung #${num} nicht gefunden`);

    const rules = await this.loadRules(orgId);
    const union = new Set<string>();
    for (const r of rules) for (const s of r.skus) union.add(s);

    // Versandzeilen nie als Artikel; dann nur Dropship-Produkte (SKU in Regel-Union).
    const realItems = order.lineItems.filter((li) => !isIgnorableLine(li));
    const dropItems = union.size > 0
      ? realItems.filter((li) => li.sku && union.has(li.sku))
      : realItems;

    if (dropItems.length === 0) {
      throw new BadRequestException(
        'Diese Bestellung enthaelt keine Dropship-Produkte (keine SKU passt zu einer Regel).',
      );
    }

    const imageMap = await this.buildImageMap(orgId, dropItems.map((li) => li.sku!).filter(Boolean));
    const up = await this.upsertDsOrder(orgId, order, dropItems, imageMap, 'manual');

    // Partner bestimmen: passende Regeln → Solo → alle aktiven Partner.
    const soloPartnerId = await this.resolveSoloPartner(orgId);
    let target = this.resolveTargetPartners(this.matchingRules(order.lineItems, rules), soloPartnerId);
    if (target.length === 0) {
      const active = await this.prisma.dsPartner.findMany({ where: { orgId, active: true }, select: { id: true } });
      target = active.map((p) => p.id);
    }
    await this.reconcileOrderPartners(orgId, up.dsOrderId, up.status, target);

    await this.prisma.dsAuditLog.create({
      data: { orgId, actorType: 'user', action: 'manual_import', dsOrderId: up.dsOrderId, detail: { orderNumber: num } },
    });
    return { id: up.dsOrderId, itemCount: dropItems.length };
  }

  private async resolveSoloPartner(orgId: string): Promise<string | null> {
    const partners = await this.prisma.dsPartner.findMany({
      where: { orgId, active: true }, select: { id: true }, take: 2,
    });
    return partners.length === 1 ? partners[0].id : null;
  }

  /**
   * Gleicht die Partner-Zuordnungen einer Bestellung an die Zielmenge an.
   * Fehlende werden ergaenzt; entzogen wird nur bei noch unangetasteten
   * Bestellungen (status 'new'), damit laufende Vorgaenge nicht gestoert werden.
   */
  private async reconcileOrderPartners(
    orgId: string, dsOrderId: string, status: string, targetPartnerIds: string[],
  ): Promise<void> {
    const existing = await this.prisma.dsOrderPartner.findMany({
      where: { dsOrderId }, select: { partnerId: true },
    });
    const existingSet = new Set(existing.map((e) => e.partnerId));
    const targetSet = new Set(targetPartnerIds);

    const toAdd = targetPartnerIds.filter((p) => !existingSet.has(p));
    if (toAdd.length) {
      await this.prisma.dsOrderPartner.createMany({
        data: toAdd.map((partnerId) => ({ orgId, dsOrderId, partnerId })),
        skipDuplicates: true,
      });
    }

    if (status === 'new') {
      const toRemove = [...existingSet].filter((p) => !targetSet.has(p));
      if (toRemove.length) {
        await this.prisma.dsOrderPartner.deleteMany({
          where: { dsOrderId, partnerId: { in: toRemove } },
        });
      }
    }
  }

  private async upsertDsOrder(
    orgId: string,
    o: any,
    dropItems: Array<any>,
    imageMap: Map<string, string | null>,
    source: 'rule' | 'manual' = 'rule',
  ): Promise<{ outcome: 'created' | 'updated' | 'skipped'; dsOrderId: string; status: string }> {
    const existing = await this.prisma.dsOrder.findUnique({
      where: { orgId_orderExternalId: { orgId, orderExternalId: o.externalId } },
      select: { id: true, status: true },
    });

    if (!existing) {
      const createdOrder = await this.prisma.dsOrder.create({
        data: {
          orgId,
          orderId: o.id,
          orderExternalId: o.externalId,
          orderNumber: o.orderNumber,
          placedAt: o.placedAt,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          customerEmail: o.customerEmail,
          shippingAddress: (o.shippingAddress as any) ?? undefined,
          countryCode: o.countryCode,
          source,
          status: 'new',
          items: {
            create: dropItems.map((li) => ({
              orgId,
              sku: li.sku,
              title: li.title,
              quantity: li.quantity,
              imageUrl: li.sku ? imageMap.get(li.sku) ?? null : null,
              lineItemExternalId: li.externalId,
            })),
          },
        },
        select: { id: true },
      });
      return { outcome: 'created', dsOrderId: createdOrder.id, status: 'new' };
    }

    // Nur auffrischen, solange der Dropshipper noch nichts getan hat.
    if (existing.status === 'new') {
      await this.prisma.dsOrder.update({
        where: { id: existing.id },
        data: {
          orderId: o.id,
          orderNumber: o.orderNumber,
          placedAt: o.placedAt,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          customerEmail: o.customerEmail,
          shippingAddress: (o.shippingAddress as any) ?? undefined,
          countryCode: o.countryCode,
          // Manueller Import markiert als 'manual' (schuetzt vor Auto-Cleanup);
          // der Regel-Sync laesst die Herkunft unveraendert.
          source: source === 'manual' ? 'manual' : undefined,
        },
      });
      for (const li of dropItems) {
        await this.prisma.dsOrderItem.upsert({
          where: { dsOrderId_lineItemExternalId: { dsOrderId: existing.id, lineItemExternalId: li.externalId } },
          create: {
            orgId, dsOrderId: existing.id, sku: li.sku, title: li.title, quantity: li.quantity,
            imageUrl: li.sku ? imageMap.get(li.sku) ?? null : null, lineItemExternalId: li.externalId,
          },
          update: { sku: li.sku, title: li.title, quantity: li.quantity, imageUrl: li.sku ? imageMap.get(li.sku) ?? null : null },
        });
      }
      const keep = dropItems.map((li) => li.externalId);
      await this.prisma.dsOrderItem.deleteMany({
        where: { dsOrderId: existing.id, lineItemExternalId: { notIn: keep.length ? keep : ['__none__'] } },
      });
    }
    return { outcome: 'updated', dsOrderId: existing.id, status: existing.status };
  }
}
