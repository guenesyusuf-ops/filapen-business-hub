import { PrismaService } from '../../prisma/prisma.service';

/**
 * Altersgrenze: Kundenanfragen, deren LETZTE echte Kundennachricht älter als N Tage ist, werden
 * nicht mehr bearbeitet/beantwortet. Dynamisch (rollierendes Fenster relativ zu jetzt), für beide
 * Postfächer. Maßgeblich ist lastCustomerMessageAt (tatsächliches Eingangsdatum), NICHT Import-/
 * Erstelldatum. Per Env übersteuerbar. Schreibt ein Ticket erneut, rückt lastCustomerMessageAt vor
 * → es wird automatisch wieder bearbeitbar.
 */
export const CS_MAX_TICKET_AGE_DAYS = Math.max(1, parseInt(process.env.CS_MAX_TICKET_AGE_DAYS ?? '30', 10) || 30);
export function ticketAgeCutoff(): Date {
  return new Date(Date.now() - CS_MAX_TICKET_AGE_DAYS * 86400000);
}

/**
 * Wartezeit-Anker je Ticket = Zeitpunkt der ERSTEN noch unbeantworteten Kundennachricht.
 *
 * Verbindliche Regeln (Grokbot-Korrektur):
 *  - Die 60-Minuten-Frist läuft ab der ERSTEN noch offenen Kundennachricht — NICHT ab der letzten.
 *  - Weitere Nachfragen zum selben (noch offenen) Anliegen setzen die Frist NICHT zurück.
 *  - Nach einer bereits gesendeten Antwort (oder Ticket-Abschluss) beginnt die nächste
 *    Kundennachricht eine NEUE Frist.
 *
 * Diese Funktion ist die EINZIGE Berechnungsgrundlage für Freigabekontrolle
 * (cs-approval.requestExecution) UND Scheduler (cs-scheduler.enqueueDueExecutions),
 * damit beide garantiert identisch rechnen.
 */
export type WaitAnchorTicket = {
  id: string;
  firstMessageAt: Date | null;
  lastCustomerMessageAt: Date | null;
  createdAt?: Date | null;
  resolvedAt?: Date | null;
};

export async function waitAnchorsByTicket(
  prisma: PrismaService,
  orgId: string,
  tickets: WaitAnchorTicket[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = tickets.map((t) => t.id);
  if (!ids.length) return out;

  // Letzte erfolgreich GESENDETE Kundenantwort je Ticket = Rundengrenze.
  const sends = await prisma.csExecution.findMany({
    where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' },
    select: { ticketId: true, completedAt: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  const lastAnswer = new Map<string, number>();
  for (const e of sends) {
    if (e.ticketId && !lastAnswer.has(e.ticketId)) lastAnswer.set(e.ticketId, (e.completedAt ?? e.createdAt).getTime());
  }

  // Alle eingehenden Kundennachrichten (aufsteigend) — zur Bestimmung der ersten offenen Nachricht.
  const msgs = await prisma.csTicketMessage.findMany({
    where: { orgId, ticketId: { in: ids }, direction: 'inbound' },
    select: { ticketId: true, receivedAt: true, createdAt: true },
    orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }],
  });
  const inboundByTicket = new Map<string, number[]>();
  for (const m of msgs) {
    const at = (m.receivedAt ?? m.createdAt).getTime();
    const arr = inboundByTicket.get(m.ticketId);
    if (arr) arr.push(at);
    else inboundByTicket.set(m.ticketId, [at]);
  }

  for (const t of tickets) {
    // Rundengrenze: alles bis zur letzten Antwort ODER bis zum Abschluss gilt als erledigt.
    const base = Math.max(
      lastAnswer.get(t.id) ?? 0,
      t.resolvedAt ? t.resolvedAt.getTime() : 0,
    );

    let anchor: number | null = null;
    const inbound = inboundByTicket.get(t.id);
    if (inbound && inbound.length) {
      // ERSTE eingehende Nachricht NACH der Rundengrenze = erste offene Nachricht dieser Runde.
      for (const at of inbound) {
        if (at > base) { anchor = at; break; }
      }
    }

    if (anchor == null) {
      // Fallback für Tickets ohne Nachrichtendatensätze (z. B. simulierte Tickets):
      //  - firstMessageAt liegt NACH der Rundengrenze → neue Runde begann dort (= erste offene Nachricht),
      //  - sonst letzte Kundennachricht, sonst firstMessageAt/createdAt.
      const fm = t.firstMessageAt?.getTime() ?? null;
      const lcm = t.lastCustomerMessageAt?.getTime() ?? null;
      const cat = t.createdAt?.getTime() ?? null;
      if (fm != null && fm > base) anchor = fm;
      else if (lcm != null) anchor = lcm;
      else anchor = fm ?? cat;
    }

    if (anchor != null) out.set(t.id, anchor);
  }
  return out;
}
