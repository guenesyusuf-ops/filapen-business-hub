'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, FlaskConical, User, Bot, ShieldCheck, Zap, FileText, Paperclip, Download, Forward } from 'lucide-react';
import { PageHeader, Card, CardBody, CardHeader, StatusPill, buttonClass, Textarea, Button } from '@/components/ds';
import { csApi, CsTicketDetail, CS_STATUS_LABELS, CsTicketStatus, CsAttachment, fetchAttachmentBlobUrl } from '@/lib/customer-service';
import { renderCustomerEmailHtml, splitEmailBody, compactUrls } from '@/lib/email-format';
import { useAuthStore } from '@/stores/auth';

const EXEC_STATUS_LABEL: Record<string, string> = { succeeded: 'ausgeführt', blocked: 'blockiert', failed: 'fehlgeschlagen', pending: 'läuft', sending: 'wird gesendet', unknown: 'unklar' };
const ASSIGNEES: Array<{ key: string; label: string }> = [{ key: 'kris', label: 'Kris' }, { key: 'yusuf', label: 'Geschäftsführung' }, { key: 'lager', label: 'Lager' }];
const fmtBytes = (n: number | null) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** Anhang: Bildvorschau / Video / Download — authentifiziert als Blob geladen (nie öffentlich). */
function AttachmentItem({ att }: { att: CsAttachment }) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const isImage = (att.contentType ?? '').startsWith('image/');
  const isVideo = (att.contentType ?? '').startsWith('video/');
  useEffect(() => {
    let revoked: string | null = null;
    if (att.available && (isImage || isVideo)) {
      fetchAttachmentBlobUrl(att.id).then((u) => { revoked = u; setUrl(u); }).catch(() => setErr(true));
    }
    return () => { if (revoked) URL.revokeObjectURL(revoked); };
  }, [att.id, att.available, isImage, isVideo]);
  const download = async () => {
    try {
      const u = await fetchAttachmentBlobUrl(att.id, true);
      const a = document.createElement('a'); a.href = u; a.download = att.name ?? 'anhang'; a.click();
      setTimeout(() => URL.revokeObjectURL(u), 10000);
    } catch { setErr(true); }
  };
  return (
    <div className="rounded-lg border border-[var(--border-color)] p-2 flex flex-col gap-1 w-[180px]">
      <div className="h-[120px] flex items-center justify-center bg-[var(--bg-secondary)]/40 rounded overflow-hidden">
        {!att.available ? <span className="text-[11px] text-[rgb(var(--color-warning))] px-2 text-center">An der Quelle nicht verfügbar</span>
          : isImage && url ? <img src={url} alt={att.name ?? ''} className="max-h-[120px] max-w-full object-contain" />
          : isVideo && url ? <video src={url} controls className="max-h-[120px] max-w-full" />
          : err ? <span className="text-[11px] text-[rgb(var(--color-error))]">Fehler</span>
          : (isImage || isVideo) ? <span className="text-[11px] text-[var(--text-tertiary)]">lädt …</span>
          : <Paperclip size={28} className="text-[var(--text-tertiary)]" />}
      </div>
      <div className="text-[11px] text-[var(--text-primary)] truncate" title={att.name ?? ''}>{att.name ?? 'Anhang'}</div>
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-[var(--text-tertiary)]">{fmtBytes(att.size)}{att.isInline ? ' · inline' : ''}</span>
        {att.available && <button onClick={download} className="text-[11px] text-primary-500 inline-flex items-center gap-1"><Download size={11} />Download</button>}
      </div>
    </div>
  );
}

const TONE: Record<CsTicketStatus, 'ok' | 'warn' | 'crit' | 'neutral' | 'info'> = {
  new: 'info', in_progress: 'info', waiting_for_review: 'warn', revision_required: 'warn', approved: 'ok',
  waiting_for_send: 'warn', waiting_for_customer: 'neutral', waiting_for_yusuf: 'warn', waiting_for_kris: 'warn', waiting_for_lager: 'warn', template_created: 'warn', blocked: 'crit', resolved: 'ok', age_excluded: 'neutral',
};
const DEC_TONE: Record<string, 'ok' | 'warn' | 'crit' | 'neutral'> = { approved: 'ok', revision_required: 'warn', escalate_kris: 'warn', escalate_yusuf: 'warn', blocked: 'crit' };
const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');
const CLOSE_REASON: Record<string, string> = {
  answered_complete: 'Vollständig beantwortet (Grokbot-Freigabe)',
  covered_by_common_answer: 'Durch gemeinsame Antwort eines Haupttickets beantwortet',
  answered_by_staff: 'Durch Mitarbeiter beantwortet (Outlook/Hub)',
  age_exceeded_30d: 'Älter als 30 Tage (ausgeschlossen)',
};
// Nachrichtentyp eindeutig benennen (Punkt 3) — Farbe hat IMMER zusätzlich eine deutsche Beschriftung.
// Die sechs vereinbarten Farben (Hell-Hintergrund / Akzent): Blau Kunde, Grün versendet, Violett intern,
// Gelb Vorlage/wartend, Rot Fehler, Grau neutral/System.
const CS_COLORS = {
  blue: { bg: '#EFF6FF', color: '#2563EB' },
  green: { bg: '#F0FDF4', color: '#15803D' },
  violet: { bg: '#F5F3FF', color: '#7C3AED' },
  yellow: { bg: '#FFFBEB', color: '#B45309' },
  red: { bg: '#FEF2F2', color: '#DC2626' },
  grey: { bg: '#F1F5F9', color: '#64748B' },
};
function msgKind(msg: any): { label: string; color: string; bg: string; badge?: string } {
  if (msg.direction === 'inbound') return { label: 'Eingegangene Kundennachricht', ...CS_COLORS.blue };
  if (msg.direction === 'outbound') return { label: msg.author === 'staff' ? 'Versendete Mitarbeiterantwort' : 'Versendete Bot-Antwort', ...CS_COLORS.green, badge: 'Versendet' };
  // internal: Unterart aus dem Betreff ableiten (Weiterleitung / interne E-Mail / Bestellnotiz / Arbeitsanweisung)
  const s = String(msg.subject ?? '').toLowerCase();
  if (s.startsWith('weiterleitung') || s.startsWith('interne e-mail')) return { label: s.startsWith('weiterleitung') ? 'Interne Weiterleitung' : 'Interne E-Mail', ...CS_COLORS.violet };
  if (s.startsWith('unzustellbar')) return { label: 'Unzustellbarkeitsmeldung (NDR)', ...CS_COLORS.red };
  const label = s.startsWith('shopify-bestellnotiz') ? 'Shopify-Bestellnotiz' : msg.author === 'staff' ? 'Interne Arbeitsanweisung' : 'Interne Kommunikation';
  return { label, ...CS_COLORS.grey };
}

export default function CsTicketDetailPage() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  // Super-Admin/Owner (und Admins) dürfen jede Mitarbeiteranfrage bearbeiten — unabhängig von der Zuweisung.
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const [t, setT] = useState<CsTicketDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [atts, setAtts] = useState<CsAttachment[]>([]);
  const [instruction, setInstruction] = useState('');
  const [tplEdit, setTplEdit] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setT(await csApi.getTicket(id));
      csApi.listTicketAttachments(id).then(setAtts).catch(() => setAtts([]));
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const reassignTicket = async (assignee: string) => {
    setBusy('assign');
    try { await csApi.assignTicket(id, assignee); await load(); }
    catch (e: any) { setError(e.message ?? 'Weiterleitung fehlgeschlagen'); } finally { setBusy(null); }
  };
  const reassignStaff = async (srId: string, assignee: string) => {
    setBusy(srId);
    try { await csApi.reassignStaffRequest(srId, assignee); await load(); }
    catch (e: any) { setError(e.message ?? 'Weiterleitung fehlgeschlagen'); } finally { setBusy(null); }
  };
  const goBack = () => { if (typeof window !== 'undefined' && window.history.length > 1) router.back(); else router.push('/customer-service/tickets'); };

  const doInstruct = async (mode: 'auto' | 'template') => {
    const text = instruction.trim();
    if (!text) return;
    setBusy('instruct');
    try { await csApi.instructTicket(id, text, mode); setInstruction(''); await load(); }
    catch (e: any) { setError(e.message ?? 'Anweisung fehlgeschlagen'); } finally { setBusy(null); }
  };
  const doSendTemplate = async (draftId: string) => {
    setBusy(`send-${draftId}`);
    try { await csApi.sendTemplateOrder(id, draftId); await load(); }
    catch (e: any) { setError(e.message ?? 'Versandauftrag fehlgeschlagen'); } finally { setBusy(null); }
  };
  const doSaveTemplate = async (draftId: string) => {
    const body = (tplEdit[draftId] ?? '').trim();
    if (!body) return;
    setBusy(`edit-${draftId}`);
    try { await csApi.editTemplate(id, draftId, body); setTplEdit((s) => { const n = { ...s }; delete n[draftId]; return n; }); await load(); }
    catch (e: any) { setError(e.message ?? 'Bearbeiten fehlgeschlagen'); } finally { setBusy(null); }
  };

  const answerStaff = async (srId: string) => {
    const txt = (answers[srId] ?? '').trim();
    if (!txt) return;
    setBusy(srId);
    try { await csApi.answerStaffRequest(srId, txt); setAnswers((a) => ({ ...a, [srId]: '' })); await load(); }
    catch (e: any) { setError(e.message ?? 'Antwort fehlgeschlagen'); } finally { setBusy(null); }
  };

  if (loading) return <div className="max-w-5xl mx-auto px-4 py-10 text-[14px] text-[var(--text-tertiary)]">Lädt …</div>;
  if (error || !t) return <div className="max-w-5xl mx-auto px-4 py-10 text-[14px] text-[rgb(var(--color-error))]">{error ?? 'Nicht gefunden'}</div>;

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow={`Ticket ${t.ticketNo}`}
        title={t.subject || '(ohne Betreff)'}
        actions={<button onClick={goBack} className={buttonClass('ghost', 'md')}><ArrowLeft size={16} /> Zurück</button>}
      />

      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={TONE[t.status]}>{CS_STATUS_LABELS[t.status]}</StatusPill>
        {t.simulated && <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-tertiary)] inline-flex items-center gap-1"><FlaskConical size={11} />SIMULIERT</span>}
        {t.priority && <span className="text-[12px] text-[var(--text-tertiary)]">Priorität: {t.priority}</span>}
        {t.assignee && <span className="text-[12px] text-[var(--text-tertiary)]">· zuständig: {t.assignee}</span>}
      </div>

      {/* Weiterleiten / Zuständigkeit (Prio 5) — nur Owner/Admin; keine E-Mail, keine Kundenantwort. */}
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="text-[var(--text-tertiary)] inline-flex items-center gap-1"><Forward size={13} />Weiterleiten an:</span>
          {ASSIGNEES.map((as) => (
            <button key={as.key} disabled={busy === 'assign' || t.assignee === as.key} onClick={() => reassignTicket(as.key)} className={buttonClass('ghost', 'sm')}>{as.label}</button>
          ))}
        </div>
      )}

      {/* Kundeninfo */}
      <Card>
        <CardHeader title="Kunde & Bestellung" />
        <CardBody>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-[13px]">
            <div><div className="text-[var(--text-tertiary)]">Name</div><div className="text-[var(--text-primary)]">{t.customerName ?? '—'}</div></div>
            <div><div className="text-[var(--text-tertiary)]">E-Mail</div><div className="text-[var(--text-primary)] truncate">{t.customerEmail ?? '—'}</div></div>
            <div><div className="text-[var(--text-tertiary)]">Bestellnummer</div><div className="text-[var(--text-primary)] flex items-center gap-1.5">{t.orderNumber ? `#${t.orderNumber.replace(/^#/, '')}` : '—'}{t.orderNumber && t.orderNumberVerified === false && <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: '#FFFBEB', color: '#B45309' }} title="Aus dem Text erkannt, noch nicht gegen Shopify verifiziert">erkannt, nicht verifiziert</span>}{t.orderNumber && t.orderNumberVerified === true && <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: '#F0FDF4', color: '#15803D' }}>verifiziert</span>}</div></div>
            <div><div className="text-[var(--text-tertiary)]">Produkt</div><div className="text-[var(--text-primary)]">{t.product ?? '—'}</div></div>
            <div><div className="text-[var(--text-tertiary)]">Kanal</div><div className="text-[var(--text-primary)]">{t.channel ?? '—'}</div></div>
            <div><div className="text-[var(--text-tertiary)]">Eingang</div><div className="text-[var(--text-primary)]">{dt(t.firstMessageAt)}</div></div>
          </div>
          {/* AB14: verifizierte Shopify-Bestelldaten (nur lesend, gegen Kundenidentität bestätigt) */}
          {t.orderNumberVerified === true && t.orderInfo && (
            <div className="mt-3 rounded-lg p-3 text-[13px]" style={{ background: '#F0FDF4', border: '1px solid #15803D40' }}>
              <div className="flex items-center gap-2 flex-wrap mb-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: '#15803D' }}>Verifizierte Bestellung {t.orderInfo.name ?? ''}</span>
                {t.orderInfo.financialStatus && <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">Zahlung: {t.orderInfo.financialStatus}</span>}
                <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">Versand: {t.orderInfo.fulfillmentStatus ?? 'unversendet'}</span>
                {t.orderInfo.cancelledAt && <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: '#FEF2F2', color: '#DC2626' }}>storniert</span>}
                {t.orderInfo.totalPrice && <span className="text-[11px] text-[var(--text-tertiary)]">{t.orderInfo.totalPrice} {t.orderInfo.currency}</span>}
              </div>
              {Array.isArray(t.orderInfo.lineItems) && t.orderInfo.lineItems.length > 0 && (
                <ul className="list-disc pl-5 text-[var(--text-primary)] flex flex-col gap-0.5">
                  {t.orderInfo.lineItems.map((li, i) => <li key={i}>{li.quantity ?? 1}× {li.title}{li.variant ? ` (${li.variant})` : ''}{li.sku ? ` · SKU ${li.sku}` : ''}{li.fulfillmentStatus ? ` — ${li.fulfillmentStatus}` : ''}</li>)}
                </ul>
              )}
              {Array.isArray(t.orderInfo.fulfillments) && t.orderInfo.fulfillments.some((f) => f.trackingNumber) && (
                <div className="mt-1 text-[12px] text-[var(--text-secondary)]">Sendung: {t.orderInfo.fulfillments.filter((f) => f.trackingNumber).map((f) => `${f.trackingCompany ?? ''} ${f.trackingNumber}`.trim()).join(', ')}</div>
              )}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Abschluss & zusammengehörige Tickets (Abschnitt 3) */}
      {((t as any).resolvedReason || (t as any).resolvedByTicketNo || t.status === 'resolved' || t.status === 'age_excluded' || ((t as any).related?.length > 0)) && (
        <Card>
          <CardHeader title="Abschluss & zusammengehörige Tickets" />
          <CardBody>
            <div className="flex flex-col gap-2 text-[13px]">
              {(t.status === 'resolved' || t.status === 'age_excluded') && (
                <div>
                  <span className="text-[var(--text-tertiary)]">Abschlussgrund: </span>
                  <span className="text-[var(--text-primary)]">{CLOSE_REASON[(t as any).resolvedReason] ?? (t as any).resolvedReason ?? (t.status === 'age_excluded' ? 'Älter als 30 Tage (ausgeschlossen)' : '—')}</span>
                  {(t as any).resolvedAt && <span className="text-[var(--text-tertiary)]"> · {dt((t as any).resolvedAt)}</span>}
                </div>
              )}
              {(t as any).resolvedByTicketNo && (t as any).resolvedByTicketId && (
                <div>
                  <span className="text-[var(--text-tertiary)]">Beantwortet über Hauptticket: </span>
                  <button className="text-primary-500 underline" onClick={() => router.push(`/customer-service/tickets/${(t as any).resolvedByTicketId}`)}>{(t as any).resolvedByTicketNo}</button>
                </div>
              )}
              {(t as any).related?.length > 0 && (
                <div>
                  <div className="text-[var(--text-tertiary)] mb-1">Zusammengehörige Tickets (gleicher Kunde/Bestellung):</div>
                  <div className="flex flex-col gap-1">
                    {(t as any).related.map((s: any) => (
                      <div key={s.ticketId} className="flex flex-wrap items-center gap-2">
                        <button className="text-primary-500 underline" onClick={() => router.push(`/customer-service/tickets/${s.ticketId}`)}>{s.ticketNo}</button>
                        <StatusPill tone={s.answered ? 'ok' : 'warn'}>{s.answered ? 'beantwortet' : 'offen'}</StatusPill>
                        {s.coveredByTicketNo && <span className="text-[var(--text-tertiary)]">über {s.coveredByTicketNo}</span>}
                        {s.answeredAt && <span className="text-[var(--text-tertiary)]">· {dt(s.answeredAt)}</span>}
                        <span className="text-[var(--text-tertiary)] truncate max-w-[280px]">{s.subject ?? ''}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Kommunikationsverlauf */}
      <Card>
        <CardHeader title="Kommunikationsverlauf" meta={`${t.messages.length} Nachrichten`} />
        <CardBody>
          <div className="flex flex-col gap-2">
            {t.messages.map((msg, idx) => {
              const k = msgKind(msg);
              const { main, quoted } = splitEmailBody(msg.body);
              // Die letzten beiden Nachrichten offen (Kontext sofort sichtbar), ältere einzeln aufklappbar.
              const openByDefault = idx >= t.messages.length - 2;
              return (
              <details key={msg.id} open={openByDefault} className="rounded-lg border group/msg" style={{ borderColor: `${k.color}55`, background: k.bg }}>
                <summary className="cursor-pointer select-none p-3 flex items-center gap-2 text-[12px] flex-wrap" style={{ color: k.color }}>
                  {msg.author === 'customer' ? <User size={12} /> : msg.author === 'staff' ? <ShieldCheck size={12} /> : <Bot size={12} />}
                  <span className="font-semibold">{k.label}</span>
                  {k.badge && <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: `${k.color}22`, color: k.color }}>{k.badge}</span>}
                  <span className="text-[var(--text-tertiary)]">· {dt(msg.receivedAt ?? msg.createdAt)}</span>
                  {msg.fromAddress && <span className="text-[var(--text-tertiary)] truncate max-w-[200px]">· von {msg.fromAddress}</span>}
                </summary>
                <div className="px-3 pb-3">
                  {msg.subject && <div className="text-[13px] font-medium text-[var(--text-primary)] mb-1">{msg.subject}</div>}
                  <div className="text-[13px] text-[var(--text-primary)] whitespace-pre-wrap break-words">{compactUrls(main)}</div>
                  {quoted && (
                    <details className="mt-2">
                      <summary className="cursor-pointer select-none text-[12px] text-[var(--text-tertiary)]">Zitierte Korrespondenz / Signatur / Bestätigung anzeigen</summary>
                      <div className="mt-1 text-[12px] text-[var(--text-tertiary)] whitespace-pre-wrap break-words border-l-2 border-[var(--border-color)] pl-2">{compactUrls(quoted)}</div>
                    </details>
                  )}
                </div>
              </details>
            ); })}
            {t.messages.length === 0 && <p className="text-[13px] text-[var(--text-tertiary)]">Keine Nachrichten.</p>}
          </div>
        </CardBody>
      </Card>

      {/* Kundenanhänge (Bilder/Videos/PDFs) */}
      {atts.length > 0 && (
        <Card>
          <CardHeader title="Anhänge des Kunden" meta={`${atts.length}`} />
          <CardBody>
            <div className="flex flex-wrap gap-3">
              {atts.map((att) => <AttachmentItem key={att.id} att={att} />)}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Zusammenfassung des Tickets — bevorzugt die inhaltliche KI-Zusammenfassung (AB14); ersatzweise die
          aus dem Verlauf abgeleitete. Neutraler Hintergrund (grau). Oberhalb der Mitarbeiteranfragen. */}
      {(t.aiSummary && Object.keys(t.aiSummary).length > 0) ? (
        <Card>
          <CardHeader title="Zusammenfassung des Tickets" meta={t.aiSummaryAt ? `KI · ${dt(t.aiSummaryAt)}` : 'KI'} />
          <CardBody>
            <div className="rounded-lg border border-[#64748B]/25 bg-[#F1F5F9]/60 p-3 flex flex-col gap-3 text-[13px]">
              {([
                ['Was möchte der Kunde?', t.aiSummary.anliegen],
                ['Was wurde dem Kunden geantwortet?', t.aiSummary.geantwortet],
                ['Was ist bisher passiert?', t.aiSummary.passiert],
                ['Was wurde intern entschieden?', t.aiSummary.intern_entschieden],
                ['Aktueller Stand', t.aiSummary.aktueller_stand],
                ['Was muss als Nächstes passieren?', t.aiSummary.naechster_schritt],
              ] as [string, string[] | undefined][]).filter(([, items]) => items && items.length > 0).map(([label, items]) => (
                <div key={label}>
                  <div className="text-[12px] font-semibold text-[#64748B] uppercase tracking-wide">{label}</div>
                  <ul className="mt-0.5 list-disc pl-5 text-[var(--text-primary)] flex flex-col gap-0.5">
                    {items!.map((x, i) => <li key={i}>{x}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      ) : t.summary && (
        <Card>
          <CardHeader title="Zusammenfassung des Tickets" meta="wird aktualisiert" />
          <CardBody>
            <div className="rounded-lg border border-[#64748B]/25 bg-[#F1F5F9]/60 p-3 flex flex-col gap-3 text-[13px]">
              <div className="text-[12px] text-[var(--text-tertiary)]">Inhaltliche KI-Zusammenfassung wird erstellt – vorläufige Übersicht:</div>
              {t.summary.wants && (
                <div>
                  <div className="text-[12px] font-semibold text-[#64748B] uppercase tracking-wide">Was möchte der Kunde?</div>
                  <div className="text-[var(--text-primary)] mt-0.5">{t.summary.wants}</div>
                </div>
              )}
              {([
                ['Was wurde dem Kunden geantwortet?', t.summary.answered],
                ['Durchgeführte Maßnahmen', t.summary.measures],
                ['Mitarbeiterentscheidungen & Anweisungen', t.summary.staffDecisions],
                ['Was ist noch offen?', t.summary.open],
                ['Fristen & Zusagen', t.summary.deadlines],
              ] as [string, string[]][]).filter(([, items]) => items && items.length > 0).map(([label, items]) => (
                <div key={label}>
                  <div className="text-[12px] font-semibold text-[#64748B] uppercase tracking-wide">{label}</div>
                  <ul className="mt-0.5 list-disc pl-5 text-[var(--text-primary)] flex flex-col gap-0.5">
                    {items.map((x, i) => <li key={i}>{x}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Aktuelle Kundenantwort — die aktuell relevante, NOCH NICHT versendete reguläre Antwort direkt
          sichtbar (nicht hinter technischen Details). Vorlagen haben ihre eigene Karte darunter. */}
      {(() => {
        const cur = t.drafts.filter((d) => !d.templateOnly && d.status !== 'sent' && d.status !== 'superseded' && d.status !== 'rejected').sort((a, b) => b.versionNum - a.versionNum)[0];
        if (!cur) return null;
        const validAppr = t.approvals.find((a) => a.decision === 'approved' && a.valid && !a.usedAt);
        const lastBlock = t.executions.filter((x) => x.status === 'blocked').sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];
        const sent = t.executions.some((x) => x.actionType === 'send_email' && x.status === 'succeeded');
        if (sent) return null;
        const statusLabel = cur.status === 'submitted' ? 'Wartet auf Grokbot' : (validAppr ? 'Freigegeben – Versand ausstehend' : 'Entwurf erstellt');
        const tone = validAppr ? '#15803D' : '#B45309';
        return (
          <Card>
            <CardHeader title="Aktuelle Kundenantwort" />
            <CardBody>
              <div className="rounded-lg p-3 flex flex-col gap-2" style={{ background: validAppr ? '#F0FDF4' : '#FFFBEB', border: `1px solid ${tone}40` }}>
                <div className="flex items-center gap-2 flex-wrap text-[12px]">
                  <span className="px-1.5 py-0.5 rounded font-medium" style={{ background: `${tone}22`, color: tone }}>{statusLabel}</span>
                  <span className="text-[var(--text-tertiary)]">Erstellt {dt(cur.createdAt)}</span>
                  {validAppr && <span className="text-[var(--text-tertiary)]">· freigegeben {dt(validAppr.createdAt)}</span>}
                </div>
                {cur.subject && <div className="text-[13px] font-medium text-[var(--text-primary)]">{cur.subject}</div>}
                {cur.body && <div className="rounded-lg border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)] p-3 text-[13px]" dangerouslySetInnerHTML={{ __html: renderCustomerEmailHtml(cur.body) }} />}
                {lastBlock?.detail?.reason
                  ? <div className="text-[12px]" style={{ color: '#DC2626' }}>Versand aktuell blockiert: {lastBlock.detail.reason}. Nächster Schritt wird nach Wegfall der Sperre serverseitig ausgeführt.</div>
                  : validAppr
                    ? <div className="text-[12px] text-[var(--text-secondary)]">Reguläre Antwort — wird nach Ablauf der 60-Minuten-Wartezeit (ab der ersten unbeantworteten Kundennachricht) automatisch serverseitig versendet. Kein manueller Freigabeknopf nötig.</div>
                    : <div className="text-[12px] text-[var(--text-secondary)]">In Prüfung durch Grokbot.</div>}
              </div>
            </CardBody>
          </Card>
        );
      })()}

      {/* Ausdrücklich angeforderte Vorlagen — NICHT versendet, warten auf Versandauftrag (gelb/orange). */}
      {t.drafts.filter((d) => d.templateOnly && d.status !== 'sent' && d.status !== 'superseded' && d.status !== 'rejected').map((d) => (
        <Card key={`tpl-${d.id}`}>
          <CardHeader title="Vorlage – nicht versendet" meta={`v${d.versionNum}`} />
          <CardBody>
            <div className="rounded-lg border border-[rgb(var(--color-warning))]/45 bg-[rgb(var(--color-warning))]/8 p-3 flex flex-col gap-2">
              <div className="flex items-center gap-2 flex-wrap text-[12px]">
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[rgb(var(--color-warning))]/15 text-[rgb(var(--color-warning))] font-medium">Nur Vorlage · nicht versendet</span>
                <span className="text-[var(--text-tertiary)]">{d.status === 'approved' ? 'freigegeben' : d.status === 'submitted' ? 'in Prüfung' : d.status}</span>
              </div>
              {d.subject && <div className="text-[13px] font-medium text-[var(--text-primary)]">{d.subject}</div>}
              {tplEdit[d.id] === undefined
                ? (d.body && <div className="rounded-lg border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)] p-3" dangerouslySetInnerHTML={{ __html: renderCustomerEmailHtml(d.body) }} />)
                : <Textarea rows={8} value={tplEdit[d.id]} onChange={(e) => setTplEdit((s) => ({ ...s, [d.id]: e.target.value }))} placeholder="Vorlagentext bearbeiten …" />}
              {isAdmin && (
                <div className="flex items-center gap-2 flex-wrap">
                  {tplEdit[d.id] === undefined ? (
                    <>
                      <button className={buttonClass('ghost', 'sm')} onClick={() => setTplEdit((s) => ({ ...s, [d.id]: d.body ?? '' }))}>Bearbeiten</button>
                      <Button variant="primary" size="sm" loading={busy === `send-${d.id}`} onClick={() => doSendTemplate(d.id)}>Versenden (Versandauftrag an Lea)</Button>
                      <span className="text-[11px] text-[var(--text-tertiary)]">Durchläuft Prüfung/Freigabe und serverseitigen Versand — keine Umgehung der Sicherheitsprüfungen.</span>
                    </>
                  ) : (
                    <>
                      <Button variant="primary" size="sm" loading={busy === `edit-${d.id}`} onClick={() => doSaveTemplate(d.id)}>Speichern & erneut durch Grokbot prüfen</Button>
                      <button className={buttonClass('ghost', 'sm')} onClick={() => setTplEdit((s) => { const n = { ...s }; delete n[d.id]; return n; })}>Abbrechen</button>
                      <span className="text-[11px] text-[var(--text-tertiary)]">Die bearbeitete Vorlage wird erneut regulär durch Grokbot geprüft; Versand erst nach ausdrücklichem Versandauftrag.</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </CardBody>
        </Card>
      ))}

      {/* Mitarbeiteranfragen */}
      {t.staffRequests.length > 0 && (
        <Card>
          <CardHeader title="Mitarbeiteranfragen" meta={`${t.staffRequests.length}`} />
          <CardBody>
            <div className="flex flex-col divide-y divide-[var(--border-color)]">
              {t.staffRequests.map((sr) => (
                <div key={sr.id} className="py-2 text-[13px]">
                  <div className="flex items-center gap-2 flex-wrap"><StatusPill tone={sr.status === 'answered' ? 'ok' : sr.status === 'obsolete' ? 'neutral' : 'warn'}>{sr.status === 'obsolete' ? 'überholt' : sr.status}</StatusPill><span className="text-[var(--text-secondary)]">→ {sr.assignee} · {sr.reason ?? ''} · {dt(sr.createdAt)}</span>{sr.notifyByEmail && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-tertiary)]">E-Mail gesendet</span>}</div>
                  {/* Kurze, verständliche Zusammenfassung (Prio 4) */}
                  {sr.brief && (sr.brief.customerWants || sr.brief.decision || sr.brief.deadline || sr.brief.order || sr.brief.history) && (
                    <div className="mt-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)]/30 p-2 flex flex-col gap-0.5 text-[12px]">
                      {sr.brief.customerWants && <div><span className="text-[var(--text-tertiary)]">Kunde möchte: </span><span className="text-[var(--text-primary)]">{sr.brief.customerWants}</span></div>}
                      {sr.brief.history && <div><span className="text-[var(--text-tertiary)]">Bisher: </span><span className="text-[var(--text-primary)]">{sr.brief.history}</span></div>}
                      {sr.brief.decision && <div><span className="text-[var(--text-tertiary)]">Zu entscheiden/erledigen: </span><span className="text-[var(--text-primary)]">{sr.brief.decision}</span></div>}
                      {sr.brief.deadline && <div><span className="text-[var(--text-tertiary)]">Frist: </span><span className="text-[var(--text-primary)]">{sr.brief.deadline}</span></div>}
                      {sr.brief.order && <div><span className="text-[var(--text-tertiary)]">Bestellung/Produkt: </span><span className="text-[var(--text-primary)]">{sr.brief.order}</span></div>}
                    </div>
                  )}
                  {sr.question && <div className="text-[var(--text-primary)] mt-1">{sr.question}</div>}
                  {sr.answer && <div className="text-[var(--text-secondary)] mt-1">Antwort: {sr.answer} ({sr.answeredBy})</div>}
                  {/* §6/12: daraus entstandene Kundenantwort + Aktionen verknüpfen (zeitlich nach der Mitarbeiterantwort). */}
                  {(() => {
                    const after = sr.answeredAt ? +new Date(sr.answeredAt) : (sr.updatedAt ? +new Date(sr.updatedAt) : +new Date(sr.createdAt));
                    const resultMsg = t.messages.filter((m) => m.direction === 'outbound' && +new Date(m.receivedAt ?? m.createdAt) >= after - 60000).sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))[0];
                    const resultActs = t.executions.filter((e) => e.status === 'succeeded' && +new Date(e.createdAt) >= after - 60000 && e.actionType !== 'send_email');
                    if (!resultMsg && resultActs.length === 0) return null;
                    return (
                      <div className="mt-1.5 rounded-lg p-2 text-[12px]" style={{ background: '#F0FDF4', border: '1px solid #15803D33' }}>
                        <div className="font-medium" style={{ color: '#15803D' }}>Daraus entstanden:</div>
                        {resultMsg && <div className="text-[var(--text-secondary)] mt-0.5">Antwort an Kunde ({dt(resultMsg.receivedAt ?? resultMsg.createdAt)}): {compactUrls(splitEmailBody(resultMsg.body).main).slice(0, 160)}…</div>}
                        {resultActs.map((e) => <div key={e.id} className="text-[var(--text-secondary)]">Aktion: {e.actionType} ✓ {dt(e.createdAt)}</div>)}
                      </div>
                    );
                  })()}
                  {sr.status === 'open' && isAdmin && (
                    <div className="flex flex-col gap-2 mt-2">
                      <div className="flex items-center gap-2 flex-wrap text-[12px]">
                        <span className="text-[var(--text-tertiary)] inline-flex items-center gap-1"><Forward size={12} />Weiterleiten:</span>
                        {ASSIGNEES.filter((as) => as.key !== sr.assignee).map((as) => (
                          <button key={as.key} disabled={busy === sr.id} onClick={() => reassignStaff(sr.id, as.key)} className={buttonClass('ghost', 'sm')}>{as.label}</button>
                        ))}
                      </div>
                      <Textarea rows={2} value={answers[sr.id] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [sr.id]: e.target.value }))} placeholder={`Als Super-Admin beantworten (zugewiesen: ${sr.assignee}) …`} />
                      <Button variant="primary" size="sm" loading={busy === sr.id} onClick={() => answerStaff(sr.id)} className="w-fit">Antwort senden</Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Neue Anweisung an Lea — dauerhaft verfügbar, auch bei abgeschlossenen Tickets (Owner/Admin). */}
      {isAdmin && (
        <Card>
          <CardHeader title="Neue Anweisung an Lea" />
          <CardBody>
            <div className="flex flex-col gap-2">
              <Textarea rows={3} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder='z. B. „Schreibe dem Kunden, dass seine Bestellung zurückerstattet wurde." (regulärer Ablauf: Lea → Grokbot → automatischer Versand) oder „Erstelle mir erstmal eine Vorlage." (nur Vorlage)' />
              <div className="flex items-center gap-2 flex-wrap">
                <Button variant="primary" size="sm" loading={busy === 'instruct'} onClick={() => doInstruct('auto')}>An Lea senden (Versand nach Freigabe)</Button>
                <button disabled={busy === 'instruct' || !instruction.trim()} onClick={() => doInstruct('template')} className={buttonClass('ghost', 'sm')}>Nur Vorlage erstellen</button>
                <span className="text-[11px] text-[var(--text-tertiary)]">Startet die reguläre Bearbeitung. Der automatische Versand nach Grokbot-Freigabe bleibt Standard; „Nur Vorlage" wartet auf einen späteren Versandauftrag.</span>
              </div>
            </div>
          </CardBody>
        </Card>
      )}

      {/* Abschnitt 9: Technische Details & Prüfprotokolle — ganz unten, standardmäßig eingeklappt. */}
      <details className="rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] group">
        <summary className="cursor-pointer select-none px-4 py-3 text-[14px] font-medium text-[var(--text-secondary)] flex items-center gap-2">
          <span className="text-[var(--text-tertiary)] group-open:rotate-90 transition-transform">▸</span>
          Technische Details &amp; Prüfprotokolle
          <span className="text-[12px] text-[var(--text-tertiary)] font-normal">({t.drafts.length} Entwürfe · {t.approvals.length} Prüfungen · {t.executions.length} Aktionen)</span>
        </summary>
        <div className="flex flex-col gap-5 px-1 pb-1 pt-1">

      {/* Entwürfe + Versionen (nur Metadaten/Versionen — Text steht oben, keine Dopplung) */}
      <Card>
        <CardHeader title="Antwortentwürfe & Versionen" meta={`${t.drafts.length} Versionen`} />
        <CardBody>
          {t.drafts.length === 0 ? <p className="text-[13px] text-[var(--text-tertiary)]">Noch keine Entwürfe.</p> : (
            <div className="flex flex-col gap-2">
              {t.drafts.map((d) => (
                <div key={d.id} className="rounded-lg border border-[var(--border-color)] p-3">
                  <div className="flex items-center gap-2 flex-wrap text-[12px] text-[var(--text-secondary)]">
                    <span className="font-mono">v{d.versionNum}</span>
                    <StatusPill tone={d.status === 'approved' ? 'ok' : d.status === 'sent' ? 'ok' : d.status === 'rejected' ? 'crit' : d.status === 'superseded' ? 'neutral' : 'warn'}>{d.status}</StatusPill>
                    <span>· {dt(d.createdAt)}</span>
                    <span className="font-mono text-[11px] text-[var(--text-tertiary)]">SHA256 {d.checksum.slice(0, 12)}…</span>
                  </div>
                  {d.subject && <div className="text-[13px] font-medium text-[var(--text-primary)] mt-1">{d.subject}</div>}
                  {/* Kein erneutes Ausrendern des Entwurfstexts — der lesbare Text steht in „Aktuelle Kundenantwort"/„Vorlage" (keine Dopplung). */}
                  {Array.isArray(d.plannedActions) && d.plannedActions.length > 0 && (
                    <div className="text-[12px] text-[var(--text-secondary)] mt-2">Geplante Aktionen: {d.plannedActions.map((a: any) => a.type).join(', ')}</div>
                  )}
                  {Array.isArray(d.knowledgeRefs) && d.knowledgeRefs.length > 0 && (
                    <div className="text-[12px] text-[var(--text-secondary)] mt-1 inline-flex items-center gap-1"><FileText size={12} />Wissen: {d.knowledgeRefs.map((k: any) => `${k.knowledgeId} v${k.versionNum}`).join(', ')}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Grokbot-Prüfentscheidungen */}
      <Card>
        <CardHeader title="Grokbot-Prüfentscheidungen" meta={`${t.approvals.length}`} />
        <CardBody>
          {t.approvals.length === 0 ? <p className="text-[13px] text-[var(--text-tertiary)]">Noch keine Prüfungen.</p> : (
            <div className="flex flex-col divide-y divide-[var(--border-color)]">
              {t.approvals.map((a) => (
                <div key={a.id} className="py-2 flex flex-col gap-1">
                  <div className="flex items-center gap-2 flex-wrap text-[12px]">
                    <StatusPill tone={DEC_TONE[a.decision] ?? 'neutral'}>{a.decision}</StatusPill>
                    <span className="text-[var(--text-secondary)]">Entwurf v{a.draftVersionNum} · {dt(a.createdAt)}</span>
                    {a.valid ? <StatusPill tone="ok">gültig</StatusPill> : <StatusPill tone="neutral">ungültig{a.invalidatedReason ? ` (${a.invalidatedReason})` : ''}</StatusPill>}
                    {a.usedAt && <span className="text-[var(--text-tertiary)]">verwendet {dt(a.usedAt)}</span>}
                  </div>
                  {/* Vollständige Prüfbegründung von Grokbot: tatsächlich gespeicherter Text; sonst eindeutig kennzeichnen. */}
                  <div className="text-[13px] text-[var(--text-secondary)]"><span className="text-[var(--text-tertiary)]">Begründung: </span>{a.correctionNotes ? a.correctionNotes : <span className="italic text-[var(--text-tertiary)]">keine Begründung hinterlegt</span>}</div>
                  {a.reviewedKnowledge && (Array.isArray(a.reviewedKnowledge) ? a.reviewedKnowledge.length > 0 : Object.keys(a.reviewedKnowledge).length > 0) && (
                    <div className="text-[12px] text-[var(--text-tertiary)]">Geprüftes Wissen: {Array.isArray(a.reviewedKnowledge) ? a.reviewedKnowledge.map((k: any) => k.knowledgeId ?? k.id ?? JSON.stringify(k)).join(', ') : JSON.stringify(a.reviewedKnowledge).slice(0, 200)}</div>
                  )}
                  {Array.isArray(a.approvedActions) && a.approvedActions.length > 0 && <div className="text-[12px] text-[var(--text-tertiary)]">Freigegebene Aktionen: {a.approvedActions.map((x: any) => x.type + (x.params?.to ? ` → ${x.params.to}` : '')).join(', ')}</div>}
                  {Array.isArray(a.requiredConditions) && a.requiredConditions.length > 0 && <div className="text-[12px] text-[var(--text-tertiary)]">Vorbedingungen: {a.requiredConditions.map((c: any) => c.type).join(', ')}</div>}
                  {a.waitExemption && <div className="text-[12px] text-[rgb(var(--color-warning))]">⏱ Wartezeit-Ausnahme: {a.waitExemptionReason ?? 'falsche Lieferadresse'} (60-Min-Sperre entfällt)</div>}
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Aktionen (geplant/ausgeführt/blockiert) */}
      <Card>
        <CardHeader title="Aktionen" meta={`${t.executions.length}`} />
        <CardBody>
          {t.executions.length === 0 ? <p className="text-[13px] text-[var(--text-tertiary)]">Noch keine Aktionsanforderungen.</p> : (
            <div className="flex flex-col divide-y divide-[var(--border-color)]">
              {t.executions.map((x) => (
                <div key={x.id} className="py-2 flex items-start gap-2 text-[13px]">
                  <Zap size={14} className="mt-0.5 text-[var(--text-tertiary)]" />
                  <div className="flex flex-col">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-[var(--text-primary)]">{x.actionType}</span>
                      <StatusPill tone={x.status === 'succeeded' ? 'ok' : x.status === 'blocked' ? 'crit' : x.status === 'failed' ? 'crit' : 'warn'}>{EXEC_STATUS_LABEL[x.status] ?? x.status}</StatusPill>
                      {x.simulated && x.status === 'succeeded' && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-tertiary)]">simuliert</span>}
                      <span className="text-[12px] text-[var(--text-tertiary)]">{dt(x.createdAt)}</span>
                      {x.detail?.delivered === false && <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: '#FEF2F2', color: '#DC2626' }}>nicht zugestellt</span>}
                    </div>
                    {x.status === 'blocked' && x.detail?.reason && <div className="text-[12px] text-[rgb(var(--color-error))]">Grund: {x.detail.reason}</div>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

        </div>
      </details>
    </div>
  );
}
