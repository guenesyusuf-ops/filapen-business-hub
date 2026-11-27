import { ForbiddenException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';

// ---------------------------------------------------------------------------
// Hub-Zugang (Mensch) — JWT, identisch zum kc-/pa-/ds-Muster
// ---------------------------------------------------------------------------
export interface CsAuthContext {
  userId: string;
  orgId: string;
  role: string;
  name: string | null;
  email: string | null;
}

export function extractAuthContext(authHeader: string | undefined, auth: AuthService): CsAuthContext {
  if (!authHeader) throw new HttpException('No token', HttpStatus.UNAUTHORIZED);
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') throw new HttpException('Invalid auth', HttpStatus.UNAUTHORIZED);
  try {
    const payload = auth.validateToken(parts[1]);
    return { userId: payload.sub, orgId: payload.orgId, role: payload.role, name: payload.name ?? null, email: payload.email ?? null };
  } catch {
    throw new HttpException('Invalid token', HttpStatus.UNAUTHORIZED);
  }
}

export function assertCanWrite(role: string) {
  if (role === 'viewer') throw new ForbiddenException('Nur-Lese-Rolle darf keine Änderungen vornehmen');
}
export function assertOwnerOrAdmin(role: string) {
  if (role !== 'owner' && role !== 'admin') throw new ForbiddenException('Nur Owner/Admin erlaubt');
}

// ---------------------------------------------------------------------------
// CS-Bot-Identitäten (csb_-Tokens) — GETRENNT von den KC-Bot-Tokens (kcb_)
// ---------------------------------------------------------------------------

/** Eindeutig getrennte Berechtigungen je Rolle. */
export const LEA_SCOPES = ['ticket:read', 'ticket:write', 'draft:write', 'review:request', 'staff:prepare', 'action:request'];
export const GROKBOT_SCOPES = ['draft:read', 'review:write', 'approve', 'qc:write', 'report:write'];

export function scopesForRole(role: string): string[] {
  if (role === 'lea') return [...LEA_SCOPES];
  if (role === 'grokbot') return [...GROKBOT_SCOPES];
  return [];
}

export interface CsBotContext {
  botId: string;
  orgId: string;
  name: string;
  role: string; // lea | grokbot | other
  scopes: string[];
}

@Injectable()
export class CsBotAuthService {
  constructor(private readonly prisma: PrismaService) {}

  /** Neuen CS-Bot-Token erzeugen (Klartext nur hier verfügbar). */
  generateToken(): { token: string; hash: string; prefix: string } {
    const token = `csb_${randomBytes(24).toString('base64url')}`;
    return { token, hash: this.hash(token), prefix: token.slice(0, 12) };
  }

  hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private recordError(credId: string, message: string) {
    this.prisma.csBotCredential
      .update({ where: { id: credId }, data: { lastError: message.slice(0, 500), lastErrorAt: new Date() } })
      .catch(() => undefined);
  }

  /** Verifiziert den csb_-Token. Identität kommt AUSSCHLIESSLICH aus dem Token (nie aus dem Body). */
  async extractContext(authHeader: string | undefined): Promise<CsBotContext> {
    if (!authHeader) throw new UnauthorizedException('Kein Token (Header: Authorization: Bearer csb_…)');
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') throw new UnauthorizedException('Ungültiger Authorization-Header');
    const token = parts[1];
    if (!token.startsWith('csb_')) throw new UnauthorizedException('Ungültiger CS-Bot-Token');

    const cred = await this.prisma.csBotCredential.findFirst({ where: { tokenHash: this.hash(token) } });
    if (!cred) throw new UnauthorizedException('Token ungültig');
    if (!cred.active || cred.revokedAt) {
      this.recordError(cred.id, 'Zugriff mit widerrufenem Token abgelehnt');
      throw new UnauthorizedException('Token widerrufen');
    }
    if (cred.expiresAt && cred.expiresAt.getTime() < Date.now()) {
      this.recordError(cred.id, 'Zugriff mit abgelaufenem Token abgelehnt');
      throw new UnauthorizedException('Token abgelaufen');
    }
    this.prisma.csBotCredential
      .update({ where: { id: cred.id }, data: { lastUsedAt: new Date(), requestCount: { increment: 1 } } })
      .catch(() => undefined);
    return { botId: cred.id, orgId: cred.orgId, name: cred.name, role: cred.botRole, scopes: cred.scopes };
  }

  assertScope(ctx: CsBotContext, scope: string) {
    if (!ctx.scopes.includes(scope)) {
      this.recordError(ctx.botId, `Fehlendes Recht: ${scope}`);
      throw new ForbiddenException(`Bot-Zugang hat nicht das Recht: ${scope}`);
    }
  }

  assertRole(ctx: CsBotContext, role: string) {
    if (ctx.role !== role) {
      this.recordError(ctx.botId, `Falsche Rolle: erwartet ${role}`);
      throw new ForbiddenException(`Diese Aktion ist nur der Rolle "${role}" erlaubt`);
    }
  }
}
