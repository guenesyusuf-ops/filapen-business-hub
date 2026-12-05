/**
 * No-Progress-Breaker + Sturmschutz für die Weckmechanik — KOSTENSCHUTZ (§1/§2 des Auftrags).
 *
 * Rein deterministisch, KEINE KI, KEINE zweite Auftragssteuerung: entscheidet nur, ob ein
 * ohnehin anstehender Weckruf (dispatchWebhook) ausgelöst werden darf. Verhindert, dass ein
 * nicht reagierender oder nicht erreichbarer Bot (z. B. erschöpftes Guthaben) fortlaufend
 * unnötig aktiviert wird.
 *
 * Kernregeln:
 *  - Zählt NUR fruchtlose Weckrufe (Weckruf erfolgt, aber trotz fälliger Aufträge keine Übernahme).
 *  - Hohes Kundenaufkommen MIT Fortschritt (inflight>0 oder Übernahme erfolgt) löst NIE eine Sperre aus.
 *  - Nach `limit` fruchtlosen Weckrufen: vorübergehende Sperre für `suppressMs` (nie endlos).
 *  - Nach Ablauf: genau EIN kontrollierter erneuter Versuch; bleibt er fruchtlos, erneut `suppressMs`.
 *  - Eine erfolgreiche Übernahme (an anderer Stelle, in claimNext) setzt alles zurück → Normalbetrieb.
 *  - Lea und Grokbot werden getrennt bewertet (eigener State je Rolle).
 */

export interface WakeGuardState {
  noClaim: number;
  suppressedUntil: Date | null;
  reason: string | null;
  lastActivation: Date | null;
  lastClaim: Date | null;
}

export interface WakeGuardCtx {
  now: number;
  inflight: number;
  dueCount: number;
  limit: number; // fruchtlose Weckrufe bis zur Sperre
  suppressMs: number; // Dauer der vorübergehenden Sperre / Abstand der kontrollierten Versuche
}

export interface WakeGuardPatch {
  noClaim?: number;
  suppressedUntil?: Date | null;
  reason?: string | null;
}

export interface WakeGuardDecision {
  allow: boolean; // darf jetzt geweckt werden?
  suppressed: boolean; // ist die Rolle aktuell gesperrt?
  controlledRetry: boolean; // dieser Weckruf ist der kontrollierte Wiederholungsversuch
  reason: string | null;
  patch: WakeGuardPatch | null; // zu speichernde Änderungen (null = nichts ändern)
}

const resetPatch = (s: WakeGuardState): WakeGuardPatch | null =>
  s.noClaim !== 0 || s.suppressedUntil || s.reason ? { noClaim: 0, suppressedUntil: null, reason: null } : null;

export function decideWakeGuard(s: WakeGuardState, c: WakeGuardCtx): WakeGuardDecision {
  const now = c.now;

  // 1) Bot arbeitet nachweislich (inflight>0) → nie sperren, State zurücksetzen.
  if (c.inflight > 0) {
    return { allow: true, suppressed: false, controlledRetry: false, reason: null, patch: resetPatch(s) };
  }

  // 2) Aktuell gesperrt und Fenster noch offen → kein Weckruf.
  if (s.suppressedUntil && now < s.suppressedUntil.getTime()) {
    return { allow: false, suppressed: true, controlledRetry: false, reason: s.reason, patch: null };
  }

  // 3) Sperrfenster abgelaufen → genau EIN kontrollierter Versuch, Fenster neu armieren
  //    (bleibt er fruchtlos, greift beim nächsten Mal wieder Fall 2).
  if (s.suppressedUntil && now >= s.suppressedUntil.getTime()) {
    return {
      allow: true, suppressed: false, controlledRetry: true, reason: s.reason,
      patch: { suppressedUntil: new Date(now + c.suppressMs) },
    };
  }

  // 4) Nicht gesperrt: war der VORHERIGE Weckruf fruchtlos (Weckruf erfolgt, keine Übernahme, Arbeit fällig)?
  const priorFruitless =
    !!s.lastActivation &&
    (!s.lastClaim || s.lastClaim.getTime() <= s.lastActivation.getTime()) &&
    c.dueCount > 0;

  if (priorFruitless) {
    const n = s.noClaim + 1;
    if (n >= c.limit) {
      const reason = `${c.limit} Aktivierungen ohne Auftragsübernahme`;
      return {
        allow: false, suppressed: true, controlledRetry: false, reason,
        patch: { noClaim: n, suppressedUntil: new Date(now + c.suppressMs), reason },
      };
    }
    return { allow: true, suppressed: false, controlledRetry: false, reason: null, patch: { noClaim: n } };
  }

  // 5) Fortschritt oder erster Weckruf → ggf. zurücksetzen und wecken.
  return { allow: true, suppressed: false, controlledRetry: false, reason: null, patch: resetPatch(s) };
}
