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
      version: '1.0.0-phase1a',
      description:
        'Getrennte Bot-Identitäten (csb_-Token, nur SHA-256-Hash gespeichert). Identität kommt ausschließlich aus dem Token. ' +
        'Lea (Rolle lea): operativer Service — Tickets, Entwürfe, Prüfanforderung, Mitarbeiteranfragen, Aktionsanforderung. ' +
        'Grokbot (Rolle grokbot): unabhängige Qualitätskontrolle — Entwürfe prüfen, Freigaben erteilen, Berichte. ' +
        'Lea kann ihre eigenen Entwürfe NICHT freigeben; Grokbot kann KEINE Kunden-E-Mails versenden. ' +
        'Jede externe Aktion läuft serverseitig durch die Freigabekontrolle (Prüfsumme, gültige Grokbot-Freigabe, unveränderte Version, keine neue Kundennachricht, unveränderte Wissensversionen, Wartezeit, Modus, Idempotenz). ' +
        'Phase 1A: EINRICHTUNGSMODUS — Ausführungen werden blockiert bzw. simuliert; keine echten E-Mails/Bestelländerungen.',
    },
    servers: [{ url: base }],
    security: [{ CsBotToken: [] }],
    tags: [
      { name: 'Lea', description: 'Operativer Kundenservice (Rolle lea)' },
      { name: 'Grokbot', description: 'Qualitätskontrolle & Berichte (Rolle grokbot)' },
    ],
    paths: {
      '/lea': { get: { tags: ['Lea'], operationId: 'leaPing', summary: 'Verbindung & Token prüfen (Rolle lea)', responses: { '200': { description: 'OK' }, '401': err(401, 'Token ungültig'), '403': err(403, 'Falsche Rolle') } } },
      '/lea/tickets': {
        get: { tags: ['Lea'], operationId: 'leaListTickets', summary: 'Tickets auflisten', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }, { name: 'q', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Lea'], operationId: 'leaCreateTicket', summary: 'Ticket aus eingehender Nachricht erzeugen/anhängen (dedupliziert, simuliert)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/InboundInput' } } } }, responses: { '200': { description: 'Ticket' } } },
      },
      '/lea/tickets/{id}': { get: { tags: ['Lea'], operationId: 'leaGetTicket', summary: 'Ticket inkl. Verlauf, Entwürfe, Freigaben', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'OK' }, '404': err(404, 'Ticket nicht gefunden') } } },
      '/lea/tickets/{id}/messages': { post: { tags: ['Lea'], operationId: 'leaAppendMessage', summary: 'Nachricht an Ticket anhängen', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/InboundInput' } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/tickets/{id}/status': { post: { tags: ['Lea'], operationId: 'leaSetStatus', summary: 'Ticketstatus dokumentieren', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string', enum: ['new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved', 'waiting_for_send', 'waiting_for_customer', 'waiting_for_yusuf', 'waiting_for_kris', 'blocked', 'resolved'] } } } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/drafts': { post: { tags: ['Lea'], operationId: 'leaSubmitDraft', summary: 'Antwortentwurf einreichen (neue Version bei Änderung; serverseitige SHA-256)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DraftInput' } } } }, responses: { '200': { description: 'Entwurf (id, draftGroupId, versionNum, checksum)' } } } },
      '/lea/review-request': { post: { tags: ['Lea'], operationId: 'leaRequestReview', summary: 'Prüfung durch Grokbot anfordern (Ticket → waiting_for_review)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ticketId'], properties: { ticketId: { type: 'string' } } } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/staff-requests': { post: { tags: ['Lea'], operationId: 'leaStaffRequest', summary: 'Mitarbeiteranfrage vorbereiten (Eskalation + Wiedervorlage)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/StaffRequestInput' } } } }, responses: { '200': { description: 'OK' } } } },
      '/lea/execute': {
        post: {
          tags: ['Lea'], operationId: 'leaExecute',
          summary: 'Freigegebene Aktion anfordern — serverseitige Freigabekontrolle (Gate) + Idempotenz',
          description: 'Prüft Ticket/Entwurf-Zuordnung, Prüfsumme, unveränderte Version, gültige Grokbot-Freigabe, keine neue Kundennachricht, unveränderte Wissensversionen, unveränderte KC-Release-Signatur (jede Release-Änderung erzwingt Neufreigabe), erfüllte Vorbedingungen (z. B. Eskalation), Freigabe gültig & unbenutzt, Aktion ausdrücklich freigegeben, Modus, Wartezeit, Not-Aus. idempotencyKey verhindert doppelte Ausführung. Block-Gründe u. a.: not_aus_aktiv, keine_gueltige_grokbot_freigabe, entwurf_veraendert, pruefsumme_abweichung, neue_kundennachricht, wissen_geaendert, wissen_release_geaendert, bedingung_nicht_erfuellt, aktion_nicht_freigegeben, wartezeit_nicht_abgelaufen, bestellung_bereits_versendet, einrichtungsmodus_kein_versand, freigabe_bereits_verwendet. Ausnahme: Bei Adressänderung (shopify_address_change) mit Grokbot-Wartezeit-Ausnahme entfällt die 60-Minuten-Sperre; der Bestellstatus wird unmittelbar vorher erneut geprüft. In Phase 1A immer simuliert.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ExecuteInput' } } } },
          responses: { '200': { description: 'Ergebnis: {allowed|idempotent, simulated, reason?, checks}' }, '403': err(403, 'Falsche Rolle/Recht') },
        },
      },
      '/grokbot': { get: { tags: ['Grokbot'], operationId: 'grokPing', summary: 'Verbindung & Token prüfen (Rolle grokbot)', responses: { '200': { description: 'OK' } } } },
      '/grokbot/drafts': { get: { tags: ['Grokbot'], operationId: 'grokListDrafts', summary: 'Zu prüfende Entwürfe', parameters: [{ name: 'ticketId', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } } },
      '/grokbot/drafts/{id}': { get: { tags: ['Grokbot'], operationId: 'grokGetDraft', summary: 'Entwurf abrufen', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } } },
      '/grokbot/decisions': {
        post: {
          tags: ['Grokbot'], operationId: 'grokDecide',
          summary: 'Prüfentscheidung/Freigabe einreichen',
          description: 'decision: approved | revision_required | escalate_kris | escalate_yusuf | blocked. Bei Ablehnung/Eskalation sind correctionNotes nötig. Selbstfreigabe (gleiche Bot-Identität wie Entwurfsersteller) wird abgelehnt. Prüfsumme wird serverseitig berechnet. approvedActions = ausschließlich die geprüften Aktionstypen.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DecisionInput' } } } },
          responses: { '200': { description: 'Freigabe/Entscheidung' }, '403': err(403, 'Selbstfreigabe/Recht verweigert') },
        },
      },
      '/grokbot/reports': {
        get: { tags: ['Grokbot'], operationId: 'grokListReports', summary: 'Archivierte Tagesberichte', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Grokbot'], operationId: 'grokBuildReport', summary: 'Tagesbericht erstellen (nur archiviert, kein E-Mail-Versand)', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { date: { type: 'string', format: 'date' } } } } } }, responses: { '200': { description: 'OK' } } },
      },
    },
    components: {
      securitySchemes: { CsBotToken: { type: 'http', scheme: 'bearer', bearerFormat: 'csb_<token>', description: 'CS-Bot-Token (csb_). Rolle & Rechte serverseitig aus dem Token.' } },
      schemas: {
        Error: { type: 'object', properties: { statusCode: { type: 'integer' }, message: { type: 'string' } } },
        InboundInput: { type: 'object', properties: { channel: { type: 'string' }, customerName: { type: 'string' }, customerEmail: { type: 'string' }, orderNumber: { type: 'string' }, product: { type: 'string' }, subject: { type: 'string' }, externalThreadId: { type: 'string' }, externalMessageId: { type: 'string' }, body: { type: 'string' }, attachments: { type: 'array', items: { type: 'object' } }, receivedAt: { type: 'string', format: 'date-time' }, priority: { type: 'string' } } },
        DraftInput: { type: 'object', required: ['ticketId'], properties: { ticketId: { type: 'string' }, draftGroupId: { type: 'string', description: 'Gesetzt = neue Version eines bestehenden Entwurfs' }, customerMessageId: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, recipients: { type: 'array', items: { type: 'string' } }, attachments: { type: 'array', items: { type: 'object' } }, plannedActions: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, params: { type: 'object' } } } }, knowledgeRefs: { type: 'array', items: { type: 'object', properties: { knowledgeId: { type: 'string' }, versionNum: { type: 'integer' } } } }, kcRelease: { type: 'object' } } },
        DecisionInput: { type: 'object', required: ['draftId', 'decision'], properties: { draftId: { type: 'string' }, decision: { type: 'string', enum: ['approved', 'revision_required', 'escalate_kris', 'escalate_yusuf', 'blocked'] }, correctionNotes: { type: 'string' }, approvedActions: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, params: { type: 'object' } } } }, reviewedKnowledge: { type: 'array', items: { type: 'object' } }, requiredConditions: { type: 'array', description: 'Vorbedingungen, die vor dem Versand erfüllt sein müssen (z. B. erfolgte Eskalation).', items: { type: 'object', properties: { type: { type: 'string', enum: ['staff_answered', 'escalation_completed'] }, staffRequestId: { type: 'string' }, assignee: { type: 'string', enum: ['yusuf', 'kris', 'lager'] } } } }, waitExemption: { type: 'boolean', description: 'Gibt eine ZEITKRITISCHE Kundenantwort (Lieferadress-Fall) frei und hebt die 60-Minuten-Wartezeit für diese Antwort auf — unabhängig von einer Adressänderungs-Aktion. Von Grokbot gesetzt und an diesen Entwurf + dessen customerMessageId gebunden; Lea kann dies nicht setzen. Erfordert waitExemptionReason.' }, waitExemptionReason: { type: 'string', enum: ['delivery_address', 'address_missing', 'address_incomplete', 'identity_check', 'already_shipped', 'address_change_confirmation'], description: 'Serverseitig geprüfter Ausnahmegrund (Pflicht bei waitExemption=true).' } } },
        ExecuteInput: { type: 'object', required: ['ticketId', 'draftId', 'actionType', 'idempotencyKey'], properties: { ticketId: { type: 'string' }, draftId: { type: 'string' }, approvalId: { type: 'string' }, actionType: { type: 'string', example: 'send_email' }, idempotencyKey: { type: 'string', description: 'Eindeutig je Aktion — verhindert doppelte Ausführung' } } },
        StaffRequestInput: { type: 'object', required: ['ticketId', 'assignee'], properties: { ticketId: { type: 'string' }, assignee: { type: 'string', enum: ['yusuf', 'kris', 'lager'] }, reason: { type: 'string' }, summary: { type: 'string' }, customerHistory: { type: 'string' }, question: { type: 'string' }, urgency: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] } } },
      },
    },
  };
}
