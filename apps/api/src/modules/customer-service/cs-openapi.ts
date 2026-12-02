/**
 * OpenAPI 3.1 für die KI-Kundenservice-Leitstelle — beide Bots (Lea + Grokbot).
 * Öffentlich unter GET /api/customer-service/openapi.json (reine Dokumentation).
 * Phase 1A: EINRICHTUNGSMODUS, keine externen Aktionen (jede Ausführung simuliert).
 */
export function buildCsOpenApi(base = 'https://business.filapen.de/api/customer-service') {
  const err = (code: number, msg: string) => ({ description: msg, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' }, example: { statusCode: code, message: msg } } } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Filapen KI-Kundenservice — Bot API (Lea + Grokbot)',
      version: '1.15.0-wait-first-unanswered',
      description:
        'Getrennte Bot-Identitäten (csb_-Token, nur SHA-256-Hash gespeichert). Identität kommt ausschließlich aus dem Token. ' +
        'Lea (Rolle lea): operativer Service — Tickets, Entwürfe, Prüfanforderung, Mitarbeiteranfragen, Aktionsanforderung, automatische Auftragsannahme. ' +
        'Grokbot (Rolle grokbot): unabhängige Qualitätskontrolle — Entwürfe prüfen, Freigaben erteilen, Berichte, automatische Prüfauftragsannahme. ' +
        'Lea kann ihre eigenen Entwürfe NICHT freigeben; Grokbot kann KEINE Kunden-E-Mails versenden. ' +
        'Jede externe Aktion läuft serverseitig durch die Freigabekontrolle (Prüfsumme, gültige Grokbot-Freigabe, unveränderte Version, keine neue Kundennachricht, unveränderte Wissensversionen, vollständige KC-Release-Signatur, strukturierte Pflichtbedingungen, Wartezeit, Modus, Idempotenz). ' +
        'Phase 1C: EINRICHTUNGSMODUS — Ausführungen werden blockiert bzw. simuliert; keine echten E-Mails/Bestelländerungen.\n\n' +
        '## Kanonische SHA-256-Prüfsumme des Entwurfs\n' +
        'Alle versandrelevanten Felder werden kanonisch serialisiert und per SHA-256 gehasht. Serialisierung: Objektschlüssel rekursiv alphabetisch sortiert (stableStringify). ' +
        'Normalisierung: subject/body getrimmt, body CRLF→LF; recipients → trim + lowercase + sortiert; attachments auf {name,sha256,key} reduziert und stabil sortiert; plannedActions auf {type,params} reduziert und stabil sortiert. ' +
        'null/leere Arrays: fehlende Felder werden als null bzw. [] serialisiert (deterministisch). Gehashte Felder: {subject, body, recipients, attachments, plannedActions, customerMessageId}. ' +
        'Dieselbe Prüfsumme wird bei Freigabe und unmittelbar vor Ausführung berechnet und verglichen; jede Abweichung blockiert (pruefsumme_abweichung).\n\n' +
        '## Freigabebindungen\n' +
        'Eine Freigabe ist gebunden an: Entwurf (draftId) + Entwurfsversion + draftGroupId, customerMessageId, Prüfsumme, vollständige KC-Release-Signatur zum Freigabezeitpunkt und die ausdrücklich freigegebenen Aktionstypen. ' +
        'Ungültig werden Freigaben automatisch bei: neuer Entwurfsversion (draft_changed), neuer Kundennachricht (new_customer_message), neuer Mitarbeiterinformation (new_staff_info), Korrektur der Eingangszeit (received_at_corrected), neuer Entscheidung (superseded_by_new_decision). Jede Freigabe ist einmalig verwendbar (atomar verbraucht).\n\n' +
        '## Vollständige KC-Release-Signatur (monoton)\n' +
        'Deterministische SHA-256 über ALLE aktiven Wissenseinträge (je Eintrag knowledgeId + aktuelle Versionsnummer + Inhaltsprüfsumme, sortiert), ohne Mengenbegrenzung. Zusätzlich eine dauerhaft monoton steigende Revision (persistenter DB-Zähler), die nur bei tatsächlicher Inhaltsänderung steigt. Archivieren/Wiederherstellen/Zurücksetzen ändert die Signatur und entwertet damit alte Freigaben.\n\n' +
        '## Automatische Auftragssteuerung\n' +
        'Persistente Warteschlange mit Idempotenz (dedupKey → nur ein aktiver Auftrag), Wiederholungen mit Backoff, Bearbeitungs-Leases (Zeitüberschreitung → Rückrollen), Dead-Letter nach max. Versuchen und Endlosschleifen-Schutz. Bots nehmen Aufträge über /{rolle}/tasks/claim an und bestätigen mit ack/fail.\n\n' +
        '## Webhook-Aktivierung (Phase 1D)\n' +
        'EINZIGE Konfigurationsquelle ist die Serverumgebung (GROKBOT_WEBHOOK_URL/-SECRET, LEA_WEBHOOK_URL/-SECRET) — dieselben Variablen wie der Verbindungstest; keine parallelen Konfigurationsmechanismen. Authentifizierung: Authorization: Bearer <SECRET>. Der Webhook dient AUSSCHLIESSLICH zur Aktivierung: Payload {"event":"task_available","target":"grokbot|lea","ts":<ms>} — keine Kundendaten, Entwürfe, IDs, Zugangsdaten oder Arbeitsanweisungen. Der Bot ruft den tatsächlichen Auftrag danach authentifiziert über /{rolle}/tasks/claim ab. Ein erfolgreicher Webhook ist NICHT der Abschluss — erst ack/fail gilt als bestätigte Bearbeitung. ' +
        'Betriebsarten: live (autoOrchestration) → echte Auslieferung für ALLE Tickets; sandbox (sandboxAutomation) → ECHTE Aktivierung der Bots, aber nur außerhalb des Produktivbetriebs UND ausschließlich für SIMULIERTE Tickets (geschützter End-to-End-Test); simuliert (simulatedAutomation) → nur interne Protokollierung ohne Netzwerkaufruf; aus. In JEDEM Fall bleiben Not-Aus/Einrichtungsmodus unberührt — die eigentliche Kundenaktion läuft immer durch die Freigabekontrolle.\n\n' +
        '## Auftragsabsicherung\n' +
        'ack/fail werden nach Ablauf der Bearbeitungs-Lease abgelehnt (lease_expired) → kein verspätetes Bestätigen eines evtl. neu vergebenen Auftrags. Gleichzeitiger Webhook + Scheduler verarbeiten denselben Auftrag nicht doppelt (atomares FOR UPDATE SKIP LOCKED + dedupKey). Entscheidungen sind idempotent: eine identische Entscheidung für dieselbe Entwurfsversion erzeugt keine zweite Freigabe (idempotent:true). fail mit permanent=true legt den Auftrag SOFORT in Dead-Letter (keine automatischen Wiederholungen bei dauerhaft blockierten Ausführungen). Korrekturschleifen sind je Ticket begrenzt; danach automatische Eskalation an Kris. Wichtig: ein erfolgreich bearbeiteter AUFTRAG (task ack) ist NICHT dasselbe wie eine erfolgreich ausgeführte KUNDENAKTION (execute allowed & nicht simuliert).\n\n' +
        '## Wartezeit\n' +
        'Die 60-Minuten-Wartezeit läuft ab der ERSTEN noch unbeantworteten Kundennachricht (NICHT ab der letzten). Weitere Nachfragen zum selben offenen Anliegen setzen die Frist NICHT zurück; nach einer bereits gesendeten Antwort (oder Ticket-Abschluss) beginnt die nächste Kundennachricht eine NEUE Frist. Freigabekontrolle und Scheduler verwenden exakt dieselbe Grundlage (cs-wait.util/waitAnchorsByTicket). Historische Anfragen, die älter als 60 Minuten sind, sind unmittelbar nach Grokbots Freigabe fällig — KEINE zusätzliche Wartezeit nach der Freigabe. Jede neue Kundennachricht entwertet offene Freigaben (new_customer_message). Die von Grokbot gesetzte Wartezeit-Ausnahme (waitExemption) hebt NUR die Wartezeit für die freigegebene Antwort auf — sie erlaubt NIEMALS automatisch eine Shopify-Adressänderung: die Adress-Aktion braucht weiterhin ihre eigene Freigabe (approvedActions) sowie Versandstatus-, Identitäts- und Adressprüfung.',
    },
    servers: [{ url: base }],
    security: [{ CsBotToken: [] }],
    tags: [
      { name: 'Lea', description: 'Operativer Kundenservice (Rolle lea)' },
      { name: 'Grokbot', description: 'Qualitätskontrolle & Berichte (Rolle grokbot)' },
      { name: 'Hub', description: 'Operator-Endpunkte (Mensch, Hub-Login/JWT; nur Owner/Admin)' },
    ],
    paths: {
      '/lea': { get: { tags: ['Lea'], operationId: 'leaPing', summary: 'Verbindung & Token prüfen (Rolle lea)', responses: { '200': { description: 'OK' }, '401': err(401, 'Token ungültig'), '403': err(403, 'Falsche Rolle') } } },
      '/lea/system-status': { get: { tags: ['Lea'], operationId: 'leaSystemStatus', summary: 'Live-Systemstatus (nur lesend)', description: 'Betriebsmodus, Not-Aus, echter E-Mail-Versand, Integrationsstatus, Wartezeit, Erinnerungsintervalle, aktueller KC-Release (Signatur+Revision), UTC-Serverzeit, Status der automatischen Auftragssteuerung. Enthält KEINE Geheimnisse. Nur lesend.', responses: { '200': { description: 'SystemStatus', content: { 'application/json': { schema: { $ref: '#/components/schemas/SystemStatus' } } } } } } },
      '/lea/tasks/claim': { post: { tags: ['Lea'], operationId: 'leaClaimTask', summary: 'Nächsten fälligen Auftrag beanspruchen (automatische Auftragsannahme)', description: 'Beansprucht atomar den nächsten Auftrag für Lea (z. B. decision_ready, revise) inkl. Bearbeitungs-Lease. Leeres task=null, wenn nichts ansteht.', responses: { '200': { description: 'Beanspruchter Auftrag oder null', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskClaimResult' } } } } } } },
      '/lea/tasks': { get: { tags: ['Lea'], operationId: 'leaListTasks', summary: 'Eigene Aufträge auflisten', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } } },
      '/lea/tasks/{id}/ack': { post: { tags: ['Lea'], operationId: 'leaAckTask', summary: 'Auftrag erfolgreich abschließen', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { result: { type: 'object' } } } } } }, responses: { '200': { description: 'Ergebnis', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskAckFailResult' } } } } } } },
      '/lea/tasks/{id}/fail': { post: { tags: ['Lea'], operationId: 'leaFailTask', summary: 'Auftrag als fehlgeschlagen melden (Wiederholung/Backoff oder Dead-Letter)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, permanent: { type: 'boolean', description: 'true = sofort Dead-Letter ohne Wiederholung (dauerhaft blockierte Ausführung).' } } } } } }, responses: { '200': { description: 'Ergebnis', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskAckFailResult' } } } } } } },
      '/lea/queue': { get: { tags: ['Lea'], operationId: 'leaQueue', summary: 'FIFO-Arbeitswarteschlange (offene, unbeantwortete Fälle, älteste zuerst)', description: 'Offene, noch nicht beantwortete Tickets, sortiert nach der ERSTEN offenen Anfrage (firstMessageAt aufsteigend) — über beide Postfächer. Mehrfachanfragen verschieben einen Kunden nicht ans Ende (neue Nachricht aktualisiert nur lastCustomerMessageAt). Recht: ticket:read.', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } }], responses: { '200': { description: 'Warteschlange (älteste zuerst)' } } } },
      '/lea/tickets': {
        get: { tags: ['Lea'], operationId: 'leaListTickets', summary: 'Tickets auflisten', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }, { name: 'q', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Lea'], operationId: 'leaCreateTicket', summary: 'Ticket aus eingehender Nachricht erzeugen/anhängen (dedupliziert, simuliert)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/InboundInput' } } } }, responses: { '200': { description: 'Ticket' } } },
      },
      '/lea/tickets/{id}': { get: { tags: ['Lea'], operationId: 'leaGetTicket', summary: 'Ticket inkl. Verlauf, Entwürfe, Freigaben', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'OK' }, '404': err(404, 'Ticket nicht gefunden') } } },
      '/lea/tickets/{id}/related': { get: { tags: ['Lea'], operationId: 'leaRelatedCases', summary: 'Zusammengehörige Kundenfälle (Mehrfachanfragen) + bereits versendete Antworten', description: 'Findet Schwester-Tickets desselben Kunden (E-Mail) bzw. derselben Bestellnummer über ALLE Threads und BEIDE Postfächer hinweg. Je Fall: Status, Postfach, sameOrder/sameCustomer/sameThread und ob bereits eine Kundenantwort versendet wurde (answered/answeredAt). Nur lesend. Recht: ticket:read.', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Verwandte Fälle', content: { 'application/json': { schema: { $ref: '#/components/schemas/RelatedCases' } } } } } } },
      '/lea/tickets/{id}/messages': { post: { tags: ['Lea'], operationId: 'leaAppendMessage', summary: 'Nachricht an Ticket anhängen', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/InboundInput' } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/tickets/{id}/status': { post: { tags: ['Lea'], operationId: 'leaSetStatus', summary: 'Ticketstatus dokumentieren', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string', enum: ['new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved', 'waiting_for_send', 'waiting_for_customer', 'waiting_for_yusuf', 'waiting_for_kris', 'blocked', 'resolved'] } } } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/drafts': { post: { tags: ['Lea'], operationId: 'leaSubmitDraft', summary: 'Antwortentwurf einreichen (neue Version bei Änderung; serverseitige SHA-256)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DraftInput' } } } }, responses: { '200': { description: 'Entwurf (id, draftGroupId, versionNum, checksum)' } } } },
      '/lea/webhook-test': {
        post: {
          tags: ['Lea'], operationId: 'leaWebhookTest',
          summary: 'Einmaliger Webhook-Verbindungstest (lesende Lea-Routine)',
          description: 'Wie /grokbot/webhook-test, jedoch gegen Leas Gegenstelle: liest LEA_WEBHOOK_URL / LEA_WEBHOOK_SECRET aus der Serverumgebung (niemals aus dem Request-Body) und sendet GENAU EINEN POST (Authorization: Bearer <LEA_WEBHOOK_SECRET>, Body {"event":"connection_test"}). Keine Wiederholung; nur https; keine Weiterleitung (redirect:manual); 8 s Timeout; kein Secret / keine vollständige URL im Ergebnis (nur Host). Ändert keine Tickets/Freigaben, aktiviert keine Auftragsauslieferung. Authentifizierung: CS-Bot-Token (csb_). Berechtigung: Rolle lea + Recht ticket:read.',
          security: [{ CsBotToken: [] }],
          responses: { '200': { description: 'Ergebnis des Verbindungstests', content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookConnectionTestResult' } } } }, '401': err(401, 'Token ungültig'), '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/lea/review-request': { post: { tags: ['Lea'], operationId: 'leaRequestReview', summary: 'Prüfung durch Grokbot anfordern (Ticket → waiting_for_review; reiht Prüfauftrag ein)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ticketId'], properties: { ticketId: { type: 'string' }, draftId: { type: 'string' } } } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/staff-requests': { post: { tags: ['Lea'], operationId: 'leaStaffRequest', summary: 'Mitarbeiteranfrage vorbereiten (Eskalation + Wiedervorlage)', description: 'Antwort auf die Anfrage erfolgt im Hub ausschließlich durch Owner/Admin (authentifizierte Identität; Freitextsignaturen verleihen keine Berechtigung; Übernahme wird im Audit dokumentiert).', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/StaffRequestInput' } } } }, responses: { '201': { description: 'Angelegte Mitarbeiteranfrage' } } } },
      '/lea/execute': {
        post: {
          tags: ['Lea'], operationId: 'leaExecute',
          summary: 'Freigegebene Aktion anfordern — serverseitige Freigabekontrolle (Gate) + Idempotenz',
          description: 'Prüft in dieser Reihenfolge: Not-Aus, Ticket/Entwurf-Zuordnung, gültige & unbenutzte Grokbot-Freigabe (keine Selbstfreigabe), unveränderte Entwurfsversion, Prüfsumme, keine neue Kundennachricht, unveränderte Wissensversionen, unveränderte vollständige KC-Release-Signatur (jede Release-Änderung erzwingt Neufreigabe), erfüllte strukturierte Pflichtbedingungen, Aktion ausdrücklich freigegeben, (bei Adressänderung) Bestellstatus, Wartezeit/Ausnahme, Betriebsmodus, atomarer Freigabe-Verbrauch. idempotencyKey verhindert doppelte Ausführung. ' +
            'Vollständige Block-Gründe: not_aus_aktiv, ticket_draft_mismatch, keine_gueltige_grokbot_freigabe, entwurf_veraendert, pruefsumme_abweichung, neue_kundennachricht, wissen_geaendert, wissen_release_geaendert, bedingung_nicht_erfuellt, aktion_nicht_freigegeben, anliegen_ggf_bereits_beantwortet (Doppelantwort-Schutz; über distinct_concern aufhebbar), bestellung_bereits_versendet, wartezeit_nicht_abgelaufen, einrichtungsmodus_kein_versand, produktiv_shopify_schreibzugriff_nicht_aktiviert, freigabe_bereits_verwendet, produktiv_* (fehlende Produktiv-Voraussetzung). ' +
            'Nach Grokbots Freigabe erfolgt die automatische Ausführung über die zentrale Freigabekontrolle — KEINE zusätzliche menschliche Pflichtfreigabe. Unklares E-Mail-Versandergebnis (Timeout/Netzwerk/5xx): KEINE automatische Wiederholung — Execution-Status "unknown", Anliegen bleibt gesperrt (Re-Send blockiert) bis zur manuellen Klärung. Shopify-Schreibaktionen erfordern zusätzlich shopifyWriteEnabled=true. ' +
            'Pflichtbedingungen: unbekannte/unvollständige/unbestätigte Bedingungen gelten als NICHT erfüllt (fail-safe → Block). Eine Freitextbegründung ersetzt niemals eine strukturierte Bedingung. ' +
            'Wartezeit-Ausnahme: eine von Grokbot freigegebene zeitkritische Kundenantwort (waitExemption) hebt die 60-Minuten-Sperre für diese Antwort auf — unabhängig vom Aktionstyp. Der Bestellstatus wird nur für die ECHTE Adressänderung unmittelbar vorher erneut geprüft. ' +
            'Ausführung: Im Einrichtungs-/Testmodus und bei aktivem Not-Aus IMMER simuliert. Echter Effekt NUR bei mode=production + verbundener Integration + Freischaltung (E-Mail: emailSendEnabled + konfiguriertes Empfängerpostfach → Antwort via Outlook im Originalthread; Adressänderung: Shopify verbunden + write_orders + approvedActions mit {orderExternalId,address} → Shopify-Schreibzugriff). Freigabe wird VOR der Aktion atomar verbraucht (Schutz gegen Doppelausführung); ein fehlgeschlagener Produktivversuch gilt NIE als Erfolg (Execution=failed, Entwurf nicht „sent“, keine Freigabe-Rückgabe). Antwort enthält {allowed, simulated, realEffect, executionId} bzw. bei Fehlschlag {allowed:false, failed:true}.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ExecuteInput' } } } },
          responses: { '200': { description: 'Ergebnis: {allowed|idempotent, simulated, reason?, checks}' }, '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/lea/shopify/orders': {
        get: {
          tags: ['Lea'], operationId: 'leaShopifyOrders',
          summary: 'Shopify-Bestellungen finden (nur lesend, bestehende Integration)',
          description: 'Findet Bestellungen anhand Bestellnummer ODER E-Mail. Liefert je Bestellung: Status, Zahlungsstatus (financialStatus), Versandstatus (fulfillmentStatus), Fulfillments mit Sendungsnummer/Tracking-Link/Carrier und Lieferadresse. Nutzt ausschließlich die bestehende Shopify-Integration (keine Parallel-Integration). Verändert nichts. Recht: ticket:read. connected=false, wenn Shopify nicht verbunden.',
          parameters: [
            { name: 'orderNumber', in: 'query', schema: { type: 'string' }, description: 'Bestellnummer/-name (z. B. #1001 oder 1001).' },
            { name: 'email', in: 'query', schema: { type: 'string' }, description: 'Kunden-E-Mail (alternativ zur Bestellnummer).' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 10, maximum: 50 } },
          ],
          responses: { '200': { description: 'Treffer', content: { 'application/json': { schema: { $ref: '#/components/schemas/ShopifyOrders' } } } }, '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/lea/shopify/orders/{id}': {
        get: {
          tags: ['Lea'], operationId: 'leaShopifyOrder',
          summary: 'Einzelne Shopify-Bestellung (Status/Zahlung/Versand/Tracking/Lieferadresse)',
          description: 'Nur lesend. Lieferadresse ÄNDERN läuft nicht hier, sondern ausschließlich über POST /lea/execute mit actionType "shopify_address_change" durch die zentrale Freigabekontrolle (Freigabe + Pflichtbedingungen + Bestellstatus-Prüfung; während Einrichtung/Tests simuliert, kein echter Schreibzugriff). Recht: ticket:read.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Shopify-Bestell-ID (externalId).' }],
          responses: { '200': { description: 'Bestellung oder null', content: { 'application/json': { schema: { $ref: '#/components/schemas/ShopifyOrderResult' } } } }, '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/grokbot': { get: { tags: ['Grokbot'], operationId: 'grokPing', summary: 'Verbindung & Token prüfen (Rolle grokbot)', responses: { '200': { description: 'OK' } } } },
      '/grokbot/system-status': { get: { tags: ['Grokbot'], operationId: 'grokSystemStatus', summary: 'Live-Systemstatus (nur lesend)', description: 'Identisch zu /lea/system-status. Enthält keine Geheimnisse.', responses: { '200': { description: 'SystemStatus', content: { 'application/json': { schema: { $ref: '#/components/schemas/SystemStatus' } } } } } } },
      '/grokbot/tasks/claim': { post: { tags: ['Grokbot'], operationId: 'grokClaimTask', summary: 'Nächsten Prüfauftrag beanspruchen (automatische Auftragsannahme)', description: 'Beansprucht atomar den nächsten review_request-Auftrag inkl. Lease. task=null, wenn nichts ansteht.', responses: { '200': { description: 'Beanspruchter Auftrag oder null', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskClaimResult' } } } } } } },
      '/grokbot/tasks': { get: { tags: ['Grokbot'], operationId: 'grokListTasks', summary: 'Eigene Aufträge auflisten', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } } },
      '/grokbot/tasks/{id}/ack': { post: { tags: ['Grokbot'], operationId: 'grokAckTask', summary: 'Auftrag erfolgreich abschließen', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { result: { type: 'object' } } } } } }, responses: { '200': { description: 'Ergebnis', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskAckFailResult' } } } } } } },
      '/grokbot/tasks/{id}/fail': { post: { tags: ['Grokbot'], operationId: 'grokFailTask', summary: 'Auftrag als fehlgeschlagen melden', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, permanent: { type: 'boolean', description: 'true = sofort Dead-Letter ohne Wiederholung (dauerhaft blockierte Ausführung).' } } } } } }, responses: { '200': { description: 'Ergebnis', content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskAckFailResult' } } } } } } },
      '/grokbot/drafts': { get: { tags: ['Grokbot'], operationId: 'grokListDrafts', summary: 'Zu prüfende Entwürfe', parameters: [{ name: 'ticketId', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } } },
      '/grokbot/drafts/{id}': { get: { tags: ['Grokbot'], operationId: 'grokGetDraft', summary: 'Entwurf abrufen', description: 'Liefert den vollständigen Entwurf inkl. subject, body, recipients, plannedActions, knowledgeRefs, kcRelease, checksum, status (submitted|approved|rejected|superseded|sent), versionNum, draftGroupId SOWIE coveredTicketIds (Array der durch diese gemeinsame Antwort abgedeckten Ticket-IDs — Grokbot prüft, ob die Antwort alle abdeckt) und researchNotes (strukturierte Recherche-Doku, z. B. Shopify-Abgleich). Es ist stets nur EIN Entwurf je Ticket im Status submitted; ältere/konkurrierende werden beim Einreichen auf superseded gesetzt.', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Entwurf inkl. coveredTicketIds + researchNotes' } } } },
      '/grokbot/tickets/{id}': { get: { tags: ['Grokbot'], operationId: 'grokGetTicket', summary: 'Ticket inkl. Verlauf, Entwürfe, Freigaben abrufen (für die Prüfung)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'OK' }, '404': err(404, 'Ticket nicht gefunden') } } },
      '/grokbot/tickets/{id}/related': { get: { tags: ['Grokbot'], operationId: 'grokRelatedCases', summary: 'Zusammengehörige Kundenfälle + bereits versendete Antworten (für die Freigabeentscheidung)', description: 'Wie /lea/tickets/{id}/related. Dient Grokbot, um Doppelantworten zu erkennen und ggf. ein ABWEICHENDES Anliegen zu bestätigen (requiredConditions {type:"distinct_concern"}). Recht: draft:read.', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Verwandte Fälle', content: { 'application/json': { schema: { $ref: '#/components/schemas/RelatedCases' } } } } } } },
      '/grokbot/decisions': {
        post: {
          tags: ['Grokbot'], operationId: 'grokDecide',
          summary: 'Prüfentscheidung/Freigabe einreichen',
          description: 'decision: approved | revision_required | escalate_kris | escalate_yusuf | blocked. Bei Ablehnung/Eskalation sind correctionNotes nötig. Selbstfreigabe (gleiche Bot-Identität wie Entwurfsersteller) wird abgelehnt. Prüfsumme wird serverseitig berechnet. approvedActions = ausschließlich die geprüften Aktionstypen. ESKALATION (escalate_kris/escalate_yusuf sowie das Erreichen der Korrektur-Obergrenze) legt automatisch ein cs_staff_request für den Zuständigen an UND stellt – im Produktivmodus bei deaktiviertem Not-Aus – eine Benachrichtigungs-E-Mail an den Mitarbeiter (kris@/yusuf@/lager@) aus dem Service-Postfach zu; der Versand wird am Staff-Request dokumentiert (notifiedAt/notifiedTo). Der Super-Admin/Owner kann die Anfrage unabhängig von der Zuweisung beantworten; die Antwort reaktiviert das Ticket automatisch für Lea. Die Sperre „nur der aktuelle eingereichte Entwurf ist prüfbar" bleibt bestehen.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DecisionInput' } } } },
          responses: { '200': { description: 'Freigabe/Entscheidung' }, '403': err(403, 'Selbstfreigabe/Recht verweigert') },
        },
      },
      '/grokbot/reports': {
        get: { tags: ['Grokbot'], operationId: 'grokListReports', summary: 'Archivierte Tagesberichte', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Grokbot'], operationId: 'grokBuildReport', summary: 'Tagesbericht erstellen (nur archiviert, kein E-Mail-Versand)', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { date: { type: 'string', format: 'date' } } } } } }, responses: { '200': { description: 'OK' } } },
      },
      '/grokbot/webhook-test': {
        post: {
          tags: ['Grokbot'], operationId: 'grokWebhookTest',
          summary: 'Einmaliger Webhook-Verbindungstest (lesende Grokbot-Routine)',
          description: 'Sendet GENAU EINEN POST an die in der Serverumgebung hinterlegte Gegenstelle (gelesen aus GROKBOT_WEBHOOK_URL / GROKBOT_WEBHOOK_SECRET — niemals aus dem Request-Body). Authorization: Bearer <GROKBOT_WEBHOOK_SECRET>, Content-Type application/json, Body {"event":"connection_test"}. Keine Wiederholung; nur https; Weiterleitungen werden NICHT gefolgt (redirect:manual → keine Umleitung an andere Hosts); 8 s Timeout. Das Ergebnis enthält WEDER das Secret NOCH die vollständige URL (nur den Host). Ändert keine Tickets/Freigaben und aktiviert KEINE automatische Auftragsauslieferung. Authentifizierung: CS-Bot-Token (csb_). Berechtigung: Rolle grokbot + Recht draft:read.',
          security: [{ CsBotToken: [] }],
          responses: { '200': { description: 'Ergebnis des Verbindungstests', content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookConnectionTestResult' } } } }, '401': err(401, 'Token ungültig'), '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/webhook-connection-test': {
        post: {
          tags: ['Hub'], operationId: 'hubWebhookConnectionTest',
          summary: 'Einmaliger Webhook-Verbindungstest (Operator, Owner/Admin)',
          description: 'Operator-Endpunkt über den Hub-Login für beide Gegenstellen. Mit target wählbar: "grokbot" (Standard) → GROKBOT_WEBHOOK_URL/-SECRET, "lea" → LEA_WEBHOOK_URL/-SECRET. Liest ausschließlich aus der Serverumgebung und sendet GENAU EINEN POST (Bearer, Body {"event":"connection_test"}). Keine Wiederholung; nur https; keine Weiterleitung; 8 s Timeout; kein Secret / keine vollständige URL im Ergebnis (nur Host). Ändert keine Tickets/Freigaben, aktiviert keine Auftragsauslieferung. Authentifizierung: Hub-Login (JWT, Bearer). Berechtigung: nur Owner/Admin.',
          security: [{ HubJwt: [] }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { target: { type: 'string', enum: ['grokbot', 'lea'], default: 'grokbot', description: 'Welche Gegenstelle getestet wird.' } } } } } },
          responses: { '200': { description: 'Ergebnis des Verbindungstests', content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookConnectionTestResult' } } } }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
      },
      '/integrations/{key}/test': {
        post: {
          tags: ['Hub'], operationId: 'hubIntegrationTest',
          summary: 'Integration aus der Übersicht testen (Owner/Admin, nur lesend)',
          description: 'key=email → Microsoft-Graph-Test (mail-geschützt). Optional mailbox im Body testet EIN bestimmtes Postfach — auch ein NICHT freigegebenes (Negativtest Admin-Konto, erwartet ok:false/ErrorAccessDenied via Exchange RBAC). Ohne mailbox werden alle konfigurierten Postfächer getestet. key=shopify → Shop-Erreichbarkeit + tatsächlich erteilte OAuth-Scopes (inkl. write_orders). Rein lesend, unabhängig vom Not-Aus; verändert nichts, ruft keine Mails ab, versendet nichts, ändert keine Bestellungen. Berechtigung: Owner/Admin.',
          security: [{ HubJwt: [] }],
          parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string', enum: ['email', 'shopify'] } }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { mailbox: { type: 'string', description: 'Nur bei key=email: einzelnes (auch nicht freigegebenes) Postfach testen.' } } } } } },
          responses: { '200': { description: 'Testergebnis (Form je nach key)' }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
      },
      '/email-account': {
        get: {
          tags: ['Hub'], operationId: 'hubEmailAccountStatus',
          summary: 'Status der Outlook-Anbindung (Owner/Admin, nur lesend)',
          description: 'Liefert, ob die zentrale Microsoft-Graph-App konfiguriert ist (nur Boolean, keine Geheimnisse) und die Liste der konfigurierten Postfächer der Org (mehrere möglich). Authentifizierung: Hub-Login (JWT). Berechtigung: Owner/Admin.',
          security: [{ HubJwt: [] }],
          responses: { '200': { description: 'Status', content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailAccountStatus' } } } }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
        post: {
          tags: ['Hub'], operationId: 'hubEmailAccountConfigure',
          summary: 'Postfach konfigurieren/freischalten (Owner/Admin)',
          description: 'Legt ein Postfach an oder aktualisiert es (mehrere je Org möglich, eindeutig je mailbox). purpose ist ein Hinweis (service|marketing) — die inhaltliche Unterscheidung CS/Marketing trifft Lea über das Knowledge Center. inboundEnabled schaltet den produktiven Abruf frei (bleibt im Einrichtungsmodus wirkungslos). Speichert KEINE Zugangsdaten (App-Creds nur aus Serverumgebung). Berechtigung: Owner/Admin.',
          security: [{ HubJwt: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['mailbox'], properties: { mailbox: { type: 'string', example: 'info@filapen.de' }, purpose: { type: 'string', enum: ['service', 'marketing'], default: 'service' }, inboundEnabled: { type: 'boolean', default: false, description: 'Beim Einschalten wird die Wasserlinie auf JETZT gesetzt → keine alten E-Mails.' }, ingestAllowlist: { type: 'array', items: { type: 'string' }, description: 'Nur diese Absender abrufen (leer = alle). Für den kontrollierten Live-Test z. B. nur die eigene Test-Adresse.' } } } } } },
          responses: { '200': { description: 'Aktualisierter Status', content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailAccountStatus' } } } }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
      },
      '/email-account/test': {
        post: {
          tags: ['Hub'], operationId: 'hubEmailAccountTest',
          summary: 'Microsoft-Graph-Verbindungstest (Owner/Admin, nur lesend)',
          description: 'Prüft App-Zugangsdaten + Postfach-Zugriff über Microsoft Graph (GET /users/{mailbox}/mailFolders/inbox?$select=id — mail-geschützt, funktioniert mit eingeschränkten Mail.Read-Rechten ohne Verzeichnisberechtigung). Lädt KEINE Mails und sendet nichts. Ohne mailbox werden ALLE konfigurierten Postfächer der Org getestet, mit mailbox genau dieses. Berechtigung: Owner/Admin.',
          security: [{ HubJwt: [] }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { mailbox: { type: 'string', description: 'Optional: nur dieses Postfach testen.' } } } } } },
          responses: { '200': { description: 'Testergebnis', content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailConnectionTestResult' } } } }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
      },
      '/email-account/ingest-backlog': {
        post: {
          tags: ['Hub'], operationId: 'hubIngestBacklog',
          summary: 'E-Mail-Rückstand in einer Charge abarbeiten (Owner/Admin)',
          description: 'Verarbeitet ALLE noch offenen (unbeantworteten) Konversationen BEIDER Postfächer (nicht nur ab Aktivierung), älteste zuerst. Pro Konversation wird geprüft, ob bereits — auch durch einen Mitarbeiter in Outlook — geantwortet wurde (Nachrichtenverlauf, nicht nur Gelesen/Ungelesen); beantwortete Threads werden übersprungen, offene inkl. neuer Fragen als Ticket angelegt (Thread-Zusammenführung). Gated: nur mode=production + Not-Aus aus + freigeschaltetes Postfach; respektiert die Absender-Allowlist (Testschutz). Legt nur Tickets an — versendet NICHTS (Antworten laufen über die Freigabekontrolle). Berechtigung: Owner/Admin.',
          security: [{ HubJwt: [] }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { maxPerMailbox: { type: 'integer', default: 50, maximum: 200 }, sinceDays: { type: 'integer', default: 365, description: 'Wie weit zurück (Tage).' } } } } } },
          responses: { '200': { description: '{processed, perMailbox{created,skippedAnswered,skippedAllowlist,uncertain}}' }, '401': err(401, 'Kein/ungültiges Token'), '403': err(403, 'Nur Owner/Admin') },
        },
      },
    },
    components: {
      securitySchemes: {
        CsBotToken: { type: 'http', scheme: 'bearer', bearerFormat: 'csb_<token>', description: 'CS-Bot-Token (csb_). Rolle & Rechte serverseitig aus dem Token.' },
        HubJwt: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Hub-Login (Mensch). Nur Owner/Admin für Operator-Endpunkte.' },
      },
      schemas: {
        Error: { type: 'object', properties: { statusCode: { type: 'integer' }, message: { type: 'string' } } },
        BotTask: {
          type: 'object', nullable: true,
          description: 'Ein beanspruchter Auftrag aus der Warteschlange. null = aktuell nichts fällig.',
          properties: {
            id: { type: 'string', format: 'uuid' },
            type: { type: 'string', enum: ['draft_request', 'review_request', 'decision_ready', 'revise', 'staff_answered', 'execute_check', 'escalation_notify'], description: 'draft_request→Lea (NEUES Ticket: Entwurf erstellen); review_request→Grokbot; decision_ready/revise/staff_answered/execute_check→Lea; escalation_notify→Mitarbeiterprozess (nicht von Bots beanspruchbar). Verarbeitung von draft_request: Ticket per GET /lea/tickets/{ticketId} lesen → Entwurf POST /lea/drafts → POST /lea/review-request → Auftrag ack.' },
            ticketId: { type: 'string', format: 'uuid', nullable: true },
            draftId: { type: 'string', format: 'uuid', nullable: true },
            approvalId: { type: 'string', format: 'uuid', nullable: true },
            payload: { type: 'object', nullable: true, description: 'Nur steuernde Metadaten (z. B. trigger), keine Kundendaten.' },
            attempts: { type: 'integer', description: 'Bisherige Beanspruchungen (dieser inkl.).' },
            maxAttempts: { type: 'integer' },
            leaseExpiresAt: { type: 'string', format: 'date-time', description: 'Ende der Bearbeitungs-Lease. ack/fail danach → lease_expired.' },
          },
        },
        TaskClaimResult: { type: 'object', properties: { task: { $ref: '#/components/schemas/BotTask' } } },
        TaskAckFailResult: { type: 'object', properties: { ok: { type: 'boolean' }, reason: { type: 'string', nullable: true, description: 'z. B. not_found, not_claimed_by_you, lease_expired' }, dead: { type: 'boolean', nullable: true, description: 'true, wenn der Auftrag in Dead-Letter liegt (max. Versuche oder permanent).' } } },
        WebhookConnectionTestResult: {
          type: 'object',
          description: 'Ergebnis des einmaligen Webhook-Verbindungstests. Enthält bewusst KEIN Secret und KEINE vollständige URL (nur den Host).',
          properties: {
            target: { type: 'string', enum: ['grokbot', 'lea'], description: 'Getestete Gegenstelle.' },
            envVars: { type: 'object', additionalProperties: { type: 'boolean' }, description: 'Verfügbarkeit der zugehörigen Serverumgebungsvariablen (nur Vorhandensein, keine Werte). Schlüssel je nach target: GROKBOT_WEBHOOK_URL/-SECRET bzw. LEA_WEBHOOK_URL/-SECRET.' },
            performed: { type: 'boolean', description: 'true, wenn der eine Aufruf tatsächlich gesendet wurde.' },
            reason: { type: 'string', nullable: true, enum: ['env_vars_missing', 'url_invalid', 'url_not_https'], description: 'Grund, falls kein Aufruf erfolgte (performed=false).' },
            calledAt: { type: 'string', format: 'date-time', nullable: true, description: 'Zeitpunkt des Aufrufs (UTC).' },
            host: { type: 'string', nullable: true, description: 'Nur der Host der Gegenstelle — niemals die vollständige URL.' },
            httpStatus: { type: 'integer', nullable: true, description: 'HTTP-Statuscode der Gegenstelle.' },
            ok: { type: 'boolean', description: 'true bei 2xx.' },
            redirectBlocked: { type: 'boolean', nullable: true, description: 'true, wenn die Gegenstelle eine Weiterleitung sendete, der aus Sicherheitsgründen nicht gefolgt wurde.' },
            responseExcerpt: { type: 'string', nullable: true, description: 'Gekürzter Antworttext (max. 300 Zeichen); ein evtl. Echo des Secrets wird maskiert.' },
            error: { type: 'string', nullable: true, description: 'Technischer Fehler (z. B. timeout_8s, netzwerk_oder_dns), falls vorhanden.' },
            note: { type: 'string', nullable: true },
          },
        },
        SystemStatus: { type: 'object', description: 'Nur lesender Live-Status; keine Geheimnisse.', properties: { serverTimeUtc: { type: 'string', format: 'date-time' }, mode: { type: 'string', enum: ['setup', 'test', 'production'] }, notAus: { type: 'boolean' }, realEmailSendEnabled: { type: 'boolean' }, emailSendConfigured: { type: 'boolean' }, simulationActive: { type: 'boolean' }, integrations: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, status: { type: 'string' } } } }, productiveIntegrationsConnected: { type: 'array', items: { type: 'string' } }, emailWaitMinutes: { type: 'integer' }, firstReminderHours: { type: 'integer' }, reminderIntervalHours: { type: 'integer' }, recurringRemindersEnabled: { type: 'boolean' }, knowledgeRelease: { type: 'object', properties: { signature: { type: 'string' }, revision: { type: 'integer' }, activeCount: { type: 'integer' }, lastUpdatedAt: { type: 'string', format: 'date-time', nullable: true } } }, autoOrchestration: { type: 'object', properties: { enabled: { type: 'boolean', description: 'Echte externe Auslieferung aktiv.' }, simulatedAutomation: { type: 'boolean', description: 'Interne simulierte Aktivierung (kein Netzwerkaufruf an echte Bots).' }, sandboxAutomation: { type: 'boolean', description: 'Echte Aktivierung der Bots, aber nur außerhalb Produktiv und nur für simulierte Tickets.' }, mode: { type: 'string', enum: ['off', 'simulated', 'sandbox', 'live'] }, webhookConfigured: { type: 'object', description: 'Vorhandensein der Webhook-Env-Variablen je Bot (keine Werte).', properties: { grokbot: { type: 'boolean' }, lea: { type: 'boolean' } } }, lastActivation: { type: 'object', properties: { grokbot: { type: 'string', format: 'date-time', nullable: true }, lea: { type: 'string', format: 'date-time', nullable: true } } }, queue: { type: 'object' } } } } },
        ShopifyAddress: { type: 'object', nullable: true, properties: { name: { type: 'string', nullable: true }, company: { type: 'string', nullable: true }, address1: { type: 'string', nullable: true }, address2: { type: 'string', nullable: true }, zip: { type: 'string', nullable: true }, city: { type: 'string', nullable: true }, province: { type: 'string', nullable: true }, country: { type: 'string', nullable: true }, countryCode: { type: 'string', nullable: true }, phone: { type: 'string', nullable: true } } },
        ShopifyOrder: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string', nullable: true }, createdAt: { type: 'string', nullable: true }, email: { type: 'string', nullable: true }, customerName: { type: 'string', nullable: true }, financialStatus: { type: 'string', nullable: true, description: 'Zahlungsstatus (paid, pending, refunded, …).' }, fulfillmentStatus: { type: 'string', nullable: true, description: 'Versandstatus (fulfilled, partial, null=unversendet).' }, cancelledAt: { type: 'string', nullable: true }, totalPrice: { type: 'string', nullable: true }, currency: { type: 'string', nullable: true }, fulfillments: { type: 'array', items: { type: 'object', properties: { status: { type: 'string', nullable: true }, shipmentStatus: { type: 'string', nullable: true }, trackingNumber: { type: 'string', nullable: true }, trackingUrl: { type: 'string', nullable: true }, trackingCompany: { type: 'string', nullable: true }, createdAt: { type: 'string', nullable: true } } } }, shippingAddress: { $ref: '#/components/schemas/ShopifyAddress' } } },
        RelatedCases: { type: 'object', properties: { ticketId: { type: 'string' }, customerEmail: { type: 'string', nullable: true }, orderNumber: { type: 'string', nullable: true }, siblings: { type: 'array', items: { type: 'object', properties: { ticketId: { type: 'string' }, ticketNo: { type: 'string' }, subject: { type: 'string', nullable: true }, status: { type: 'string' }, mailbox: { type: 'string', nullable: true }, sameOrder: { type: 'boolean' }, sameCustomer: { type: 'boolean' }, sameThread: { type: 'boolean' }, createdAt: { type: 'string', format: 'date-time' }, lastCustomerMessageAt: { type: 'string', format: 'date-time', nullable: true }, answered: { type: 'boolean', description: 'true = für diesen Fall wurde bereits eine Kundenantwort versendet.' }, answeredSimulated: { type: 'boolean', nullable: true }, answeredAt: { type: 'string', format: 'date-time', nullable: true } } } } } },
        ShopifyOrders: { type: 'object', properties: { connected: { type: 'boolean', description: 'false = Shopify-Integration nicht verbunden.' }, orders: { type: 'array', items: { $ref: '#/components/schemas/ShopifyOrder' } } } },
        ShopifyOrderResult: { type: 'object', properties: { connected: { type: 'boolean' }, order: { allOf: [{ $ref: '#/components/schemas/ShopifyOrder' }], nullable: true } } },
        EmailAccountStatus: { type: 'object', description: 'Nur lesend; keine Geheimnisse.', properties: { provider: { type: 'string', example: 'microsoft' }, appConfigured: { type: 'boolean', description: 'Sind MS_GRAPH_* in der Serverumgebung gesetzt? (nur Boolean)' }, accounts: { type: 'array', items: { type: 'object', properties: { mailbox: { type: 'string' }, purpose: { type: 'string', enum: ['service', 'marketing'] }, inboundEnabled: { type: 'boolean' }, lastSyncedAt: { type: 'string', format: 'date-time', nullable: true }, lastMessageReceivedAt: { type: 'string', format: 'date-time', nullable: true }, lastSyncError: { type: 'string', nullable: true } } } } } },
        EmailConnectionTestResult: { type: 'object', description: 'Ergebnis des nur-lesenden Graph-Verbindungstests. Enthält keine Geheimnisse.', properties: { ok: { type: 'boolean', description: 'true, wenn alle getesteten Postfächer erreichbar waren.' }, reason: { type: 'string', nullable: true, enum: ['graph_not_configured', 'no_account'], description: 'Grund, falls kein Test lief.' }, results: { type: 'array', items: { type: 'object', properties: { mailbox: { type: 'string' }, ok: { type: 'boolean' }, folderId: { type: 'string', nullable: true }, reason: { type: 'string', nullable: true }, error: { type: 'string', nullable: true } } } } } },
        InboundInput: { type: 'object', properties: { channel: { type: 'string' }, customerName: { type: 'string' }, customerEmail: { type: 'string' }, orderNumber: { type: 'string' }, product: { type: 'string' }, subject: { type: 'string' }, mailbox: { type: 'string', description: 'Empfangendes Postfach (Reply-Routing). Bei Outlook-Abruf automatisch gesetzt.' }, externalThreadId: { type: 'string' }, externalMessageId: { type: 'string' }, body: { type: 'string' }, attachments: { type: 'array', items: { type: 'object' } }, receivedAt: { type: 'string', format: 'date-time', description: 'Eingangszeit. Serverseitig validiert: Zukunft (>2 Min.) und unplausible Zeiten werden abgelehnt (eingangszeit_in_zukunft / ungueltige_eingangszeit / eingangszeit_unplausibel). Außerhalb des Produktivbetriebs als "simulated" gekennzeichnet; im Produktivbetrieb nur aus vertrauenswürdiger Integration zulässig.' }, priority: { type: 'string' } } },
        DraftInput: { type: 'object', required: ['ticketId'], properties: { ticketId: { type: 'string' }, draftGroupId: { type: 'string', description: 'Gesetzt = neue Version eines bestehenden Entwurfs' }, customerMessageId: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, recipients: { type: 'array', items: { type: 'string' } }, attachments: { type: 'array', items: { type: 'object' } }, plannedActions: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, params: { type: 'object' } } } }, knowledgeRefs: { type: 'array', items: { type: 'object', properties: { knowledgeId: { type: 'string' }, versionNum: { type: 'integer' } } } }, kcRelease: { type: 'object' }, coveredTicketIds: { type: 'array', items: { type: 'string' }, description: 'Weitere zusammengehörige Tickets (Mehrfachanfragen), die DIESE eine Antwort mit abdeckt. Nach bestätigtem erfolgreichem Versand werden sie automatisch abgeschlossen (resolved) und erhalten keine weiteren Aufträge. Fachliche Zuordnung nach KC-0182 (nicht allein über die Absenderadresse). Beliebig viele (2, 3, 5, 10 …).' }, researchNotes: { type: 'object', description: 'Strukturierte Recherche-Doku (z. B. Shopify-Abgleich: gesuchte E-Mail, gefundene Bestellungen, eindeutige Zuordnung ja/nein) — wird am Entwurf gespeichert und ist für Grokbot bei der Prüfung sichtbar.' } } },
        DecisionInput: { type: 'object', required: ['draftId', 'decision'], properties: { draftId: { type: 'string' }, decision: { type: 'string', enum: ['approved', 'revision_required', 'escalate_kris', 'escalate_yusuf', 'blocked'] }, correctionNotes: { type: 'string' }, approvedActions: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, params: { type: 'object' } } } }, reviewedKnowledge: { type: 'array', items: { type: 'object' } }, requiredConditions: { type: 'array', description: 'Strukturierte, serverseitig prüfbare Pflichtbedingungen, die vor dem Versand erfüllt sein müssen. Unbekannte/unvollständige/unbestätigte Bedingungen blockieren die Ausführung (fail-safe). Typen: staff_answered (benötigt staffRequestId), escalation_completed (benötigt assignee), manual_check (benötigt eindeutigen key; muss im Hub bestätigt werden), ticket_status (benötigt value), order_not_shipped, distinct_concern (bestätigt, dass es sich trotz Doppelantwort-Verdacht um ein ABWEICHENDES Anliegen handelt → hebt den Block anliegen_ggf_bereits_beantwortet auf).', items: { type: 'object', required: ['type'], properties: { type: { type: 'string', enum: ['staff_answered', 'escalation_completed', 'manual_check', 'ticket_status', 'order_not_shipped', 'distinct_concern'] }, staffRequestId: { type: 'string' }, assignee: { type: 'string', enum: ['yusuf', 'kris', 'lager'] }, key: { type: 'string', description: 'eindeutiger Schlüssel für manual_check' }, label: { type: 'string' }, value: { type: 'string', description: 'Soll-Status für ticket_status' } } } }, waitExemption: { type: 'boolean', description: 'Gibt eine ZEITKRITISCHE Kundenantwort (Lieferadress-Fall) frei und hebt die 60-Minuten-Wartezeit für diese Antwort auf — unabhängig von einer Adressänderungs-Aktion. Von Grokbot gesetzt und an diesen Entwurf + dessen customerMessageId gebunden; Lea kann dies nicht setzen. Erfordert waitExemptionReason.' }, waitExemptionReason: { type: 'string', enum: ['delivery_address', 'address_missing', 'address_incomplete', 'identity_check', 'already_shipped', 'address_change_confirmation'], description: 'Serverseitig geprüfter Ausnahmegrund (Pflicht bei waitExemption=true).' } } },
        ExecuteInput: { type: 'object', required: ['ticketId', 'draftId', 'actionType', 'idempotencyKey'], properties: { ticketId: { type: 'string' }, draftId: { type: 'string' }, approvalId: { type: 'string' }, actionType: { type: 'string', example: 'send_email' }, idempotencyKey: { type: 'string', description: 'Eindeutig je Aktion — verhindert doppelte Ausführung' } } },
        StaffRequestInput: { type: 'object', required: ['ticketId', 'assignee'], properties: { ticketId: { type: 'string' }, assignee: { type: 'string', enum: ['yusuf', 'kris', 'lager'] }, reason: { type: 'string' }, summary: { type: 'string' }, customerHistory: { type: 'string' }, question: { type: 'string' }, urgency: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] } } },
      },
    },
  };
}
