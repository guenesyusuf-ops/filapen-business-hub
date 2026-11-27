import { describe, it, expect } from 'vitest';
import { CsDraftService } from '../cs-draft.service';

// computeChecksum nutzt kein prisma/audit -> ohne DI testbar.
const svc = new CsDraftService(null as any, null as any);
const cs = (d: any) => svc.computeChecksum(d);

const base = {
  subject: 'Antwort',
  body: 'Hallo Max,\nerledigt.',
  recipients: ['max@example.com', 'cc@example.com'],
  attachments: [{ name: 'a.pdf', sha256: 'aa' }, { name: 'b.pdf', sha256: 'bb' }],
  plannedActions: [{ type: 'send_email' }, { type: 'shopify_update', params: { x: 1 } }],
  customerMessageId: 'MSG-1',
};

describe('CsDraftService.computeChecksum (kanonisch, deterministisch)', () => {
  it('ist deterministisch bei identischem Inhalt', () => {
    expect(cs(base)).toBe(cs({ ...base }));
    expect(cs(base)).toHaveLength(64);
  });

  it('ist unabhängig von der Empfänger-Reihenfolge', () => {
    expect(cs(base)).toBe(cs({ ...base, recipients: ['cc@example.com', 'max@example.com'] }));
  });

  it('ist unabhängig von der Reihenfolge der Anhänge und Aktionen', () => {
    expect(cs(base)).toBe(cs({ ...base, attachments: [{ sha256: 'bb', name: 'b.pdf' }, { name: 'a.pdf', sha256: 'aa' }] }));
    expect(cs(base)).toBe(cs({ ...base, plannedActions: [{ params: { x: 1 }, type: 'shopify_update' }, { type: 'send_email' }] }));
  });

  it('normalisiert Zeilenenden und Rand-Whitespace im Body/Subject', () => {
    expect(cs(base)).toBe(cs({ ...base, body: 'Hallo Max,\r\nerledigt.', subject: '  Antwort  ' }));
  });

  it('ändert sich bei geändertem Inhalt (Body)', () => {
    expect(cs(base)).not.toBe(cs({ ...base, body: 'Hallo Max, NICHT erledigt.' }));
  });

  it('ändert sich bei zusätzlicher geplanter Aktion', () => {
    expect(cs(base)).not.toBe(cs({ ...base, plannedActions: [...base.plannedActions, { type: 'dhl_label' }] }));
  });

  it('ändert sich bei anderem Empfänger', () => {
    expect(cs(base)).not.toBe(cs({ ...base, recipients: ['fremd@example.com'] }));
  });

  it('ändert sich bei anderer Kunden-Nachrichten-ID', () => {
    expect(cs(base)).not.toBe(cs({ ...base, customerMessageId: 'MSG-2' }));
  });
});
