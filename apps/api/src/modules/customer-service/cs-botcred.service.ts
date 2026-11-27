import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsAuthContext, CsBotAuthService, scopesForRole } from './cs-auth';

@Injectable()
export class CsBotCredService {
  constructor(private readonly prisma: PrismaService, private readonly botAuth: CsBotAuthService, private readonly audit: CsAuditService) {}

  async list(orgId: string) {
    const rows = await this.prisma.csBotCredential.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' } });
    const now = Date.now();
    return rows.map((r) => {
      const expired = !!r.expiresAt && r.expiresAt.getTime() < now;
      const status: 'active' | 'revoked' | 'expired' = r.revokedAt || !r.active ? 'revoked' : expired ? 'expired' : 'active';
      return {
        id: r.id, name: r.name, botRole: r.botRole, tokenPrefix: r.tokenPrefix, scopes: r.scopes,
        active: r.active && !r.revokedAt && !expired, status, expiresAt: r.expiresAt,
        lastUsedAt: r.lastUsedAt, requestCount: r.requestCount, lastError: r.lastError, lastErrorAt: r.lastErrorAt,
        revokedAt: r.revokedAt, createdByName: r.createdByName, createdAt: r.createdAt,
      };
    });
  }

  /** Legt einen CS-Bot-Zugang an. Scopes werden strikt aus der Rolle abgeleitet (keine freie Scope-Wahl). */
  async create(ctx: CsAuthContext, input: { name: string; role: string; expiresInDays?: number | null }) {
    if (!input.name?.trim()) throw new BadRequestException('Name erforderlich');
    if (!['lea', 'grokbot'].includes(input.role)) throw new BadRequestException('Rolle muss lea oder grokbot sein');
    const scopes = scopesForRole(input.role);
    const { token, hash, prefix } = this.botAuth.generateToken();
    const expiresAt = input.expiresInDays && input.expiresInDays > 0 ? new Date(Date.now() + input.expiresInDays * 86400000) : null;
    const cred = await this.prisma.csBotCredential.create({
      data: { orgId: ctx.orgId, name: input.name.trim(), botRole: input.role, tokenHash: hash, tokenPrefix: prefix, scopes, expiresAt, createdById: ctx.userId, createdByName: ctx.name },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'bot.credential_created', entityType: 'bot_credential', entityId: cred.id, summary: `${cred.name} (${input.role})` });
    return { token, credential: { id: cred.id, name: cred.name, botRole: cred.botRole, tokenPrefix: cred.tokenPrefix, scopes: cred.scopes, expiresAt: cred.expiresAt } };
  }

  async revoke(ctx: CsAuthContext, id: string) {
    const cred = await this.prisma.csBotCredential.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!cred) throw new NotFoundException('Bot-Zugang nicht gefunden');
    await this.prisma.csBotCredential.update({ where: { id }, data: { active: false, revokedAt: new Date() } });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'bot.credential_revoked', entityType: 'bot_credential', entityId: id, summary: cred.name });
    return { ok: true };
  }
}
