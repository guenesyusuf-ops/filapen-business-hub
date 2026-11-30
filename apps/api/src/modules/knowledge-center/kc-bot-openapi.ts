/**
 * OpenAPI-3.1-Spezifikation der Filapen Knowledge-Center Bot-API.
 * Wird unter GET /api/knowledge-center/bot/openapi.json ausgeliefert (ohne Token)
 * und in der Hub-UI ("Bot-Zugänge") zum Kopieren/Herunterladen angeboten.
 */
export function buildBotOpenApi(baseUrl = 'https://business.filapen.de/api/knowledge-center/bot') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Filapen Knowledge Center — Bot API',
      version: '1.4.0',
      description:
        'Nur-Lese-Zugriff auf freigegebenes (aktives) Unternehmenswissen für KI-Assistenten ' +
        '(z. B. Grokbot, Kundenservice-Bot „Lea"). Liefert ausschließlich AKTIVE, gültige ' +
        'Wissenseinträge — niemals Entwürfe, archivierte oder nicht freigegebene Inhalte. ' +
        'Schreibzugriff ist auf das Einreichen von Lernvorschlägen begrenzt (Scope „suggest"); ' +
        'Bots können Wissen niemals veröffentlichen, ändern oder löschen.',
    },
    servers: [{ url: baseUrl, description: 'Produktion (über business.filapen.de)' }],
    security: [{ BotToken: [] }],
    tags: [
      { name: 'Verbindung', description: 'Verbindungs- und Token-Prüfung, Änderungserkennung' },
      { name: 'Wissen', description: 'Freigegebene Wissenseinträge lesen und durchsuchen' },
      { name: 'Struktur', description: 'Produkte, Ordner und Kategorien' },
      { name: 'Lernsystem', description: 'Lernvorschläge einreichen und Status abrufen (Scope „suggest")' },
    ],
    paths: {
      '/': {
        get: {
          tags: ['Verbindung'],
          operationId: 'ping',
          summary: 'Verbindung & Token prüfen',
          description: 'Prüft Erreichbarkeit und Token-Gültigkeit. Liefert Bot-Name, Rechte und Kurzstatus der Wissensbasis. Jeder gültige Token genügt (keine besondere Berechtigung nötig).',
          responses: {
            '200': {
              description: 'Token gültig',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Ping' },
                  example: {
                    ok: true,
                    bot: { name: 'Grokbot', scopes: ['read', 'suggest'] },
                    knowledgeBaseId: '00000000-0000-0000-0000-000000000001',
                    activeCount: 33,
                    lastUpdatedAt: '2026-11-27T16:45:00.000Z',
                  },
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/ping': {
        get: {
          tags: ['Verbindung'],
          operationId: 'pingAlias',
          summary: 'Verbindung & Token prüfen (Alias von /)',
          responses: {
            '200': { description: 'Token gültig', content: { 'application/json': { schema: { $ref: '#/components/schemas/Ping' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/release': {
        get: {
          tags: ['Verbindung'],
          operationId: 'release',
          summary: 'Stand der Wissensbasis (Änderungserkennung)',
          description: 'Anzahl aktiver Einträge und Zeitpunkt der letzten Änderung. Zum Erkennen, ob sich freigegebenes Wissen geändert hat (danach ggf. /entries?since=… abrufen).',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Release' },
                  example: { knowledgeBaseId: '00000000-0000-0000-0000-000000000001', activeCount: 33, lastUpdatedAt: '2026-11-27T16:45:00.000Z' },
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/entries': {
        get: {
          tags: ['Wissen'],
          operationId: 'listEntries',
          summary: 'Freigegebene Wissenseinträge auflisten & durchsuchen',
          description:
            'Listet aktive Wissenseinträge (paginiert). Durchsuchbar nach Titel, Inhalt, Wissens-ID und Tags (q). ' +
            'Filterbar nach Produkt (productId), Kategorie/Ordner (categoryId) und Typ (type). ' +
            'Mit since werden nur seither geänderte Einträge geliefert (Änderungserkennung). ' +
            'Für Arbeitsanweisungen bzw. Systemregeln: type=instruction bzw. type=rule. ' +
            'Deterministische Sortierung (updatedAt desc, id asc) — Offset-Paginierung ist stabil und vollständig. ' +
            'Jeder Eintrag enthält version (aktive Versionsnummer) und checksum (SHA-256 des Inhalts).',
          parameters: [
            { $ref: '#/components/parameters/Query' },
            { $ref: '#/components/parameters/ProductId' },
            { $ref: '#/components/parameters/CategoryId' },
            { $ref: '#/components/parameters/Type' },
            { $ref: '#/components/parameters/Since' },
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
          ],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EntryListPage' },
                  example: {
                    items: [
                      { id: 'a1…', knowledgeId: 'KC-0012', title: 'Rückgabe & Widerruf', summary: '14 Tage Widerruf …', contentType: 'guide', language: 'de-DE', tags: ['versand', 'widerruf'], categoryId: null, updatedAt: '2026-11-25T10:00:00.000Z' },
                    ],
                    total: 33,
                    limit: 50,
                    offset: 0,
                    hasMore: false,
                  },
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/entries/{id}': {
        get: {
          tags: ['Wissen'],
          operationId: 'getEntry',
          summary: 'Einzelnen Wissenseintrag vollständig abrufen',
          description: 'Liefert den vollständigen, freigegebenen Eintrag inkl. Markdown-Inhalt, aktiver Versionsnummer, Inhaltsprüfsumme und ggf. strukturierter Felder. Der Pfadparameter akzeptiert die UUID ODER die Wissens-ID (z. B. „KC-0009"). 404, wenn nicht aktiv/freigegeben.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'UUID oder Wissens-ID (z. B. KC-0009).' }],
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/EntryDetail' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '404': { $ref: '#/components/responses/NotFound' },
          },
        },
      },
      '/search': {
        get: {
          tags: ['Wissen'],
          operationId: 'search',
          summary: 'Volltextsuche (Kurzform von /entries?q=…)',
          parameters: [{ $ref: '#/components/parameters/Query' }, { $ref: '#/components/parameters/Limit' }, { $ref: '#/components/parameters/Offset' }],
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/EntryListPage' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/products': {
        get: {
          tags: ['Struktur'],
          operationId: 'listProducts',
          summary: 'Produkte (Produktwissensakten) auflisten',
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Product' } } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/products/{id}': {
        get: {
          tags: ['Struktur'],
          operationId: 'getProduct',
          summary: 'Produkt inkl. zugehöriger freigegebener Einträge',
          parameters: [{ $ref: '#/components/parameters/PathId' }],
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/ProductDetail' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '404': { $ref: '#/components/responses/NotFound' },
          },
        },
      },
      '/categories': {
        get: {
          tags: ['Struktur'],
          operationId: 'listCategories',
          summary: 'Ordner & Kategorien auflisten',
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Category' } } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/export': {
        get: {
          tags: ['Wissen'],
          operationId: 'exportActive',
          summary: 'Gesamtes freigegebenes Wissen als ZIP',
          description: 'Markdown-Archiv aller aktiven Einträge inkl. Ordnerstruktur, Wissensindex und manifest.json (SHA-256 je Datei — ebenfalls zur Änderungserkennung nutzbar).',
          responses: {
            '200': { description: 'ZIP-Datei', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/suggestions': {
        get: {
          tags: ['Lernsystem'],
          operationId: 'listOwnSuggestions',
          summary: 'Status eigener Lernvorschläge abrufen',
          description: 'Listet die von diesem Bot eingereichten Lernvorschläge mit aktuellem Status. Erfordert Scope „suggest".',
          parameters: [{ $ref: '#/components/parameters/Limit' }, { $ref: '#/components/parameters/Offset' }],
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/SuggestionListPage' } } } },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
          },
        },
        post: {
          tags: ['Lernsystem'],
          operationId: 'submitSuggestion',
          summary: 'Lernvorschlag einreichen',
          description:
            'Reicht einen Lernvorschlag ins Lernsystem ein (Status „new"). Erfordert Scope „suggest". ' +
            'Der Vorschlag wird NIEMALS automatisch veröffentlicht — Yusuf oder Kris geben ihn frei oder lehnen ihn ab. ' +
            'Unterstützt vier Änderungstypen über das Feld changeType: create (neues Wissen), update ' +
            '(bestehendes Wissen ersetzen), extend (bestehendes Wissen ergänzen), archive (veraltetes Wissen archivieren). ' +
            'Für update/extend/archive MÜSSEN bestehende Einträge über targets[].knowledgeId referenziert werden ' +
            '(z. B. „KC-0012"); je Eintrag können proposedTitle/proposedContent/note angegeben werden. ' +
            'Mehrfach eingereichte, noch offene Vorschläge mit gleichem Titel werden erkannt und nicht doppelt angelegt (duplicate=true).',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SuggestionInput' },
                examples: {
                  create: {
                    summary: 'Neues Wissen (create)',
                    value: {
                      changeType: 'create',
                      title: 'Hinweis zu Filament-Verstopfung ergänzen',
                      problem: 'Kunden fragen häufig nach verstopfter Düse beim FP-03.',
                      proposedSolution: 'Schritt-für-Schritt: Düse erhitzen, Reinigungsnadel verwenden …',
                      rationale: 'Kommt laut Tickets mehrfach pro Woche vor.',
                      source: 'Zendesk #4821, #4833',
                      productId: null,
                    },
                  },
                  update: {
                    summary: 'Bestehendes Wissen ersetzen (update)',
                    value: {
                      changeType: 'update',
                      title: 'Spam-Regel präzisieren',
                      rationale: 'Spam darf nicht endgültig gelöscht werden.',
                      source: 'Interne Richtlinie 2026-11',
                      targets: [
                        { knowledgeId: 'KC-0005', proposedContent: 'Spam ausschließlich in den Papierkorb verschieben. Keine endgültige Löschung.', note: 'Löschregel entfernen.' },
                      ],
                    },
                  },
                  extend: {
                    summary: 'Bestehendes Wissen ergänzen (extend)',
                    value: {
                      changeType: 'extend',
                      title: 'Eskalationsweg ergänzen',
                      targets: [{ knowledgeId: 'KC-0007', proposedContent: '\n## Eskalation\nUneinigkeit zwischen Lea und Grokbot an Kris eskalieren.' }],
                    },
                  },
                  archive: {
                    summary: 'Veraltetes Wissen archivieren (archive)',
                    value: { changeType: 'archive', title: 'Veraltete Sonderaktion entfernen', targets: [{ knowledgeId: 'KC-0099', note: 'Aktion ausgelaufen.' }] },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Angelegt (oder bestehender offener Vorschlag bei Duplikat)',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/SuggestionResult' }, example: { id: 's1…', status: 'new', duplicate: false } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        BotToken: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'kcb_<token>',
          description: 'Bearer-Token mit Präfix „kcb_". Header: `Authorization: Bearer kcb_…`. Scopes: „read" (Lesen), „suggest" (Vorschläge einreichen).',
        },
      },
      parameters: {
        Query: { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: 'Suchbegriff (Titel, Inhalt, Wissens-ID, Tag).' },
        ProductId: { name: 'productId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Nur Einträge dieses Produkts.' },
        CategoryId: { name: 'categoryId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Nur Einträge dieses Ordners/dieser Kategorie.' },
        Type: {
          name: 'type', in: 'query', required: false,
          schema: { type: 'string', enum: ['article', 'instruction', 'rule', 'guide', 'troubleshooting', 'faq', 'product_info', 'replacement', 'discount', 'answer_example', 'checklist', 'decision_tree'] },
          description: 'Inhaltstyp. Arbeitsanweisungen: instruction. Systemregeln: rule.',
        },
        Since: { name: 'since', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Nur Einträge, die seit diesem Zeitpunkt (ISO-8601) geändert wurden.' },
        Limit: { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, description: 'Max. Treffer pro Seite (1–200, Standard 50).' },
        Offset: { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0, default: 0 }, description: 'Versatz für Paginierung.' },
        PathId: { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'ID der Ressource.' },
      },
      responses: {
        Unauthorized: { description: 'Token fehlt, ungültig, abgelaufen oder widerrufen', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' }, example: { statusCode: 401, message: 'Token widerrufen' } } } },
        Forbidden: { description: 'Token hat die nötige Berechtigung (Scope) nicht', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' }, example: { statusCode: 403, message: 'Bot-Zugang hat nicht das Recht: suggest' } } } },
        NotFound: { description: 'Nicht gefunden oder nicht freigegeben', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' }, example: { statusCode: 404, message: 'Eintrag nicht gefunden oder nicht freigegeben' } } } },
        BadRequest: { description: 'Ungültige Eingabe', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' }, example: { statusCode: 400, message: 'Titel erforderlich' } } } },
      },
      schemas: {
        Ping: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            bot: { type: 'object', properties: { name: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } } } },
            knowledgeBaseId: { type: 'string', format: 'uuid' },
            activeCount: { type: 'integer' },
            lastUpdatedAt: { type: 'string', format: 'date-time', nullable: true },
            releaseRevision: { type: 'integer' },
          },
        },
        Release: {
          type: 'object',
          properties: {
            knowledgeBaseId: { type: 'string', format: 'uuid' },
            activeCount: { type: 'integer' },
            lastUpdatedAt: { type: 'string', format: 'date-time', nullable: true },
            releaseRevision: { type: 'integer', description: 'Monoton nicht-abnehmende Revision (Epoch-ms der letzten Änderung) zur Änderungserkennung.' },
          },
        },
        EntryListItem: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            knowledgeId: { type: 'string', example: 'KC-0012' },
            title: { type: 'string' },
            summary: { type: 'string', nullable: true },
            contentType: { type: 'string' },
            language: { type: 'string', example: 'de-DE' },
            tags: { type: 'array', items: { type: 'string' } },
            categoryId: { type: 'string', format: 'uuid', nullable: true },
            version: { type: 'integer', nullable: true, description: 'Aktive Versionsnummer des Eintrags.' },
            checksum: { type: 'string', nullable: true, description: 'SHA-256 des aktuellen Inhalts (zur Änderungserkennung).' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        EntryDetail: {
          allOf: [
            { $ref: '#/components/schemas/EntryListItem' },
            { type: 'object', properties: { content: { type: 'string', description: 'Markdown-Inhalt' }, structured: { type: 'object', nullable: true, description: 'Strukturierte Felder (z. B. Wenn-dann-Regel)' } } },
          ],
        },
        EntryListPage: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { $ref: '#/components/schemas/EntryListItem' } },
            total: { type: 'integer' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            hasMore: { type: 'boolean' },
          },
        },
        Product: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            sku: { type: 'string', nullable: true },
            categoryId: { type: 'string', format: 'uuid', nullable: true },
          },
        },
        ProductDetail: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            sku: { type: 'string', nullable: true },
            articles: {
              type: 'array',
              items: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, knowledgeId: { type: 'string' }, title: { type: 'string' }, contentType: { type: 'string' } } },
            },
          },
        },
        Category: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            parentId: { type: 'string', format: 'uuid', nullable: true },
            name: { type: 'string' },
            kind: { type: 'string', enum: ['folder', 'product', 'system'] },
          },
        },
        SuggestionInput: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string', description: 'Pflichtfeld. Kurzer, eindeutiger Titel des Vorschlags.' },
            changeType: {
              type: 'string', enum: ['create', 'update', 'extend', 'archive'], default: 'create',
              description: 'Art der Änderung. create=neu, update=ersetzen, extend=ergänzen, archive=archivieren. Für update/extend/archive ist targets erforderlich.',
            },
            targets: {
              type: 'array',
              description: 'Betroffene bestehende Einträge (nur für update/extend/archive).',
              items: {
                type: 'object',
                required: ['knowledgeId'],
                properties: {
                  knowledgeId: { type: 'string', description: 'Wissens-ID des Ziel-Eintrags, z. B. „KC-0012".' },
                  baseVersion: { type: 'integer', description: 'Optional. Versionsnummer, auf der der Vorschlag basiert (für Konfliktprüfung; sonst automatisch gesetzt).' },
                  proposedTitle: { type: 'string', description: 'Optional. Neuer Titel.' },
                  proposedContent: { type: 'string', description: 'Vorgeschlagener neuer Inhalt (update) bzw. Ergänzung (extend). Bei archive nicht nötig.' },
                  note: { type: 'string', description: 'Optional. Hinweis an die freigebende Person.' },
                },
              },
            },
            problem: { type: 'string', description: 'Optional. Welches Problem/welche Lücke wird adressiert?' },
            proposedSolution: { type: 'string', description: 'Optional (v. a. create). Vorgeschlagene Antwort/Regel/Lösung.' },
            rationale: { type: 'string', description: 'Optional. Begründung der Änderung / Belege.' },
            source: { type: 'string', description: 'Optional. Quellen und Referenzen (z. B. Ticket-Nummern, Richtlinie).' },
            productId: { type: 'string', format: 'uuid', nullable: true, description: 'Optional. Bezug zu einem Produkt.' },
          },
        },
        SuggestionResult: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['new', 'reviewing', 'approved', 'rejected', 'deferred', 'converted'] },
            changeType: { type: 'string', enum: ['create', 'update', 'extend', 'archive'] },
            duplicate: { type: 'boolean', description: 'true, wenn ein offener Vorschlag gleichen Titels bereits existierte (kein neuer angelegt).' },
            possibleDuplicates: {
              type: 'array',
              description: 'Nur bei changeType=create: inhaltlich ähnliche AKTIVE Einträge (Warnung, keine Blockade). Prüfe, ob statt eines neuen Eintrags ein update/extend sinnvoll ist.',
              items: {
                type: 'object',
                properties: {
                  knowledgeId: { type: 'string', example: 'KC-0015' },
                  title: { type: 'string' },
                  score: { type: 'number', description: 'Ähnlichkeit 0..1 (höher = ähnlicher).' },
                },
              },
            },
            recommendation: {
              type: 'string',
              nullable: true,
              enum: ['update', 'extend', null],
              description: 'Empfehlung bei starker Ähnlichkeit: lieber update/extend auf den ähnlichsten Eintrag statt create. null = kein ähnlicher Eintrag.',
            },
          },
        },
        SuggestionListItem: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            status: { type: 'string', enum: ['new', 'reviewing', 'approved', 'rejected', 'deferred', 'converted'] },
            changeType: { type: 'string', enum: ['create', 'update', 'extend', 'archive'] },
            targetArticleIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
            productId: { type: 'string', format: 'uuid', nullable: true },
            convertedArticleId: { type: 'string', format: 'uuid', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        SuggestionListPage: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { $ref: '#/components/schemas/SuggestionListItem' } },
            total: { type: 'integer' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            hasMore: { type: 'boolean' },
          },
        },
        Error: {
          type: 'object',
          properties: { statusCode: { type: 'integer' }, message: { type: 'string' }, error: { type: 'string' } },
        },
      },
    },
  };
}
