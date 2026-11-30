import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  appUrl: string;
  deriv: {
    appId: string;
    patAppId: string;
    oauthClientId: string;
    oauthClientSecret: string;
    oauthAuthorizeUrl: string;
    oauthTokenUrl: string;
    oauthScopes: string;
    restBaseUrl: string;
    wsPublicUrl: string;
    oauthBaseUrl: string;
    wsBaseUrl: string;
    redirectUri: string;
    hasExplicitRedirectUri: boolean;
    defaultLanguage: string;
    brand: string;
    pingIntervalMs: number;
    requestTimeoutMs: number;
    maxReconnectDelayMs: number;
    /** Lookback window used when importing Deriv's settled NOTOUCH contracts (profit_table) into the ledger. */
    ledgerLookbackHours: number;
  };
  windowDoctrine: {
    windowSeconds: number;
    reconPhaseEndSeconds: number;
    sniperPhaseStartSeconds: number;
    lastEntryCutoffSeconds: number;
    maxConcurrentProposals: number;
    minExpectedValueThreshold: number;
    defaultStakeUsd: number;
    fixedStakeUsd: number;
    stakeLockedByOperator: true;
    fractionalKellyCap: number;
  };
  llm: {
    geminiKeys: string[];
    groqKeys: string[];
    nvidiaNimKeys: string[];
    primaryGeminiModel: string;
    fastGeminiModel: string;
    groqModel: string;
    groqFastModel: string;
    nvidiaNimModel: string;
    maxConcurrentCalls: number;
    keyCooldownMs: number;
    requestTimeoutMs: number;
  };
}

export function parseApiKeyList(...sources: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    const parts = source
      .split(/[\s,;]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !item.startsWith('MY_'));
    for (const key of parts) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

export const MIN_FIXED_STAKE_USD = 0.35;
export const MAX_FIXED_STAKE_USD = 100_000;

export function sanitizeFixedStakeUsd(raw: unknown, fallback = 10): number {
  const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(num) || num < MIN_FIXED_STAKE_USD) {
    return Math.round(Math.max(MIN_FIXED_STAKE_USD, fallback) * 100) / 100;
  }
  const clamped = Math.min(MAX_FIXED_STAKE_USD, Math.max(MIN_FIXED_STAKE_USD, num));
  return Math.round(clamped * 100) / 100;
}

export function buildConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number.parseInt(env.PORT || '3000', 10) || 3000;
  const rawAppUrl = (env.APP_URL && !env.APP_URL.startsWith('MY_') ? env.APP_URL : `http://localhost:${port}`).replace(
    /\/+$/,
    '',
  );
  const derivAppId = (env.DERIV_APP_ID || env.DERIV_CLIENT_ID || env.DERIV_OAUTH_CLIENT_ID || '1089').trim();
  const derivPatAppId = (env.DERIV_PAT_APP_ID || '').trim();
  const derivOauthClientId = (env.DERIV_OAUTH_CLIENT_ID || env.DERIV_CLIENT_ID || derivAppId).trim();
  const derivOauthClientSecret = (env.DERIV_OAUTH_CLIENT_SECRET || env.DERIV_CLIENT_SECRET || '').trim();
  const explicitRedirect = (env.DERIV_REDIRECT_URI || '').trim();
  const redirectUri = explicitRedirect || `${rawAppUrl}/auth/callback`;

  const fixedStakeUsd = sanitizeFixedStakeUsd(env.FIXED_STAKE_USD, 10);

  return {
    port,
    appUrl: rawAppUrl,
    deriv: {
      appId: derivAppId,
      patAppId: derivPatAppId,
      oauthClientId: derivOauthClientId,
      oauthClientSecret: derivOauthClientSecret,
      oauthAuthorizeUrl: (env.DERIV_OAUTH_AUTHORIZE_URL || 'https://auth.deriv.com/oauth2/auth').trim(),
      oauthTokenUrl: (env.DERIV_OAUTH_TOKEN_URL || 'https://auth.deriv.com/oauth2/token').trim(),
      oauthScopes: (env.DERIV_OAUTH_SCOPES || env.DERIV_OAUTH_SCOPE || 'trade').trim(),
      restBaseUrl: (env.DERIV_API_BASE_URL || 'https://api.derivws.com').trim(),
      wsPublicUrl: (env.DERIV_WS_PUBLIC_URL || 'wss://api.derivws.com/trading/v1/options/ws/public').trim(),
      oauthBaseUrl: 'https://oauth.deriv.com/oauth2/authorize',
      wsBaseUrl: (env.DERIV_WS_URL || 'wss://ws.derivws.com/websockets/v3').trim(),
      redirectUri,
      hasExplicitRedirectUri: Boolean(explicitRedirect),
      defaultLanguage: 'EN',
      brand: 'deriv',
      pingIntervalMs: 25_000,
      requestTimeoutMs: 12_000,
      maxReconnectDelayMs: 30_000,
      ledgerLookbackHours: Math.max(1, Number(env.DERIV_LEDGER_LOOKBACK_HOURS || 24) || 24),
    },
    windowDoctrine: {
      windowSeconds: 300,
      reconPhaseEndSeconds: 120,
      sniperPhaseStartSeconds: 120,
      lastEntryCutoffSeconds: 295,
      maxConcurrentProposals: 12,
      minExpectedValueThreshold: 0.02,
      defaultStakeUsd: fixedStakeUsd,
      fixedStakeUsd,
      stakeLockedByOperator: true,
      fractionalKellyCap: 0.05,
    },
    llm: {
      geminiKeys: parseApiKeyList(env.GEMINI_API_KEY, env.GEMINI_API_KEYS),
      groqKeys: parseApiKeyList(env.GROQ_API_KEY, env.GROQ_API_KEYS),
      nvidiaNimKeys: parseApiKeyList(env.NVIDIA_NIM_API_KEY, env.NVIDIA_API_KEY, env.NVIDIA_NIM_API_KEYS),
      primaryGeminiModel: (env.GEMINI_PRIMARY_MODEL || 'gemini-3.8-flash').trim(),
      fastGeminiModel: (env.GEMINI_FAST_MODEL || 'gemini-3.5-flash-lite').trim(),
      groqModel: (env.GROQ_MODEL || 'openai/gpt-oss-120b').trim(),
      groqFastModel: (env.GROQ_FAST_MODEL || 'openai/gpt-oss-20b').trim(),
      nvidiaNimModel: (env.NVIDIA_NIM_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b').trim(),
      maxConcurrentCalls: 6,
      keyCooldownMs: 60_000,
      requestTimeoutMs: 25_000,
    },
  };
}

export const appConfig: AppConfig = buildConfig();
