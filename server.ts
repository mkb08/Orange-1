import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket as WsClient } from 'ws';
import { Type } from '@google/genai';
import { appConfig, MAX_FIXED_STAKE_USD, MIN_FIXED_STAKE_USD } from './server/config.ts';
import { brainRouter } from './server/brainRouter.ts';
import {
  buildDerivOAuthUrl,
  buildDerivPkceOAuthUrl,
  computeFptSurvivalProbability,
  computeNotouchExpectedValue,
  type DerivAuthMode,
  type DerivLinkedAccount,
  DerivOAuthAndWsClient,
  exchangeDerivPkceToken,
  generatePkcePair,
  parseDerivOAuthFallbackInput,
  parseDerivOAuthParams,
} from './server/derivOauthAndWs.ts';
import { SyndicateDataCollector } from './server/dataCollector.ts';
import { ChimeraSelfLearningEngine } from './server/selfLearningEngine.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  getWindowClockState,
  type TickPoint,
} from './server/windowClockAndMatrix.ts';
import {
  conveneSyndicateDebate,
  evaluateAgent16Guardian,
  TWENTY_AGENT_PROFILES,
} from './server/agentsNotouch.ts';
import {
  WarRoomCouncilOrchestrator,
  type WarRoomExecutionMode,
  type WarRoomScenario,
} from './server/warRoomCouncil.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Public WebSocket base of this server (`wss://<public host>`), for browsers that load the UI from a
 * different origin (Vercel proxies /api/* here but cannot proxy WebSocket upgrades). Render injects
 * RENDER_EXTERNAL_URL; any other host can set PUBLIC_SERVER_URL. When neither is set (local dev, or the
 * server also serves the UI) the browser uses its own origin.
 */
function getRealtimeWsBaseUrl(): string | null {
  const base = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_SERVER_URL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return null;
  return base.replace(/^http/i, 'ws');
}

const dataCollector = new SyndicateDataCollector();
const learningEngine = new ChimeraSelfLearningEngine(dataCollector);
const warRoomCouncil = new WarRoomCouncilOrchestrator(dataCollector, learningEngine);
const liveTickBuffers = new Map<string, TickPoint[]>();

interface SessionContext {
  sessionId: string;
  derivClient: DerivOAuthAndWsClient;
  createdAt: number;
  lastActiveAt: number;
}

const sessions = new Map<string, SessionContext>();
const sessionWsSubscribers = new Map<string, Set<WsClient>>();
const warRoomWsSubscribers = new Set<WsClient>();

const broadcastWarRoomEvent = (event: string, data: unknown) => {
  if (warRoomWsSubscribers.size === 0) return;
  const msg = JSON.stringify({ event, data, timestamp: Date.now() });
  for (const client of warRoomWsSubscribers) {
    if (client.readyState === client.OPEN) {
      client.send(msg);
    }
  }
};

warRoomCouncil.on('warroom:state', (snap) => broadcastWarRoomEvent('warroom:state', snap));
warRoomCouncil.on('warroom:message', (msg) => broadcastWarRoomEvent('warroom:message', msg));

// Shared unauthenticated public market client for active_symbols / contracts_for / public proposals
const publicDerivClient = new DerivOAuthAndWsClient();

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

const SESSION_SEAL_KEY = crypto
  .createHash('sha256')
  .update(
    process.env.SESSION_SECRET ||
      process.env.DERIV_SESSION_SECRET ||
      appConfig.deriv.oauthClientSecret ||
      appConfig.deriv.oauthClientId ||
      'orange-1-deriv-session-key',
  )
  .digest();

function sealJsonToken(prefix: string, payload: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SESSION_SEAL_KEY, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealJsonToken<T>(prefix: string, token: string): T | null {
  if (!token.startsWith(`${prefix}.`)) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const encrypted = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', SESSION_SEAL_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

interface SealedSessionPayload {
  sid: string;
  am: DerivAuthMode;
  bt: string | null;
  pa?: string | null;
  al: string | null;
  ac: string | null;
  ab: number | null;
  fb: boolean;
  accs: DerivLinkedAccount[];
}

function exportSessionToken(ctx: SessionContext): string {
  if (!process.env.VERCEL) {
    return ctx.sessionId;
  }
  const creds = ctx.derivClient.getBridgeCredentials();
  const status = ctx.derivClient.getStatus();
  const sharedBearer = creds.bearerToken;
  // Avoid duplicating the ~1KB JWT inside every linked account entry so the token stays compact (<2KB)
  const compactAccounts = creds.accounts.slice(0, 10).map((acc) => ({
    ...acc,
    token: sharedBearer && acc.token === sharedBearer ? '' : acc.token,
  }));
  const sealed = sealJsonToken('sess1', {
    sid: ctx.sessionId,
    am: creds.authMode,
    bt: sharedBearer,
    pa: creds.patAppId,
    al: status.activeLoginId,
    ac: status.activeCurrency,
    ab: status.activeBalance,
    fb: status.wsFallbackRequired,
    accs: compactAccounts,
  } satisfies SealedSessionPayload);
  sessions.set(sealed, ctx);
  return sealed;
}

function resolveSession(token?: string | null): SessionContext | null {
  if (!token) return null;
  if (sessions.has(token)) {
    const existing = sessions.get(token)!;
    existing.lastActiveAt = Date.now();
    return existing;
  }
  const unpacked = unsealJsonToken<SealedSessionPayload>('sess1', token);
  if (!unpacked || !unpacked.sid) return null;
  if (sessions.has(unpacked.sid)) {
    const existing = sessions.get(unpacked.sid)!;
    existing.lastActiveAt = Date.now();
    sessions.set(token, existing);
    return existing;
  }
  const hydratedAccounts = (Array.isArray(unpacked.accs) ? unpacked.accs : []).map((acc) => ({
    ...acc,
    token: acc.token || unpacked.bt || '',
  }));
  const derivClient = new DerivOAuthAndWsClient();
  derivClient.restoreStatelessSession({
    authMode: unpacked.am,
    bearerToken: unpacked.bt,
    patAppId: unpacked.pa ?? null,
    activeLoginId: unpacked.al,
    activeCurrency: unpacked.ac,
    activeBalance: unpacked.ab,
    accounts: hydratedAccounts,
    wsFallbackRequired: unpacked.fb,
  });
  const ctx: SessionContext = {
    sessionId: unpacked.sid,
    derivClient,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  sessions.set(unpacked.sid, ctx);
  sessions.set(token, ctx);
  attachSessionBroadcasts(ctx);
  return ctx;
}

function getOrCreateSession(requestedSessionId?: string | null): SessionContext {
  const existing = resolveSession(requestedSessionId);
  if (existing) {
    return existing;
  }
  const sessionId = crypto.randomBytes(24).toString('hex');
  const derivClient = new DerivOAuthAndWsClient();
  const ctx: SessionContext = {
    sessionId,
    derivClient,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  sessions.set(sessionId, ctx);
  attachSessionBroadcasts(ctx);
  return ctx;
}

function attachSessionBroadcasts(ctx: SessionContext): void {
  const forward = (event: string, data: unknown) => {
    const subscribers = sessionWsSubscribers.get(ctx.sessionId);
    if (!subscribers || subscribers.size === 0) return;
    const msg = JSON.stringify({ event, data, timestamp: Date.now() });
    for (const ws of subscribers) {
      if (ws.readyState === ws.OPEN) {
        ws.send(msg);
      }
    }
  };

  ctx.derivClient.on('connected', (d) => forward('deriv:connected', d));
  ctx.derivClient.on('disconnected', (d) => forward('deriv:disconnected', d));
  ctx.derivClient.on('latency', (d) => forward('deriv:latency', d));
  ctx.derivClient.on('balance', (d) => forward('deriv:balance', d));
  ctx.derivClient.on('transaction', (d) => forward('deriv:transaction', d));
  ctx.derivClient.on('proposal_open_contract', (d) => forward('deriv:open_contract', d));
  ctx.derivClient.on('account_switched', (d) => forward('deriv:account_switched', d));
}

function requireSession(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const ctx = resolveSession(token);
  if (!ctx) {
    res.status(401).json({ error: 'Deriv session not connected. Sign in with Deriv or submit an OAuth fallback first.' });
    return;
  }
  (req as Request & { sessionCtx: SessionContext }).sessionCtx = ctx;
  next();
}

function safeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

export function createExpressApp(): express.Express {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      phase: 4,
      appId: appConfig.deriv.oauthClientId || appConfig.deriv.appId,
      patAppId: appConfig.deriv.patAppId || null,
      redirectUri: appConfig.deriv.redirectUri,
      windowSeconds: appConfig.windowDoctrine.windowSeconds,
      fixedStakeUsd: warRoomCouncil.getOperatorFixedStakeUsd(),
      stakeLockedByOperator: true,
      vercel: Boolean(process.env.VERCEL),
      // Where the durable ledger lives (credential-free) and where browsers must open the real-time
      // WebSocket feeds. Behind the Vercel -> Render proxy the page origin cannot serve WebSockets, so
      // the UI connects to this host directly; null means "same origin as the page".
      ledger: { storage: dataCollector.storageLabel, pendingWrites: dataCollector.pendingWrites },
      realtimeBaseUrl: getRealtimeWsBaseUrl(),
    });
  });

  // Operator-Only Fixed Stake Configuration (AI agents, Kelly sizing & CHIMERA cannot alter or bypass)
  app.get('/api/config/stake', (_req, res) => {
    res.json({
      fixedStakeUsd: warRoomCouncil.getOperatorFixedStakeUsd(),
      stakeLockedByOperator: true,
      minStakeUsd: MIN_FIXED_STAKE_USD,
      maxStakeUsd: MAX_FIXED_STAKE_USD,
    });
  });

  app.post('/api/config/stake', (req, res) => {
    const raw = req.body?.fixedStakeUsd ?? req.body?.stakeUsd ?? req.body?.stake;
    const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isFinite(parsed) || parsed < MIN_FIXED_STAKE_USD || parsed > MAX_FIXED_STAKE_USD) {
      res.status(400).json({
        error: `fixedStakeUsd must be a valid number between $${MIN_FIXED_STAKE_USD.toFixed(2)} and $${MAX_FIXED_STAKE_USD.toLocaleString()}.`,
      });
      return;
    }
    try {
      const warRoomState = warRoomCouncil.setOperatorFixedStakeUsd(parsed);
      res.json({
        ok: true,
        fixedStakeUsd: warRoomState.fixedStakeUsd,
        stakeLockedByOperator: true,
        minStakeUsd: MIN_FIXED_STAKE_USD,
        maxStakeUsd: MAX_FIXED_STAKE_USD,
        warRoomState,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update fixed stake.',
      });
    }
  });

  interface PkceBrowserFallbackPayload {
    code: string;
    codeVerifier: string;
    clientId: string;
    redirectUri: string;
    state: string | null;
  }

  interface PendingOAuthHandshake {
    nonce: string;
    createdAt: number;
    codeVerifier?: string;
    redirectUri?: string;
    completed: boolean;
    sessionId?: string;
    status?: ReturnType<DerivOAuthAndWsClient['getStatus']>;
    error?: string;
    pkceFallback?: PkceBrowserFallbackPayload;
  }

  interface SealedPkceState {
    s?: string;
    n: string;
    v: string;
    r: string;
    t: number;
  }

  const PKCE_COOKIE_NAME = 'deriv_pkce_ctx';

  const parseCookieValue = (req: Request | undefined, name: string): string | null => {
    const raw = req?.headers?.cookie;
    if (!raw) return null;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (key === name) {
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          return part.slice(idx + 1).trim();
        }
      }
    }
    return null;
  };

  const pendingOAuthHandshakes = new Map<string, PendingOAuthHandshake>();

  const pruneHandshakes = () => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of pendingOAuthHandshakes.entries()) {
      if (v.createdAt < cutoff) pendingOAuthHandshakes.delete(k);
    }
  };

  const resolveHandshakeTarget = (
    stateNonce?: string | null,
    options?: { strictState?: boolean; req?: Request },
  ): PendingOAuthHandshake | null => {
    pruneHandshakes();
    if (stateNonce) {
      if (pendingOAuthHandshakes.has(stateNonce)) {
        return pendingOAuthHandshakes.get(stateNonce)!;
      }
      // 1) Primary serverless stateless path: short 32-hex state matched against HttpOnly SameSite=Lax PKCE cookie
      const cookieToken = parseCookieValue(options?.req, PKCE_COOKIE_NAME);
      if (cookieToken) {
        const fromCookie = unsealJsonToken<SealedPkceState>('pkce1', cookieToken);
        if (
          fromCookie &&
          fromCookie.s &&
          fromCookie.n &&
          fromCookie.v &&
          fromCookie.r &&
          Date.now() - fromCookie.t <= 15 * 60_000
        ) {
          const expectedBuf = Buffer.from(fromCookie.s, 'utf8');
          const actualBuf = Buffer.from(stateNonce, 'utf8');
          if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) {
            const restored: PendingOAuthHandshake = {
              nonce: fromCookie.n,
              createdAt: fromCookie.t,
              codeVerifier: fromCookie.v,
              redirectUri: fromCookie.r,
              completed: false,
            };
            pendingOAuthHandshakes.set(fromCookie.n, restored);
            pendingOAuthHandshakes.set(stateNonce, restored);
            return restored;
          }
        }
      }
      // 2) Backward-compatible stateless fallback if caller pasted a legacy pkce1.* state URL
      const unpacked = unsealJsonToken<SealedPkceState>('pkce1', stateNonce);
      if (unpacked && unpacked.n && unpacked.v && unpacked.r && Date.now() - unpacked.t <= 15 * 60_000) {
        if (pendingOAuthHandshakes.has(unpacked.n)) {
          return pendingOAuthHandshakes.get(unpacked.n)!;
        }
        const restored: PendingOAuthHandshake = {
          nonce: unpacked.n,
          createdAt: unpacked.t,
          codeVerifier: unpacked.v,
          redirectUri: unpacked.r,
          completed: false,
        };
        pendingOAuthHandshakes.set(unpacked.n, restored);
        pendingOAuthHandshakes.set(stateNonce, restored);
        return restored;
      }
      return null;
    }
    if (options?.strictState) {
      return null;
    }
    const recentCutoff = Date.now() - 180_000;
    const active = Array.from(pendingOAuthHandshakes.values()).filter(
      (h) => !h.completed && h.createdAt >= recentCutoff,
    );
    return active.length === 1 ? active[0] : null;
  };

  const resolveRequestOrigin = (req: Request): string | null => {
    const rawHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (!rawHost) return null;
    const rawProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'https';
    try {
      const parsed = new URL(`${proto}://${rawHost}`);
      return parsed.origin;
    } catch {
      return null;
    }
  };

  const isRestEdgeBlocked = (errMsg: string): boolean => {
    const lower = errMsg.toLowerCase();
    return (
      lower.includes('520') ||
      lower.includes('403') ||
      lower.includes('cloudflare') ||
      lower.includes('fetch failed') ||
      lower.includes('econn') ||
      lower.includes('timed out')
    );
  };

  // 1. Official Deriv OAuth 2.0 Authorization Code + PKCE URL builder
  app.get('/api/deriv/auth/url', (req, res) => {
    pruneHandshakes();
    const requestedOrigin = typeof req.query.origin === 'string' ? req.query.origin.trim() : '';
    const requestedNonce =
      typeof req.query.nonce === 'string' && req.query.nonce.trim()
        ? req.query.nonce.trim()
        : crypto.randomBytes(16).toString('hex');

    let redirectUri = appConfig.deriv.redirectUri;
    if (!appConfig.deriv.hasExplicitRedirectUri) {
      const reqOrigin = resolveRequestOrigin(req);
      const reqHost = reqOrigin ? new URL(reqOrigin).host : null;
      let derivedOrigin: string | null = null;

      if (
        requestedOrigin &&
        (requestedOrigin.startsWith('https://') ||
          requestedOrigin.startsWith('http://localhost') ||
          requestedOrigin.startsWith('http://127.0.0.1'))
      ) {
        try {
          const parsed = new URL(requestedOrigin);
          if (
            (reqHost && parsed.host === reqHost) ||
            parsed.hostname.endsWith('.run.app') ||
            parsed.hostname.endsWith('.vercel.app') ||
            parsed.hostname.endsWith('.e2b.app') ||
            parsed.hostname === 'localhost' ||
            parsed.hostname === '127.0.0.1'
          ) {
            derivedOrigin = parsed.origin;
          }
        } catch {
          derivedOrigin = null;
        }
      }

      if (!derivedOrigin && reqOrigin) {
        derivedOrigin = reqOrigin;
      }

      if (derivedOrigin) {
        redirectUri = `${derivedOrigin}/auth/callback`;
      }
    }

    const oauthClientId = appConfig.deriv.oauthClientId || appConfig.deriv.appId;
    // Deriv deprecated legacy oauth.deriv.com/oauth2/authorize (301s to home.deriv.com 404).
    // Always use official OAuth 2.0 + PKCE (auth.deriv.com/oauth2/auth) unless flow=legacy is explicitly requested.
    const useLegacy = req.query.flow === 'legacy';
    const pkce = generatePkcePair();
    const createdAt = Date.now();
    // Standard 32-char lowercase hex CSRF state (matches Deriv's official OAuth 2.0 spec; avoids long/punctuated state rejections)
    const oauthState = crypto.randomBytes(16).toString('hex');
    const sealedCookie = sealJsonToken('pkce1', {
      s: oauthState,
      n: requestedNonce,
      v: pkce.codeVerifier,
      r: redirectUri,
      t: createdAt,
    } satisfies SealedPkceState);

    const isHttps =
      Boolean(process.env.VERCEL) ||
      req.secure ||
      (req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https';
    const cookieParts = [
      `${PKCE_COOKIE_NAME}=${encodeURIComponent(sealedCookie)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=900',
    ];
    if (isHttps) cookieParts.push('Secure');
    res.setHeader('Set-Cookie', cookieParts.join('; '));

    const handshake: PendingOAuthHandshake = {
      nonce: requestedNonce,
      createdAt,
      codeVerifier: pkce.codeVerifier,
      redirectUri,
      completed: false,
    };
    pendingOAuthHandshakes.set(requestedNonce, handshake);
    pendingOAuthHandshakes.set(oauthState, handshake);

    const url = useLegacy
      ? buildDerivOAuthUrl({
          appId: appConfig.deriv.appId,
          redirectUri,
          legacy: true,
        })
      : buildDerivPkceOAuthUrl({
          clientId: oauthClientId,
          redirectUri,
          scope: appConfig.deriv.oauthScopes,
          state: oauthState,
          codeChallenge: pkce.codeChallenge,
        });

    res.json({
      url,
      appId: oauthClientId,
      redirectUri,
      nonce: requestedNonce,
      flow: useLegacy ? 'legacy_oauth' : 'oauth2_pkce',
      scopes: appConfig.deriv.oauthScopes,
    });
  });

  app.get('/api/deriv/auth/poll', (req, res) => {
    pruneHandshakes();
    const nonce = typeof req.query.nonce === 'string' ? req.query.nonce.trim() : '';
    if (!nonce || !pendingOAuthHandshakes.has(nonce)) {
      res.json({ completed: false });
      return;
    }
    const entry = pendingOAuthHandshakes.get(nonce)!;
    if (!entry.completed) {
      res.json({ completed: false });
      return;
    }
    res.json({
      completed: true,
      sessionId: entry.sessionId ?? null,
      status: entry.status ?? null,
      error: entry.error ?? null,
      pkceFallback: entry.pkceFallback ?? null,
    });
  });

  // 2. Official Deriv OAuth 2.0 Callback Handler (PKCE Authorization Code + Legacy Multi-Account)
  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const stateNonce = typeof req.query.state === 'string' ? req.query.state.trim() : null;
    const oauthErrorCode = typeof req.query.error === 'string' ? req.query.error.trim() : null;
    const oauthErrorDesc =
      typeof req.query.error_description === 'string' ? req.query.error_description.trim() : null;
    const pkceCode = typeof req.query.code === 'string' ? req.query.code.trim() : null;

    if (oauthErrorCode) {
      const errText = oauthErrorDesc ? `${oauthErrorCode}: ${oauthErrorDesc}` : oauthErrorCode;
      const targetHandshake = resolveHandshakeTarget(stateNonce, { req });
      if (targetHandshake) {
        targetHandshake.completed = true;
        targetHandshake.error = errText;
      }
      const errPayload = safeJsonForHtml({ type: 'DERIV_OAUTH_ERROR', error: errText });
      res.status(400).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv OAuth Error</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#fca5a5;">
    <h2 style="margin:0 0 8px 0;font-size:18px;">Deriv Authorization Declined</h2>
    <p style="margin:0 0 12px 0;font-size:14px;">${safeJsonForHtml(errText)}</p>
    <p style="margin:0;font-size:14px;"><a href="/" style="color:#93c5fd;">Return to NOTOUCH Syndicate</a></p>
    <script>
      try {
        var bc = new BroadcastChannel('deriv_oauth_sync');
        bc.postMessage(${errPayload});
        bc.close();
      } catch (e) {}
      if (window.opener) {
        window.opener.postMessage(${errPayload}, '*');
      }
    </script>
  </body>
</html>`);
      return;
    }

    // Modern OAuth 2.0 PKCE Code Exchange
    if (pkceCode) {
      const targetHandshake = resolveHandshakeTarget(stateNonce, { strictState: Boolean(stateNonce), req });
      if (!targetHandshake || !targetHandshake.codeVerifier) {
        const msg = stateNonce
          ? 'PKCE OAuth state mismatch or expired session. Click Sign in with Deriv again.'
          : 'PKCE session state expired or missing. Click Sign in with Deriv again.';
        const errPayload = safeJsonForHtml({ type: 'DERIV_OAUTH_ERROR', error: msg });
        res.status(400).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv PKCE State Missing</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#fca5a5;">
    <p>${msg}</p>
    <p><a href="/" style="color:#93c5fd;">Return to NOTOUCH Syndicate</a></p>
    <script>
      try {
        var bc = new BroadcastChannel('deriv_oauth_sync');
        bc.postMessage(${errPayload});
        bc.close();
      } catch (e) {}
      if (window.opener) { window.opener.postMessage(${errPayload}, '*'); }
    </script>
  </body>
</html>`);
        return;
      }

      const redirectUriUsed = targetHandshake.redirectUri || appConfig.deriv.redirectUri;
      const oauthClientId = appConfig.deriv.oauthClientId || appConfig.deriv.appId;
      const ctx = getOrCreateSession(null);

      // Clear single-use PKCE cookie now that the callback has been consumed
      const isHttpsCb =
        Boolean(process.env.VERCEL) ||
        req.secure ||
        (req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https';
      res.setHeader(
        'Set-Cookie',
        `${PKCE_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttpsCb ? '; Secure' : ''}`,
      );

      try {
        const tokenRes = await exchangeDerivPkceToken({
          code: pkceCode,
          codeVerifier: targetHandshake.codeVerifier,
          clientId: oauthClientId,
          clientSecret: appConfig.deriv.oauthClientSecret || undefined,
          redirectUri: redirectUriUsed,
        });
        const status = await ctx.derivClient.ingestOAuthBearerToken(tokenRes.accessToken, undefined, 'oauth_bearer');
        const clientSessionId = exportSessionToken(ctx);
        targetHandshake.completed = true;
        targetHandshake.sessionId = clientSessionId;
        targetHandshake.status = status;

        // Pass session via hash fragment so token never appears in GET query logs or triggers 414 URI limits
        const returnHref = `/#deriv_session=${encodeURIComponent(clientSessionId)}`;
        const payload = safeJsonForHtml({
          type: 'DERIV_OAUTH_SUCCESS',
          sessionId: clientSessionId,
          status,
        });
        res.status(200).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv Connected</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#f8fafc;">
    <h2 style="margin:0 0 8px 0;font-size:18px;">Deriv Authorization Succeeded</h2>
    <p style="margin:0 0 12px 0;color:#cbd5e1;font-size:14px;">Connected ${status.accounts.length} account(s) (${status.activeLoginId || ''}). Returning to NOTOUCH Syndicate...</p>
    <p style="margin:0;font-size:14px;"><a href="${returnHref}" style="color:#6ee7b7;font-weight:600;">Continue to NOTOUCH Syndicate</a></p>
    <script>
      (function () {
        var payload = ${payload};
        var returnHref = ${safeJsonForHtml(returnHref)};
        try {
          var bc = new BroadcastChannel('deriv_oauth_sync');
          bc.postMessage(payload);
          bc.close();
        } catch (e) {}
        if (window.opener) {
          try { window.opener.postMessage(payload, '*'); } catch (e) {}
          try { window.close(); } catch (e) {}
        } else {
          window.location.replace(returnHref);
        }
      })();
    </script>
  </body>
</html>`);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Deriv PKCE token exchange failed.';
        if (isRestEdgeBlocked(msg)) {
          const pkceFallback: PkceBrowserFallbackPayload = {
            code: pkceCode,
            codeVerifier: targetHandshake.codeVerifier,
            clientId: oauthClientId,
            redirectUri: redirectUriUsed,
            state: stateNonce,
          };
          targetHandshake.completed = true;
          targetHandshake.pkceFallback = pkceFallback;
          const fallbackHref = `/#deriv_pkce_fallback=${encodeURIComponent(
            Buffer.from(JSON.stringify(pkceFallback), 'utf8').toString('base64url'),
          )}`;
          const payload = safeJsonForHtml({
            type: 'DERIV_OAUTH_PKCE_BROWSER_EXCHANGE',
            pkceFallback,
          });
          res.status(200).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Completing Deriv PKCE Handshake</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#f8fafc;">
    <h2 style="margin:0 0 8px 0;font-size:18px;">Handing Off PKCE Token Exchange to Browser...</h2>
    <p style="margin:0 0 12px 0;color:#cbd5e1;font-size:14px;">Authorization code captured. Returning to NOTOUCH Syndicate to finish sign-in...</p>
    <p style="margin:0;font-size:14px;"><a href="${fallbackHref}" style="color:#6ee7b7;font-weight:600;">Continue to NOTOUCH Syndicate</a></p>
    <script>
      (function () {
        var payload = ${payload};
        var fallbackHref = ${safeJsonForHtml(fallbackHref)};
        try {
          var bc = new BroadcastChannel('deriv_oauth_sync');
          bc.postMessage(payload);
          bc.close();
        } catch (e) {}
        if (window.opener) {
          try { window.opener.postMessage(payload, '*'); } catch (e) {}
          try { window.close(); } catch (e) {}
        } else {
          window.location.replace(fallbackHref);
        }
      })();
    </script>
  </body>
</html>`);
          return;
        }

        targetHandshake.completed = true;
        targetHandshake.error = msg;
        const payload = safeJsonForHtml({ type: 'DERIV_OAUTH_ERROR', error: msg });
        res.status(400).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv OAuth Error</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#fca5a5;">
    <p>Deriv PKCE authorization error: ${safeJsonForHtml(msg)}</p>
    <script>
      try {
        var bc = new BroadcastChannel('deriv_oauth_sync');
        bc.postMessage(${payload});
        bc.close();
      } catch (e) {}
      if (window.opener) { window.opener.postMessage(${payload}, '*'); }
    </script>
  </body>
</html>`);
        return;
      }
    }

    // Legacy ?acct1=...&token1=... callback handler
    const accounts = parseDerivOAuthParams(req.query as Record<string, unknown>);
    if (accounts.length === 0) {
      res.status(200).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv OAuth Callback</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#f8fafc;">
    <p id="msg">Completing Deriv authentication...</p>
    <script>
      (function () {
        var hash = window.location.hash ? window.location.hash.slice(1) : '';
        if (hash && (hash.indexOf('acct1=') !== -1 || hash.indexOf('code=') !== -1)) {
          fetch('/api/deriv/auth/fallback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ input: window.location.href })
          })
          .then(function (r) { return r.json(); })
          .then(function (data) {
            if (data.sessionId) {
              var msg = { type: 'DERIV_OAUTH_SUCCESS', sessionId: data.sessionId, status: data.status };
              try {
                var bc = new BroadcastChannel('deriv_oauth_sync');
                bc.postMessage(msg);
                bc.close();
              } catch (e) {}
              if (window.opener) {
                window.opener.postMessage(msg, '*');
                window.close();
              } else {
                document.getElementById('msg').textContent = 'Deriv authorization captured! You can close this window and return to NOTOUCH Syndicate.';
              }
            } else {
              document.getElementById('msg').textContent = data.error || 'Authentication failed. Copy this URL and paste it in the OAuth Fallback box.';
            }
          })
          .catch(function () {
            document.getElementById('msg').textContent = 'Failed to complete Deriv token handshake.';
          });
          return;
        }
        var errMsg = { type: 'DERIV_OAUTH_ERROR', error: 'No authorization code or account tokens returned in callback URL.' };
        try {
          var bcErr = new BroadcastChannel('deriv_oauth_sync');
          bcErr.postMessage(errMsg);
          bcErr.close();
        } catch (e) {}
        if (window.opener) {
          window.opener.postMessage(errMsg, '*');
        }
        document.getElementById('msg').textContent = 'No authorization code or account tokens found in callback parameters.';
      })();
    </script>
  </body>
</html>`);
      return;
    }

    const ctx = getOrCreateSession(null);
    try {
      const status = await ctx.derivClient.ingestOAuthAccounts(accounts);
      const clientSessionId = exportSessionToken(ctx);
      const targetHandshake = resolveHandshakeTarget(stateNonce);
      if (targetHandshake) {
        targetHandshake.completed = true;
        targetHandshake.sessionId = clientSessionId;
        targetHandshake.status = status;
      }

      const returnHref = `/?deriv_session=${encodeURIComponent(clientSessionId)}`;
      const payload = safeJsonForHtml({
        type: 'DERIV_OAUTH_SUCCESS',
        sessionId: clientSessionId,
        status,
      });
      res.status(200).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv Connected</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#f8fafc;">
    <h2 style="margin:0 0 8px 0;font-size:18px;">Deriv Authorization Succeeded</h2>
    <p style="margin:0 0 12px 0;color:#cbd5e1;font-size:14px;">Connected ${status.accounts.length} account(s) (${status.activeLoginId || ''}). Returning to NOTOUCH Syndicate...</p>
    <p style="margin:0;font-size:14px;"><a href="${returnHref}" style="color:#6ee7b7;font-weight:600;">Continue to NOTOUCH Syndicate</a></p>
    <script>
      (function () {
        var payload = ${payload};
        var returnHref = ${safeJsonForHtml(returnHref)};
        try {
          var bc = new BroadcastChannel('deriv_oauth_sync');
          bc.postMessage(payload);
          bc.close();
        } catch (e) {}
        if (window.opener) {
          try { window.opener.postMessage(payload, '*'); } catch (e) {}
          try { window.close(); } catch (e) {}
        } else {
          try { window.close(); } catch (e) {}
          window.setTimeout(function () {
            window.location.replace(returnHref);
          }, 600);
        }
      })();
    </script>
  </body>
</html>`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Deriv authorization failed.';
      const targetHandshake = resolveHandshakeTarget(stateNonce);
      if (targetHandshake) {
        targetHandshake.completed = true;
        targetHandshake.error = msg;
      }
      const payload = safeJsonForHtml({ type: 'DERIV_OAUTH_ERROR', error: msg });
      res.status(400).type('html').send(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Deriv OAuth Error</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#fca5a5;">
    <p>Deriv authorization error: ${safeJsonForHtml(msg)}</p>
    <script>
      try {
        var bc = new BroadcastChannel('deriv_oauth_sync');
        bc.postMessage(${payload});
        bc.close();
      } catch (e) {}
      if (window.opener) {
        window.opener.postMessage(${payload}, '*');
      }
    </script>
  </body>
</html>`);
    }
  });

  // 2b. Browser-side PKCE Token Completion (when container REST egress hits Cloudflare WAF)
  app.post('/api/deriv/auth/browser-token-complete', async (req, res) => {
    const accessToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    const patAppId = typeof req.body?.patAppId === 'string' ? req.body.patAppId.trim() : '';
    const existingSessionId = extractBearerToken(req) || (typeof req.body?.sessionId === 'string' ? req.body.sessionId : null);
    const authMode = req.body?.authMode === 'pat' ? 'pat' : 'oauth_bearer';
    const rawAccounts = Array.isArray(req.body?.accounts) ? req.body.accounts : undefined;

    if (!accessToken) {
      res.status(400).json({ error: 'accessToken is required.' });
      return;
    }

    const ctx = getOrCreateSession(existingSessionId);
    try {
      const status = await ctx.derivClient.ingestOAuthBearerToken(
        accessToken,
        rawAccounts,
        authMode,
        patAppId || undefined,
      );
      const clientSessionId = exportSessionToken(ctx);
      res.json({
        sessionId: clientSessionId,
        appId: ctx.derivClient.getBridgeCredentials().appId,
        status,
        wsFallbackRequired: status.wsFallbackRequired,
        openContracts: ctx.derivClient.getOpenContracts(),
        recentTransactions: ctx.derivClient.getRecentTransactions(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to hydrate Deriv OAuth Bearer session.',
      });
    }
  });

  // 3. Manual OAuth Redirect URL / PKCE Callback / API Token Fallback Handler
  app.post('/api/deriv/auth/fallback', async (req, res) => {
    const rawInput = typeof req.body?.input === 'string' ? req.body.input : '';
    const patAppId = typeof req.body?.patAppId === 'string' ? req.body.patAppId.trim() : '';
    const existingSessionId = extractBearerToken(req) || (typeof req.body?.sessionId === 'string' ? req.body.sessionId : null);

    let parsed;
    try {
      parsed = parseDerivOAuthFallbackInput(rawInput);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid OAuth fallback input.' });
      return;
    }

    const ctx = getOrCreateSession(existingSessionId);
    try {
      let status;
      if (parsed.mode === 'pkce_callback' && parsed.pkceCode) {
        const targetHandshake = resolveHandshakeTarget(parsed.pkceState || null, {
          strictState: Boolean(parsed.pkceState),
          req,
        });
        if (!targetHandshake?.codeVerifier) {
          throw new Error(
            'PKCE state verifier not found for that callback URL. Click "Sign in with Deriv" first, or paste a Deriv API Token instead.',
          );
        }
        const redirectUriUsed = targetHandshake.redirectUri || appConfig.deriv.redirectUri;
        const oauthClientId = appConfig.deriv.oauthClientId || appConfig.deriv.appId;
        try {
          const tokenRes = await exchangeDerivPkceToken({
            code: parsed.pkceCode,
            codeVerifier: targetHandshake.codeVerifier,
            clientId: oauthClientId,
            clientSecret: appConfig.deriv.oauthClientSecret || undefined,
            redirectUri: redirectUriUsed,
          });
          status = await ctx.derivClient.ingestOAuthBearerToken(tokenRes.accessToken, undefined, 'oauth_bearer');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isRestEdgeBlocked(msg)) {
            res.json({
              pkceBrowserExchangeRequired: true,
              pkceFallback: {
                code: parsed.pkceCode,
                codeVerifier: targetHandshake.codeVerifier,
                clientId: oauthClientId,
                redirectUri: redirectUriUsed,
                state: parsed.pkceState || targetHandshake.nonce,
              },
            });
            return;
          }
          throw err;
        }
      } else if (parsed.mode === 'redirect_params') {
        status = await ctx.derivClient.ingestOAuthAccounts(parsed.accounts);
      } else {
        status = await ctx.derivClient.ingestRawTokens(parsed.rawTokens, patAppId || undefined);
      }

      const clientSessionId = exportSessionToken(ctx);
      const targetHandshake = resolveHandshakeTarget(parsed.pkceState || null);
      if (targetHandshake) {
        targetHandshake.completed = true;
        targetHandshake.sessionId = clientSessionId;
        targetHandshake.status = status;
      }

      res.json({
        sessionId: clientSessionId,
        appId: ctx.derivClient.getBridgeCredentials().appId,
        mode: parsed.mode,
        status,
        wsFallbackRequired: status.wsFallbackRequired,
        openContracts: ctx.derivClient.getOpenContracts(),
        recentTransactions: ctx.derivClient.getRecentTransactions(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Deriv rejected the provided OAuth credentials.',
      });
    }
  });

  // 4. Session Status, Browser Direct WS Bridge, OTP WS Minting, Account Switcher & Official Deriv Sync
  app.get('/api/deriv/status', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    res.json({
      status: ctx.derivClient.getStatus(),
      openContracts: ctx.derivClient.getOpenContracts(),
      recentTransactions: ctx.derivClient.getRecentTransactions(),
    });
  });

  app.get('/api/deriv/bridge/credentials', requireSession, (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    res.json(ctx.derivClient.getBridgeCredentials());
  });

  app.post('/api/deriv/bridge/otp', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    const loginId = typeof req.body?.loginId === 'string' ? req.body.loginId.trim() : undefined;
    try {
      const result = await ctx.derivClient.getAccountOtpWsUrl(loginId);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to request Deriv WebSocket OTP.',
      });
    }
  });

  app.post('/api/deriv/bridge/sync', requireSession, (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    const status = ctx.derivClient.applyBrowserBridgeSync({
      activeLoginId: typeof req.body?.activeLoginId === 'string' ? req.body.activeLoginId : undefined,
      activeCurrency: typeof req.body?.activeCurrency === 'string' ? req.body.activeCurrency : undefined,
      activeBalance: typeof req.body?.activeBalance === 'number' ? req.body.activeBalance : undefined,
      latencyMs: typeof req.body?.latencyMs === 'number' ? req.body.latencyMs : undefined,
      authorized: typeof req.body?.authorized === 'boolean' ? req.body.authorized : undefined,
      lastError: typeof req.body?.lastError === 'string' || req.body?.lastError === null ? req.body.lastError : undefined,
      accounts: Array.isArray(req.body?.accounts) ? req.body.accounts : undefined,
      openContracts: Array.isArray(req.body?.openContracts) ? req.body.openContracts : undefined,
      recentTransactions: Array.isArray(req.body?.recentTransactions) ? req.body.recentTransactions : undefined,
      settledContracts: Array.isArray(req.body?.settledContracts) ? req.body.settledContracts : undefined,
    });
    res.json({
      status,
      openContracts: ctx.derivClient.getOpenContracts(),
      recentTransactions: ctx.derivClient.getRecentTransactions(),
    });
  });

  app.post('/api/deriv/accounts/switch', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    const loginId = typeof req.body?.loginId === 'string' ? req.body.loginId.trim() : '';
    if (!loginId) {
      res.status(400).json({ error: 'loginId is required.' });
      return;
    }
    try {
      const status = await ctx.derivClient.switchAccount(loginId);
      const clientSessionId = exportSessionToken(ctx);
      res.json({
        sessionId: clientSessionId,
        status,
        openContracts: ctx.derivClient.getOpenContracts(),
        recentTransactions: ctx.derivClient.getRecentTransactions(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to switch Deriv account.' });
    }
  });

  app.post('/api/deriv/positions/sync', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    try {
      const openContracts = await ctx.derivClient.syncOpenPositionsFromDeriv();
      // When the syncing session is the one driving the War Room, also align the trade ledger with
      // Deriv's settled contracts so the dashboard P&L / W-L match the Deriv "Closed" tab.
      if (warRoomCouncil.getActiveSessionClient() === ctx.derivClient) {
        await warRoomCouncil.reconcileLedgerWithDeriv(ctx.derivClient);
      }
      res.json({
        status: ctx.derivClient.getStatus(),
        openContracts,
        recentTransactions: ctx.derivClient.getRecentTransactions(),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to sync positions from Deriv.' });
    }
  });

  app.post('/api/deriv/notouch/buy', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    const proposalId = typeof req.body?.proposalId === 'string' ? req.body.proposalId.trim() : '';
    const maxPrice = Number(req.body?.maxPrice);
    if (!proposalId || !Number.isFinite(maxPrice) || maxPrice <= 0) {
      res.status(400).json({ error: 'Valid proposalId and positive maxPrice are required.' });
      return;
    }
    try {
      const result = await ctx.derivClient.buyNotouchContract(proposalId, maxPrice);
      res.json({
        trade: result,
        status: ctx.derivClient.getStatus(),
        openContracts: ctx.derivClient.getOpenContracts(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Deriv buy order failed.' });
    }
  });

  app.post('/api/deriv/notouch/sell', requireSession, async (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    const contractId = Number(req.body?.contractId);
    const minPrice = Number.isFinite(Number(req.body?.minPrice)) ? Number(req.body.minPrice) : 0;
    if (!Number.isInteger(contractId) || contractId <= 0) {
      res.status(400).json({ error: 'Valid contractId is required for early sell.' });
      return;
    }
    try {
      const result = await ctx.derivClient.sellContractEarly(contractId, minPrice);
      res.json({
        sold: result,
        status: ctx.derivClient.getStatus(),
        openContracts: ctx.derivClient.getOpenContracts(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Deriv early sell failed.' });
    }
  });

  app.post('/api/deriv/logout', requireSession, (req, res) => {
    const ctx = (req as Request & { sessionCtx: SessionContext }).sessionCtx;
    ctx.derivClient.disconnect();
    sessions.delete(ctx.sessionId);
    sessionWsSubscribers.delete(ctx.sessionId);
    res.json({ ok: true });
  });

  // 5. Public Deriv NOTOUCH Market Scanner (active_symbols + contracts_for + concurrent proposals)
  app.get('/api/deriv/notouch/symbols', async (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const client = sessionCtx ? sessionCtx.derivClient : publicDerivClient;
    try {
      const symbols = await client.getActiveNotouchSymbols(40);
      res.json({
        reachable: true,
        symbols,
        latencyMs: client.getStatus().latencyMs,
      });
    } catch (err) {
      res.json({
        reachable: false,
        symbols: [],
        error: err instanceof Error ? err.message : 'Unable to fetch active Deriv symbols.',
      });
    }
  });

  app.get('/api/deriv/notouch/scan', async (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const client = sessionCtx ? sessionCtx.derivClient : publicDerivClient;
    const symbol = typeof req.query.symbol === 'string' && req.query.symbol.trim() ? req.query.symbol.trim() : 'R_100';
    const duration = Math.min(180, Math.max(1, Number.parseInt(String(req.query.duration || '3'), 10) || 3));
    const durationUnitRaw = String(req.query.durationUnit || 'm');
    const durationUnit = (['t', 's', 'm', 'h'].includes(durationUnitRaw) ? durationUnitRaw : 'm') as
      | 't'
      | 's'
      | 'm'
      | 'h';
    const defaultStake = warRoomCouncil.getOperatorFixedStakeUsd();
    const rawAmount = req.query.amount !== undefined ? Number(req.query.amount) : defaultStake;
    const amount = Math.min(
      MAX_FIXED_STAKE_USD,
      Math.max(MIN_FIXED_STAKE_USD, Number.isFinite(rawAmount) && rawAmount >= MIN_FIXED_STAKE_USD ? rawAmount : defaultStake),
    );
    const currency = client.getStatus().activeCurrency || 'USD';

    try {
      const offers = await client.getContractsForNotouch(symbol, currency);
      if (offers.length === 0) {
        res.json({
          reachable: true,
          symbol,
          offers: [],
          proposals: [],
          latencyMs: client.getStatus().latencyMs,
          note: `Deriv currently offers no active NOTOUCH contracts for ${symbol}. Try Volatility Indices (R_100, R_75, R_50, 1HZ100V).`,
        });
        return;
      }

      const targetExpiry =
        durationUnit === 't' ? 'tick' : durationUnit === 'm' || durationUnit === 's' || durationUnit === 'h' ? 'intraday' : 'daily';
      const matchingOffers = offers.filter((o) => o.expiryType === targetExpiry);
      const sourceOffers = matchingOffers.length > 0 ? matchingOffers : offers;

      const rawBarriers = Array.from(new Set(sourceOffers.flatMap((o) => o.availableBarriers)));
      const expandedBarriers: string[] = [];
      for (const b of rawBarriers) {
        if (!expandedBarriers.includes(b)) expandedBarriers.push(b);
        if ((b.startsWith('+') || b.startsWith('-')) && Number.isFinite(Number(b))) {
          const mirror = b.startsWith('+') ? `-${b.slice(1)}` : `+${b.slice(1)}`;
          if (!expandedBarriers.includes(mirror)) expandedBarriers.push(mirror);
        }
      }
      const candidateBarriers = expandedBarriers.slice(0, 6);

      const specs = candidateBarriers.map((barrier) => ({
        symbol,
        barrier,
        duration,
        durationUnit,
        amount,
        basis: 'stake' as const,
        currency,
      }));

      const rawResults = await client.getConcurrentProposals(specs);
      const tauSeconds =
        durationUnit === 'm' ? duration * 60 : durationUnit === 'h' ? duration * 3600 : duration;

      const proposals = rawResults
        .filter((r) => r.quote)
        .map((r) => {
          const q = r.quote!;
          const relOffset = Number(q.barrier);
          const barrierPrice = Number.isFinite(relOffset) && (q.barrier.startsWith('+') || q.barrier.startsWith('-'))
            ? q.spot + relOffset
            : Number(q.barrier);
          const estSigma = Math.max(q.spot * 0.00025, 1e-6);
          const fptSurvival = Number.isFinite(barrierPrice)
            ? computeFptSurvivalProbability({
                spot: q.spot,
                barrierPrice,
                sigmaPerSqrtSec: estSigma,
                remainingSeconds: tauSeconds,
              })
            : q.impliedNoTouchBreakEvenProb;
          const ev = computeNotouchExpectedValue({
            survivalProb: fptSurvival,
            askPrice: q.askPrice,
            payout: q.payout,
          });
          return {
            ...q,
            barrierPrice: Number.isFinite(barrierPrice) ? barrierPrice : null,
            fptSurvivalProb: fptSurvival,
            expectedValue: ev.expectedValue,
            evRatio: ev.evRatio,
          };
        });

      const errors = rawResults.filter((r) => r.error).map((r) => ({ barrier: r.spec.barrier, error: r.error }));

      res.json({
        reachable: true,
        symbol,
        currency,
        offers,
        proposals,
        errors,
        latencyMs: client.getStatus().latencyMs,
      });
    } catch (err) {
      res.json({
        reachable: false,
        symbol,
        currency,
        offers: [],
        proposals: [],
        error: err instanceof Error ? err.message : 'Failed to scan Deriv NOTOUCH proposals.',
      });
    }
  });

  // 6. Multi-Key LLM Brain Router Status & Live Structured Schema Self-Test
  app.get('/api/brain/status', (_req, res) => {
    res.json(brainRouter.getStatus());
  });

  const handleBrainVerify = async (req: express.Request, res: express.Response) => {
    const requestedProvider =
      typeof req.query.provider === 'string' && ['gemini', 'groq', 'nvidia_nim'].includes(req.query.provider)
        ? (req.query.provider as 'gemini' | 'groq' | 'nvidia_nim')
        : undefined;
    const verifyAll = req.query.all === '1' || req.query.all === 'true' || !requestedProvider;

    const verifySchema = {
      type: Type.OBJECT,
      properties: {
        agentId: { type: Type.INTEGER },
        stance: { type: Type.STRING },
        confidence: { type: Type.NUMBER },
        survivalEstimate: { type: Type.NUMBER },
        rationale: { type: Type.STRING },
        vetoTriggered: { type: Type.BOOLEAN },
      },
      required: ['agentId', 'stance', 'confidence', 'survivalEstimate', 'rationale', 'vetoTriggered'],
    };

    const verifyPrompt =
      'Return a concise JSON verification vote for Last-3-Minutes readiness on symbol R_100 with agentId 20, stance "READY", confidence 0.95, survivalEstimate 0.91, rationale (1 short sentence), and vetoTriggered false.';

    const isValidVerifyPayload = (
      data: unknown,
    ): data is {
      agentId: number;
      stance: string;
      confidence: number;
      survivalEstimate: number;
      rationale: string;
      vetoTriggered: boolean;
    } => {
      if (!data || typeof data !== 'object') return false;
      const d = data as Record<string, unknown>;
      return (
        typeof d.agentId === 'number' &&
        typeof d.stance === 'string' &&
        typeof d.confidence === 'number' &&
        typeof d.survivalEstimate === 'number' &&
        typeof d.rationale === 'string' &&
        typeof d.vetoTriggered === 'boolean'
      );
    };

    const status = brainRouter.getStatus();
    if (status.totalKeys === 0) {
      res.status(503).json({
        ok: false,
        error:
          'No LLM API keys configured on server. Set GEMINI_API_KEYS, GROQ_API_KEYS, or NVIDIA_NIM_API_KEYS in server environment variables.',
      });
      return;
    }

    const targets = requestedProvider
      ? [requestedProvider]
      : verifyAll
        ? status.configuredProviders
        : [status.configuredProviders[0]];

    const providers = await Promise.all(
      targets.map(async (provider) => {
        try {
          const result = await brainRouter.generateStructuredJson({
            tier: 'fast',
            preferredProvider: provider,
            systemInstruction:
              'You are Agent 20 (Supreme Consensus Arbiter) verifying Phase 1 structured JSON output for a Deriv NOTOUCH trading system.',
            prompt: verifyPrompt,
            responseSchema: verifySchema,
            validate: isValidVerifyPayload,
          });
          // Ensure the response actually came from this target provider (not a fallback)
          const matchedTarget = result.provider === provider;
          const targetSlot = brainRouter.getStatus().slots.find((s) => s.provider === provider);
          return {
            targetProvider: provider,
            ok: matchedTarget,
            provider: result.provider,
            model: result.model,
            keySlot: result.keySlot,
            latencyMs: result.latencyMs,
            data: result.data,
            ...(matchedTarget
              ? {}
              : {
                  error: `${provider} failed (${targetSlot?.lastError || 'unknown error'}) and fell back to ${result.provider}`,
                }),
          };
        } catch (err) {
          return {
            targetProvider: provider,
            ok: false,
            provider,
            error: err instanceof Error ? err.message : `${provider} verification failed.`,
          };
        }
      }),
    );

    const primaryPass = providers.find((p) => p.ok && 'model' in p);
    const allOk = providers.every((p) => p.ok);
    if (!primaryPass || !('model' in primaryPass)) {
      res.status(503).json({
        ok: false,
        allOk: false,
        error: providers.map((p) => `${p.targetProvider}: ${p.error || 'failed'}`).join(' | '),
        providers,
      });
      return;
    }

    res.json({
      ok: true,
      allOk,
      provider: primaryPass.provider,
      model: primaryPass.model,
      keySlot: primaryPass.keySlot,
      latencyMs: primaryPass.latencyMs,
      data: primaryPass.data,
      providers,
    });
  };

  app.post('/api/brain/verify', handleBrainVerify);
  app.get('/api/brain/verify', handleBrainVerify);

  // 7. Phase 2: 5-Minute Window Chronometrist, 8D Matrix Tensor & CHIMERA-NT Self-Learning API
  const buildScenarioTicks = (
    symbol: string,
    windowId: number,
    scenario: string,
    upToSec = 300,
  ): TickPoint[] => {
    const baseSpot = symbol.includes('75') ? 42500 : symbol.includes('50') ? 220 : 1120;
    const stepScale = baseSpot * 0.00022;
    const ticks: TickPoint[] = [];
    let spot = baseSpot;
    for (let s = 0; s <= upToSec; s += 2) {
      if (scenario === 'post_sweep_exhaustion') {
        if (s < 90) spot += stepScale * 1.4;
        else if (s < 125) spot += stepScale * 0.4;
        else spot -= stepScale * 0.25 + Math.sin(s / 8) * stepScale * 0.15;
      } else if (scenario === 'unilateral_drift_up') {
        spot += stepScale * 0.65 + Math.sin(s / 14) * stepScale * 0.1;
      } else if (scenario === 'vol_expansion_spike') {
        spot += s < 120 ? (s % 4 === 0 ? stepScale * 0.1 : -stepScale * 0.1) : (s % 4 === 0 ? stepScale * 3.8 : -stepScale * 3.2);
      } else {
        // theta_compression
        spot += s < 120 ? Math.sin(s / 9) * stepScale * 1.1 : Math.sin(s / 9) * stepScale * 0.35;
      }
      ticks.push({
        epochMs: (windowId + s) * 1000,
        quote: Math.round(spot * 10000) / 10000,
      });
    }
    return ticks;
  };

  const buildLearningPayload = () => {
    const snap = learningEngine.getStateSnapshot();
    return {
      corpusStats: dataCollector.getCorpusStats(),
      learningState: {
        ftrlUpdates: snap.ftrlUpdates,
        windowsProcessed: snap.windowsProcessed,
        bayesianBucketCount: Object.keys(snap.bayesianBuckets).length,
        banditArmCount: Object.keys(snap.banditArms).length,
        lossEpisodeCount: snap.lossEpisodes.length,
        evolvedPolicy: snap.evolvedPolicy,
        agentWeights: snap.agentWeights,
        vetoRules: snap.vetoRules,
      },
      recentLessons: dataCollector.getRecentLessons(8),
      topHistoricalMatches: dataCollector.queryHistoricalMatrixMatches(undefined, 12),
    };
  };

  app.get('/api/phase2/clock', (_req, res) => {
    res.json(getWindowClockState());
  });

  app.get('/api/phase2/learning/state', (_req, res) => {
    res.json(buildLearningPayload());
  });

  app.post('/api/phase2/matrix/evaluate', (req, res) => {
    const symbol = typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : 'R_100';
    const scenario = typeof req.body?.scenario === 'string' ? req.body.scenario : 'theta_compression';
    const rawElapsed = Number.parseInt(String(req.body?.elapsedSec ?? '165'), 10);
    const elapsedSec = Math.min(295, Math.max(120, Number.isFinite(rawElapsed) ? rawElapsed : 165));

    const liveClock = getWindowClockState();
    const evalClock = getWindowClockState((liveClock.windowId + elapsedSec) * 1000);
    const buffered = liveTickBuffers.get(symbol);
    const ticks =
      buffered && buffered.length >= 20
        ? buffered
        : buildScenarioTicks(symbol, evalClock.windowId, scenario, elapsedSec);

    const metrics = computeReconMetrics(symbol, evalClock.windowId, ticks, evalClock.nowMs);
    const specs = buildLast3MinutesMatrixSpecs({ symbol, clock: evalClock, metrics });
    const lockedStakeUsd = warRoomCouncil.getOperatorFixedStakeUsd();
    const rankedCells = learningEngine.evaluateAndRankMatrix({
      specs,
      metrics,
      stakeUsd: lockedStakeUsd,
    });

    res.json({
      clock: evalClock,
      metrics,
      rankedCells,
      fixedStakeUsd: lockedStakeUsd,
      stakeLockedByOperator: true,
      totalCells: rankedCells.length,
      eligibleCells: rankedCells.filter((c) => !c.vetoed).length,
    });
  });

  app.post('/api/phase2/learning/replay-window', (req, res) => {
    const symbol = typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : 'R_100';
    const scenario = typeof req.body?.scenario === 'string' ? req.body.scenario : 'theta_compression';
    const snap = learningEngine.getStateSnapshot();
    const baseWindowId = getWindowClockState().windowId - (snap.windowsProcessed + 1) * 300;
    const ticks = buildScenarioTicks(symbol, baseWindowId, scenario, 300);

    dataCollector.insertTicksBatch(symbol, baseWindowId, ticks);
    const autopsy = learningEngine.processCompletedWindow({
      symbol,
      windowId: baseWindowId,
      ticks,
      tradedCount: 0,
      stakeUsd: warRoomCouncil.getOperatorFixedStakeUsd(),
    });

    res.json({
      autopsy,
      learningSnapshot: buildLearningPayload(),
    });
  });

  // 8. Phase 3: 20 Specialized NOTOUCH Quantitative Agents & Agent 16 Guardian
  app.get('/api/phase3/agents', (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const snap = learningEngine.getStateSnapshot();

    const agents = TWENTY_AGENT_PROFILES.map((profile, idx) => ({
      ...profile,
      hedgeWeight: snap.agentWeights[idx] ?? 0.05,
      brierEma: snap.agentBrierEma[idx] ?? 0.15,
    }));

    res.json({
      agents,
      evolvedPolicy: snap.evolvedPolicy,
      derivStatus: sessionCtx ? sessionCtx.derivClient.getStatus() : null,
      openContractsCount: sessionCtx ? sessionCtx.derivClient.getOpenContracts().length : 0,
    });
  });

  app.post('/api/phase3/debate', async (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);

    const symbol = typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : 'R_100';
    const scenario = typeof req.body?.scenario === 'string' ? req.body.scenario : 'theta_compression';
    const rawElapsed = Number.parseInt(String(req.body?.elapsedSec ?? '165'), 10);
    const elapsedSec = Math.min(299, Math.max(5, Number.isFinite(rawElapsed) ? rawElapsed : 165));
    const useLlm = Boolean(req.body?.useLlm);
    const requireAuth = Boolean(req.body?.requireAuth);

    const liveClock = getWindowClockState();
    const evalClock = getWindowClockState((liveClock.windowId + elapsedSec) * 1000);
    const buffered = liveTickBuffers.get(symbol);
    const ticks =
      buffered && buffered.length >= 20
        ? buffered
        : buildScenarioTicks(symbol, evalClock.windowId, scenario, elapsedSec);

    const metrics = computeReconMetrics(symbol, evalClock.windowId, ticks, evalClock.nowMs);
    const specs = buildLast3MinutesMatrixSpecs({ symbol, clock: evalClock, metrics });
    const lockedStakeUsd = warRoomCouncil.getOperatorFixedStakeUsd();
    const rankedCells = learningEngine.evaluateAndRankMatrix({
      specs,
      metrics,
      stakeUsd: lockedStakeUsd,
    });
    const candidate = rankedCells[0];

    const consensus = await conveneSyndicateDebate(
      {
        clock: evalClock,
        metrics,
        candidate,
        allRankedCells: rankedCells,
        collector: dataCollector,
        learningEngine,
        derivStatus: sessionCtx ? sessionCtx.derivClient.getStatus() : null,
        openContracts: sessionCtx ? sessionCtx.derivClient.getOpenContracts() : [],
        requireAuthorizedAccountForTrade: requireAuth,
        fixedStakeUsd: lockedStakeUsd,
      },
      { useLlm },
    );

    res.json({
      clock: evalClock,
      metrics,
      candidate,
      consensus,
      fixedStakeUsd: lockedStakeUsd,
      stakeLockedByOperator: true,
    });
  });

  app.post('/api/phase3/guardian/evaluate', (req, res) => {
    const snap = learningEngine.getStateSnapshot();
    const direction = req.body?.direction === 'LOWER' ? 'LOWER' : 'UPPER';
    const entrySpot = Number(req.body?.entrySpot ?? 1000);
    const currentSpot = Number(req.body?.currentSpot ?? 999.5);
    const barrierPrice = Number(req.body?.barrierPrice ?? (direction === 'UPPER' ? 1005 : 995));
    const buyPrice = Number(req.body?.buyPrice ?? 10);
    const bidPrice = Number(req.body?.bidPrice ?? 12.1);
    const payout = Number(req.body?.payout ?? 13);
    const remainingSec = Number(req.body?.remainingSec ?? 35);
    const recentTickVelocity = Number(req.body?.recentTickVelocity ?? -0.02);
    const sigmaPerSqrtSec = Number(req.body?.sigmaPerSqrtSec ?? 0.12);
    const contractId = Number.parseInt(String(req.body?.contractId ?? '9001'), 10) || 9001;
    const symbol = typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : 'R_100';

    if (
      ![entrySpot, currentSpot, barrierPrice, buyPrice, bidPrice, payout, remainingSec, recentTickVelocity, sigmaPerSqrtSec].every(
        Number.isFinite,
      ) ||
      buyPrice <= 0 ||
      payout <= 0
    ) {
      res.status(400).json({ error: 'Valid numeric contract telemetry parameters are required.' });
      return;
    }

    const decision = evaluateAgent16Guardian({
      contractId,
      symbol,
      direction,
      entrySpot,
      currentSpot,
      barrierPrice,
      buyPrice,
      bidPrice,
      payout,
      remainingSec,
      recentTickVelocity,
      sigmaPerSqrtSec,
      takeProfitResalePct: snap.evolvedPolicy.takeProfitResalePct,
      rescueProximityRatio: snap.evolvedPolicy.rescueProximityRatio,
    });

    res.json({
      decision,
      policy: snap.evolvedPolicy,
    });
  });

  // 9. Phase 4: Live War Room Council, Active Agent 16 Guardian & Full Telemetry
  app.get('/api/phase4/warroom/state', (_req, res) => {
    res.json(warRoomCouncil.getSnapshot());
  });

  const parseOptionalOperatorStake = (body: unknown): number | undefined => {
    if (!body || typeof body !== 'object') return undefined;
    const raw = (body as Record<string, unknown>).fixedStakeUsd;
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(num) || num < MIN_FIXED_STAKE_USD || num > MAX_FIXED_STAKE_USD) {
      throw new Error(
        `fixedStakeUsd must be between $${MIN_FIXED_STAKE_USD.toFixed(2)} and $${MAX_FIXED_STAKE_USD.toLocaleString()}.`,
      );
    }
    return num;
  };

  app.post('/api/phase4/warroom/start', (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const symbol = typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : undefined;
    const scenario = (typeof req.body?.scenario === 'string' ? req.body.scenario : undefined) as WarRoomScenario | undefined;
    const executionMode = (req.body?.executionMode === 'LIVE_DERIV' ? 'LIVE_DERIV' : 'PAPER_SANDBOX') as WarRoomExecutionMode;
    const useLlm = typeof req.body?.useLlm === 'boolean' ? req.body.useLlm : undefined;

    if (executionMode === 'LIVE_DERIV' && (!sessionCtx || !sessionCtx.derivClient.getStatus().authorized)) {
      res.status(400).json({
        error: 'Live Deriv execution mode requires an authorized Deriv session. Please sign in with Deriv or PAT token on the OAuth & Sync tab first.',
      });
      return;
    }

    try {
      const fixedStakeUsd = parseOptionalOperatorStake(req.body);
      const snap = warRoomCouncil.start({
        symbol,
        scenario,
        executionMode,
        useLlm,
        fixedStakeUsd,
        sessionClient: sessionCtx ? sessionCtx.derivClient : null,
      });
      res.json(snap);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start War Room Council.',
      });
    }
  });

  app.post('/api/phase4/warroom/stop', (_req, res) => {
    res.json(warRoomCouncil.stop());
  });

  app.post('/api/phase4/warroom/step', async (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const requestedMode = req.body?.executionMode;
    if (requestedMode === 'LIVE_DERIV' && (!sessionCtx || !sessionCtx.derivClient.getStatus().authorized)) {
      res.status(400).json({
        error: 'Live Deriv execution mode requires an authorized Deriv session. Please sign in with Deriv or PAT token on the OAuth & Sync tab first.',
      });
      return;
    }

    try {
      const fixedStakeUsd = parseOptionalOperatorStake(req.body);
      if (
        req.body?.symbol ||
        req.body?.scenario ||
        req.body?.executionMode ||
        typeof req.body?.useLlm === 'boolean' ||
        typeof fixedStakeUsd === 'number'
      ) {
        warRoomCouncil.configure({
          symbol: typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : undefined,
          scenario: typeof req.body?.scenario === 'string' ? (req.body.scenario as WarRoomScenario) : undefined,
          executionMode: requestedMode === 'LIVE_DERIV' ? 'LIVE_DERIV' : requestedMode === 'PAPER_SANDBOX' ? 'PAPER_SANDBOX' : undefined,
          useLlm: typeof req.body?.useLlm === 'boolean' ? req.body.useLlm : undefined,
          fixedStakeUsd,
          sessionClient: sessionCtx ? sessionCtx.derivClient : null,
        });
      }
      const deltaSec = Math.min(60, Math.max(1, Number.parseInt(String(req.body?.deltaSec ?? '15'), 10) || 15));
      const snap = await warRoomCouncil.stepCycle(deltaSec);
      res.json(snap);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'War Room step execution failed.',
      });
    }
  });

  app.post('/api/phase4/warroom/simulate-cycle', async (req, res) => {
    const bearer = extractBearerToken(req);
    const sessionCtx = resolveSession(bearer);
    const requestedMode = req.body?.executionMode === 'LIVE_DERIV' ? 'LIVE_DERIV' : 'PAPER_SANDBOX';
    if (requestedMode === 'LIVE_DERIV' && (!sessionCtx || !sessionCtx.derivClient.getStatus().authorized)) {
      res.status(400).json({
        error: 'Live Deriv execution mode requires an authorized Deriv session. Please sign in with Deriv or PAT token on the OAuth & Sync tab first.',
      });
      return;
    }

    try {
      const fixedStakeUsd = parseOptionalOperatorStake(req.body);
      warRoomCouncil.configure({
        symbol: typeof req.body?.symbol === 'string' && req.body.symbol.trim() ? req.body.symbol.trim() : undefined,
        scenario: typeof req.body?.scenario === 'string' ? (req.body.scenario as WarRoomScenario) : undefined,
        executionMode: requestedMode,
        useLlm: Boolean(req.body?.useLlm),
        fixedStakeUsd,
        sessionClient: sessionCtx ? sessionCtx.derivClient : null,
      });
      const snap = await warRoomCouncil.runFullWindowSimulation();
      res.json(snap);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'War Room simulation failed.',
      });
    }
  });

  return app;
}

let cachedVercelApp: express.Express | null = null;
export function getExpressApp(): express.Express {
  if (!cachedVercelApp) {
    cachedVercelApp = createExpressApp();
  }
  return cachedVercelApp;
}

export default getExpressApp();

async function startServer(): Promise<void> {
  const app = getExpressApp();

  // Vite or static production build (local / container server mode)
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
    const channel = url.searchParams.get('channel');
    const sessionId = url.searchParams.get('sessionId');

    if (channel === 'warroom') {
      warRoomWsSubscribers.add(ws);
      ws.send(
        JSON.stringify({
          event: 'warroom:state',
          data: warRoomCouncil.getSnapshot(),
          timestamp: Date.now(),
        }),
      );
      ws.on('close', () => {
        warRoomWsSubscribers.delete(ws);
      });
      return;
    }

    const ctx = resolveSession(sessionId);
    if (!ctx) {
      ws.send(JSON.stringify({ event: 'error', data: { message: 'Invalid or missing sessionId.' } }));
      ws.close();
      return;
    }

    if (!sessionWsSubscribers.has(ctx.sessionId)) {
      sessionWsSubscribers.set(ctx.sessionId, new Set());
    }
    sessionWsSubscribers.get(ctx.sessionId)!.add(ws);
    ws.send(
      JSON.stringify({
        event: 'snapshot',
        data: {
          status: ctx.derivClient.getStatus(),
          openContracts: ctx.derivClient.getOpenContracts(),
          recentTransactions: ctx.derivClient.getRecentTransactions(),
        },
      }),
    );

    ws.on('close', () => {
      sessionWsSubscribers.get(ctx.sessionId)?.delete(ws);
    });
  });

  // The durable ledger (Neon Postgres in production, embedded PGlite locally) must be hydrated before
  // the council derives anything from it (next paper contract id, open live positions, CHIMERA state).
  await dataCollector.init();
  await warRoomCouncil.init();

  httpServer.listen(appConfig.port, '0.0.0.0', () => {
    console.log(`NOTOUCH Syndicate Phase 4 server listening on http://0.0.0.0:${appConfig.port}`);
  });

  // Graceful shutdown for long-running hosts (Render / containers): on SIGTERM stop accepting new
  // connections, let in-flight requests (e.g. a War Room step mid-settlement) finish, commit every
  // queued ledger write, then exit within the host's grace period instead of being killed mid-request.
  const shutdown = (signal: string): void => {
    console.log(`Received ${signal}; draining in-flight requests and committing the ledger before exit.`);
    const forceExit = setTimeout(() => process.exit(1), 9_000);
    forceExit.unref();
    for (const client of wss.clients) {
      try {
        client.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    httpServer.close(() => {
      dataCollector
        .close()
        .catch((err) => console.error('Ledger close failed:', err))
        .finally(() => process.exit(0));
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

const isDirectEntry =
  !process.env.VERCEL &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectEntry) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
