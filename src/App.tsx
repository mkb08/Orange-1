import { useCallback, useEffect, useRef, useState } from 'react';
import { getRealtimeWsBase } from './utils/realtimeUrl';
import { TopNav, type WorkspaceTab } from './components/TopNav';
import { OAuthWorkspace } from './components/OAuthWorkspace';
import { NotouchScannerPanel } from './components/NotouchScannerPanel';
import { LearningBlueprintPanel } from './components/LearningBlueprintPanel';
import { Phase2MatrixPanel } from './components/Phase2MatrixPanel';
import { Phase3AgentsPanel } from './components/Phase3AgentsPanel';
import { Phase4WarRoomPanel } from './components/Phase4WarRoomPanel';
import type {
  BrainStatusSnapshot,
  DerivOpenContract,
  DerivStatusSnapshot,
  DerivTransaction,
} from './types/deriv';

import {
  browserExchangeDerivPkceToken,
  browserFetchOptionsAccounts,
  DerivBrowserWsBridge,
  type BrowserBridgeState,
  type PkceBrowserExchangeParams,
} from './utils/derivBrowserWs';

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('workspace');
  const [matrixSubView, setMatrixSubView] = useState<'matrix' | 'blueprint'>('matrix');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [derivStatus, setDerivStatus] = useState<DerivStatusSnapshot | null>(null);
  const [openContracts, setOpenContracts] = useState<DerivOpenContract[]>([]);
  const [recentTransactions, setRecentTransactions] = useState<DerivTransaction[]>([]);

  const [appId, setAppId] = useState('1089');
  const [patAppId, setPatAppId] = useState('');
  const [redirectUri, setRedirectUri] = useState(`${window.location.origin}/auth/callback`);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [connectingOAuth, setConnectingOAuth] = useState(false);

  const [brainStatus, setBrainStatus] = useState<BrainStatusSnapshot | null>(null);
  const [brainVerifyOutput, setBrainVerifyOutput] = useState<string | null>(null);
  const [brainVerifying, setBrainVerifying] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const bridgeRef = useRef<DerivBrowserWsBridge | null>(null);
  const oauthCleanupRef = useRef<(() => void) | null>(null);
  const lastSyncAtRef = useRef<number>(0);

  const syncBridgeToServer = useCallback(async (sid: string, snap: BrowserBridgeState) => {
    const now = Date.now();
    if (now - lastSyncAtRef.current < 400) return;
    lastSyncAtRef.current = now;
    try {
      await fetch('/api/deriv/bridge/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sid}`,
        },
        body: JSON.stringify({
          activeLoginId: snap.status.activeLoginId,
          activeCurrency: snap.status.activeCurrency,
          activeBalance: snap.status.activeBalance,
          latencyMs: snap.status.latencyMs,
          authorized: snap.status.authorized,
          lastError: snap.status.lastError,
          accounts: snap.status.accounts,
          openContracts: snap.openContracts,
          recentTransactions: snap.recentTransactions,
          settledContracts: snap.settledContracts,
        }),
      });
    } catch {
      // Ignore transient sync error
    }
  }, []);

  const startBrowserBridge = useCallback(
    async (sid: string, fallbackAppId?: string) => {
      try {
        const res = await fetch('/api/deriv/bridge/credentials', {
          headers: { Authorization: `Bearer ${sid}` },
        });
        if (!res.ok) return;
        const creds = await res.json();

        if (bridgeRef.current) {
          bridgeRef.current.close();
          bridgeRef.current = null;
        }

        const bridgeAppId = String(creds.appId || fallbackAppId || appId || '1089');
        const bridge = new DerivBrowserWsBridge(bridgeAppId, (snap) => {
          setDerivStatus(snap.status);
          setOpenContracts(snap.openContracts);
          setRecentTransactions(snap.recentTransactions);
          void syncBridgeToServer(sid, snap);
        });
        bridgeRef.current = bridge;

        const initialized = await bridge.initializeSession({
          sessionId: sid,
          authMode: creds.authMode,
          bearerToken: creds.bearerToken ?? null,
          accounts: Array.isArray(creds.accounts) ? creds.accounts : [],
          pendingRawTokens: Array.isArray(creds.pendingRawTokens) ? creds.pendingRawTokens : [],
          activeLoginId: creds.activeLoginId ?? null,
        });
        setDerivStatus(initialized.status);
        setOpenContracts(initialized.openContracts);
        setRecentTransactions(initialized.recentTransactions);
        await syncBridgeToServer(sid, initialized);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Browser WebSocket bridge failed to authorize with Deriv.';
        setOauthError(msg);
      }
    },
    [appId, syncBridgeToServer],
  );

  const fetchBrainStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/brain/status');
      if (res.ok) {
        setBrainStatus(await res.json());
      }
    } catch {
      // Ignore transient load error
    }
  }, []);

  const fetchSessionSnapshot = useCallback(
    async (sid: string) => {
      const res = await fetch('/api/deriv/status', {
        headers: { Authorization: `Bearer ${sid}` },
      });
      if (res.status === 401 || res.status === 404) {
        try {
          sessionStorage.removeItem('notouch_deriv_session');
        } catch {}
        setSessionId(null);
        setDerivStatus(null);
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (data.status) setDerivStatus(data.status);
      if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
      if (Array.isArray(data.recentTransactions)) setRecentTransactions(data.recentTransactions);
      if (data.status?.wsFallbackRequired || data.status?.connectionMode === 'browser_bridge') {
        void startBrowserBridge(sid);
      }
    },
    [startBrowserBridge],
  );

  const clearOAuthWatchers = useCallback(() => {
    if (oauthCleanupRef.current) {
      oauthCleanupRef.current();
      oauthCleanupRef.current = null;
    }
  }, []);

  const completeOAuthHandshake = useCallback(
    (nextSessionId: string, nextStatus?: DerivStatusSnapshot | null) => {
      clearOAuthWatchers();
      setConnectingOAuth(false);
      setOauthError(null);
      try {
        sessionStorage.setItem('notouch_deriv_session', nextSessionId);
      } catch {}
      setSessionId(nextSessionId);
      if (nextStatus) setDerivStatus(nextStatus);
      void fetchSessionSnapshot(nextSessionId);
    },
    [clearOAuthWatchers, fetchSessionSnapshot],
  );

  const completeBrowserPkceExchange = useCallback(
    async (pkceParams: PkceBrowserExchangeParams, existingSessionId?: string | null) => {
      try {
        const { accessToken } = await browserExchangeDerivPkceToken(pkceParams);
        const accounts = await browserFetchOptionsAccounts(accessToken);
        const res = await fetch('/api/deriv/auth/browser-token-complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accessToken,
            accounts,
            authMode: 'oauth_bearer',
            sessionId: existingSessionId ?? null,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to complete browser PKCE handshake.');
        }
        completeOAuthHandshake(data.sessionId, data.status);
      } catch (err) {
        clearOAuthWatchers();
        setConnectingOAuth(false);
        setOauthError(
          err instanceof Error ? err.message : 'Browser-side PKCE token exchange failed.',
        );
      }
    },
    [clearOAuthWatchers, completeOAuthHandshake],
  );

  // Load initial health & brain router metadata + handle #deriv_session= / ?deriv_session= after OAuth redirect
  useEffect(() => {
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.appId) setAppId(data.appId);
        if (data?.patAppId) setPatAppId(data.patAppId);
        if (data?.redirectUri) setRedirectUri(data.redirectUri);
      })
      .catch(() => {});

    void fetchBrainStatus();

    const searchParams = new URLSearchParams(window.location.search);
    const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hashRaw);
    const returnedSession = hashParams.get('deriv_session') || searchParams.get('deriv_session');
    const returnedPkceFallback = hashParams.get('deriv_pkce_fallback');
    const storedSession =
      !returnedSession && typeof sessionStorage !== 'undefined'
        ? sessionStorage.getItem('notouch_deriv_session')
        : null;

    if (returnedSession) {
      try {
        sessionStorage.setItem('notouch_deriv_session', returnedSession);
      } catch {}
      setSessionId(returnedSession);
      void fetchSessionSnapshot(returnedSession);
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (returnedPkceFallback) {
      window.history.replaceState({}, document.title, window.location.pathname);
      try {
        const b64 = returnedPkceFallback.replace(/-/g, '+').replace(/_/g, '/');
        const parsed = JSON.parse(atob(b64)) as PkceBrowserExchangeParams;
        if (parsed?.code && parsed?.codeVerifier) {
          void completeBrowserPkceExchange(parsed);
        }
      } catch {
        setOauthError('Failed to decode Deriv PKCE browser fallback payload.');
      }
    } else if (storedSession) {
      setSessionId(storedSession);
      void fetchSessionSnapshot(storedSession);
    }

    return () => {
      clearOAuthWatchers();
      if (bridgeRef.current) {
        bridgeRef.current.close();
        bridgeRef.current = null;
      }
    };
  }, [clearOAuthWatchers, completeBrowserPkceExchange, fetchBrainStatus, fetchSessionSnapshot]);

  // Listen for OAuth popup postMessage AND BroadcastChannel completion
  useEffect(() => {
    const handleOAuthPayload = (data: {
      type?: string;
      sessionId?: string;
      status?: DerivStatusSnapshot;
      error?: string;
      pkceFallback?: PkceBrowserExchangeParams;
    }) => {
      if (data?.type === 'DERIV_OAUTH_SUCCESS' && data?.sessionId) {
        completeOAuthHandshake(data.sessionId, data.status);
      } else if (data?.type === 'DERIV_OAUTH_PKCE_BROWSER_EXCHANGE' && data?.pkceFallback) {
        void completeBrowserPkceExchange(data.pkceFallback);
      } else if (data?.type === 'DERIV_OAUTH_ERROR') {
        clearOAuthWatchers();
        setConnectingOAuth(false);
        setOauthError(data.error || 'Deriv OAuth authentication failed.');
      }
    };

    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      if (
        origin &&
        origin !== window.location.origin &&
        !origin.endsWith('.run.app') &&
        !origin.endsWith('.vercel.app') &&
        !origin.endsWith('.e2b.app') &&
        !origin.includes('localhost') &&
        !origin.includes('127.0.0.1')
      ) {
        return;
      }
      handleOAuthPayload(event.data || {});
    };

    window.addEventListener('message', handleMessage);

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel('deriv_oauth_sync');
      bc.onmessage = (event) => {
        handleOAuthPayload(event.data || {});
      };
    }

    return () => {
      window.removeEventListener('message', handleMessage);
      bc?.close();
    };
  }, [clearOAuthWatchers, completeBrowserPkceExchange, completeOAuthHandshake]);

  // Live WebSocket subscription for authenticated Deriv events
  useEffect(() => {
    if (!sessionId) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket | null = null;
    let opened = false;
    let pollTimer: number | null = null;
    let disposed = false;

    // The UI may be served from a different origin than the API (Vercel -> Render): /api/health tells us
    // where WebSockets are accepted, otherwise the page origin is used (single-host deployments).
    const open = (base: string | null) => {
      if (disposed) return;
      const socketBase = base ?? `${proto}//${window.location.host}`;
      ws = new WebSocket(`${socketBase}/ws?sessionId=${encodeURIComponent(sessionId)}`);
      wsRef.current = ws;
      const socket = ws;

      socket.onopen = () => {
        opened = true;
      };

      socket.onclose = () => {
        // On serverless hosts (e.g. Vercel) where /ws upgrades aren't supported, poll /api/deriv/status periodically
        if (!opened && pollTimer === null && !bridgeRef.current) {
          pollTimer = window.setInterval(() => {
            if (!bridgeRef.current) {
              void fetchSessionSnapshot(sessionId);
            }
          }, 5_000);
        }
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.event === 'snapshot') {
            if (msg.data?.status && !bridgeRef.current) setDerivStatus(msg.data.status);
            if (Array.isArray(msg.data?.openContracts) && !bridgeRef.current) setOpenContracts(msg.data.openContracts);
            if (Array.isArray(msg.data?.recentTransactions) && !bridgeRef.current)
              setRecentTransactions(msg.data.recentTransactions);
          } else if (msg.event === 'deriv:account_switched' && msg.data && !bridgeRef.current) {
            setDerivStatus(msg.data);
          } else if (msg.event === 'deriv:balance' && msg.data) {
            setDerivStatus((prev) =>
              prev
                ? {
                    ...prev,
                    activeBalance:
                      typeof msg.data.balance === 'number' ? msg.data.balance : prev.activeBalance,
                    activeCurrency: msg.data.currency || prev.activeCurrency,
                  }
                : prev,
            );
          } else if (msg.event === 'deriv:latency' && msg.data) {
            setDerivStatus((prev) =>
              prev ? { ...prev, latencyMs: msg.data.latencyMs } : prev,
            );
          } else if (msg.event === 'deriv:transaction' && msg.data) {
            setRecentTransactions((prev) => [
              msg.data,
              ...prev.filter((t) => t.transactionId !== msg.data.transactionId),
            ].slice(0, 100));
          } else if (msg.event === 'deriv:open_contract' && msg.data) {
            setOpenContracts((prev) => {
              const idx = prev.findIndex((c) => c.contractId === msg.data.contractId);
              if (idx === -1) return [msg.data, ...prev];
              const copy = [...prev];
              copy[idx] = msg.data;
              return copy;
            });
          }
        } catch {
          // Ignore malformed WS frames
        }
      };
    };

    void getRealtimeWsBase().then((base) => {
      if (!disposed) open(base);
    });

    return () => {
      disposed = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (ws) {
        ws.close();
        if (wsRef.current === ws) wsRef.current = null;
      }
    };
  }, [sessionId, fetchSessionSnapshot]);

  const handleCancelOAuth = useCallback(() => {
    clearOAuthWatchers();
    setConnectingOAuth(false);
    setOauthError(
      'Deriv OAuth sign-in cancelled. If Deriv redirected elsewhere, paste the full callback URL (?code=...&state=...) or a Deriv API Token below.',
    );
  }, [clearOAuthWatchers]);

  const handleStartOAuth = async () => {
    clearOAuthWatchers();
    setOauthError(null);
    setConnectingOAuth(true);

    const nonce =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    try {
      const res = await fetch(
        `/api/deriv/auth/url?origin=${encodeURIComponent(window.location.origin)}&nonce=${encodeURIComponent(nonce)}`,
        { credentials: 'same-origin' },
      );
      if (!res.ok) throw new Error('Unable to construct Deriv OAuth authorization URL.');
      const { url } = await res.json();

      // Official Deriv OAuth 2.0 flow: use clean full-page redirect on standalone top-level tabs
      // (avoids Android/iOS popup breakage, COOP opener severance, and serverless cross-tab poll misses).
      // Fall back to popup only when embedded inside an iframe where Deriv blocks framing.
      let isTopLevel = false;
      try {
        isTopLevel = window.self === window.top;
      } catch {
        isTopLevel = false;
      }
      if (isTopLevel) {
        window.location.assign(url);
        return;
      }

      const popup = window.open(url, 'deriv_oauth_popup', 'width=600,height=720');
      if (!popup) {
        setConnectingOAuth(false);
        setOauthError('Popup blocked by browser. Allow popups or use the PAT / Callback Fallback below.');
        return;
      }

      let finished = false;
      const pollStatus = async (): Promise<boolean> => {
        try {
          const pollRes = await fetch(`/api/deriv/auth/poll?nonce=${encodeURIComponent(nonce)}`);
          if (!pollRes.ok) return false;
          const pollData = await pollRes.json();
          if (pollData.completed) {
            finished = true;
            if (pollData.sessionId) {
              completeOAuthHandshake(pollData.sessionId, pollData.status);
            } else if (pollData.pkceFallback) {
              clearOAuthWatchers();
              await completeBrowserPkceExchange(pollData.pkceFallback);
            } else {
              clearOAuthWatchers();
              setConnectingOAuth(false);
              setOauthError(pollData.error || 'Deriv OAuth authorization failed.');
            }
            return true;
          }
        } catch {
          // Ignore transient poll error
        }
        return false;
      };

      // Note: Do NOT abort polling when popup.closed flips true — auth.deriv.com sends
      // Cross-Origin-Opener-Policy: same-origin, which causes browsers (especially mobile Chrome)
      // to report popup.closed === true immediately while the user is still logging in.
      const pollTimer = window.setInterval(() => {
        if (!finished) {
          void pollStatus();
        }
      }, 1200);

      const timeoutTimer = window.setTimeout(() => {
        if (finished) return;
        clearOAuthWatchers();
        setConnectingOAuth(false);
        setOauthError(
          `Deriv OAuth timed out waiting for ${redirectUri}. Ensure this Callback URI is registered in developers.deriv.com or paste the callback URL / API token below.`,
        );
      }, 180_000);

      oauthCleanupRef.current = () => {
        finished = true;
        window.clearInterval(pollTimer);
        window.clearTimeout(timeoutTimer);
      };
    } catch (err) {
      clearOAuthWatchers();
      setConnectingOAuth(false);
      setOauthError(err instanceof Error ? err.message : 'OAuth initialization failed.');
    }
  };

  const handleSubmitFallback = async (rawInput: string, overridePatAppId?: string) => {
    clearOAuthWatchers();
    setConnectingOAuth(false);
    setOauthError(null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (sessionId) headers.Authorization = `Bearer ${sessionId}`;

    const effectivePatAppId = (overridePatAppId || patAppId || '').trim();
    const res = await fetch('/api/deriv/auth/fallback', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input: rawInput,
        patAppId: effectivePatAppId || undefined,
        sessionId,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Deriv rejected the fallback credentials.');
    }
    if (data.pkceBrowserExchangeRequired && data.pkceFallback) {
      await completeBrowserPkceExchange(data.pkceFallback, sessionId);
      return;
    }
    try {
      sessionStorage.setItem('notouch_deriv_session', data.sessionId);
    } catch {}
    setSessionId(data.sessionId);
    setDerivStatus(data.status);
    if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
    if (Array.isArray(data.recentTransactions)) setRecentTransactions(data.recentTransactions);

    if (data.wsFallbackRequired || data.status?.wsFallbackRequired) {
      void startBrowserBridge(data.sessionId, data.appId);
    }
  };

  const handleSwitchAccount = async (loginId: string) => {
    if (!sessionId) throw new Error('No active session.');
    const res = await fetch('/api/deriv/accounts/switch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionId}`,
      },
      body: JSON.stringify({ loginId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to switch account.');

    if (bridgeRef.current) {
      const snap = await bridgeRef.current.switchAccount(loginId);
      if (data.sessionId && typeof data.sessionId === 'string') {
        try {
          sessionStorage.setItem('notouch_deriv_session', data.sessionId);
        } catch {}
        setSessionId(data.sessionId);
      }
      setDerivStatus(snap.status);
      setOpenContracts(snap.openContracts);
      setRecentTransactions(snap.recentTransactions);
      await syncBridgeToServer(data.sessionId || sessionId, snap);
      return;
    }

    if (data.sessionId && typeof data.sessionId === 'string') {
      try {
        sessionStorage.setItem('notouch_deriv_session', data.sessionId);
      } catch {}
      setSessionId(data.sessionId);
    }
    setDerivStatus(data.status);
    if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
    if (Array.isArray(data.recentTransactions)) setRecentTransactions(data.recentTransactions);
  };

  const handleSyncPositions = async () => {
    if (!sessionId) return;
    if (bridgeRef.current) {
      const contracts = await bridgeRef.current.syncOpenContracts();
      setOpenContracts(contracts);
      await syncBridgeToServer(sessionId, bridgeRef.current.getSnapshot());
      return;
    }
    const res = await fetch('/api/deriv/positions/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionId}` },
    });
    if (res.ok) {
      const data = await res.json();
      if (data.status) setDerivStatus(data.status);
      if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
      if (Array.isArray(data.recentTransactions)) setRecentTransactions(data.recentTransactions);
    }
  };

  const handleBuyProposal = async (proposalId: string, maxPrice: number) => {
    if (!sessionId) throw new Error('Sign in with Deriv before buying contracts.');
    if (bridgeRef.current) {
      const snap = await bridgeRef.current.buyNotouch(proposalId, maxPrice);
      setDerivStatus(snap.status);
      setOpenContracts(snap.openContracts);
      setRecentTransactions(snap.recentTransactions);
      await syncBridgeToServer(sessionId, snap);
      return;
    }
    const res = await fetch('/api/deriv/notouch/buy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionId}`,
      },
      body: JSON.stringify({ proposalId, maxPrice }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Deriv buy execution failed.');
    if (data.status) setDerivStatus(data.status);
    if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
  };

  const handleSellEarly = async (contractId: number) => {
    if (!sessionId) return;
    if (bridgeRef.current) {
      const snap = await bridgeRef.current.sellEarly(contractId, 0);
      setDerivStatus(snap.status);
      setOpenContracts(snap.openContracts);
      setRecentTransactions(snap.recentTransactions);
      await syncBridgeToServer(sessionId, snap);
      return;
    }
    const res = await fetch('/api/deriv/notouch/sell', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionId}`,
      },
      body: JSON.stringify({ contractId, minPrice: 0 }),
    });
    const data = await res.json();
    if (!res.ok) {
      setOauthError(data.error || 'Early sell failed.');
      return;
    }
    if (data.status) setDerivStatus(data.status);
    if (Array.isArray(data.openContracts)) setOpenContracts(data.openContracts);
  };

  const handleLogout = async () => {
    clearOAuthWatchers();
    setConnectingOAuth(false);
    if (bridgeRef.current) {
      bridgeRef.current.close();
      bridgeRef.current = null;
    }
    if (sessionId) {
      await fetch('/api/deriv/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionId}` },
      }).catch(() => {});
    }
    try {
      sessionStorage.removeItem('notouch_deriv_session');
    } catch {}
    setSessionId(null);
    setDerivStatus(null);
    setOpenContracts([]);
    setRecentTransactions([]);
  };

  const handleVerifyBrain = async () => {
    setBrainVerifying(true);
    setBrainVerifyOutput(null);
    try {
      const res = await fetch('/api/brain/verify', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setBrainVerifyOutput(`Error: ${data.error}`);
      } else if (Array.isArray(data.providers) && data.providers.length > 1) {
        const summary = data.providers
          .map((p: { targetProvider: string; ok: boolean; model?: string; latencyMs?: number; error?: string }) =>
            p.ok
              ? `${p.targetProvider} (${p.model}, ${p.latencyMs}ms): OK`
              : `${p.targetProvider}: FAILED (${p.error || 'error'})`,
          )
          .join(' | ');
        setBrainVerifyOutput(summary);
      } else {
        setBrainVerifyOutput(
          `${data.provider} (${data.model}, slot #${data.keySlot}, ${data.latencyMs}ms): ${JSON.stringify(data.data)}`,
        );
      }
      void fetchBrainStatus();
    } catch (err) {
      setBrainVerifyOutput(err instanceof Error ? err.message : 'Verification request failed.');
    } finally {
      setBrainVerifying(false);
    }
  };

  return (
    <div id="top" className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        authorized={Boolean(derivStatus?.authorized)}
        activeLoginId={derivStatus?.activeLoginId ?? null}
        onPrimaryAction={() => {
          if (derivStatus?.authorized) {
            setActiveTab('workspace');
          } else if (connectingOAuth) {
            handleCancelOAuth();
          } else {
            void handleStartOAuth();
          }
        }}
        connectingOAuth={connectingOAuth}
      />

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-8">
        {activeTab === 'workspace' && (
          <OAuthWorkspace
            sessionId={sessionId}
            status={derivStatus}
            openContracts={openContracts}
            recentTransactions={recentTransactions}
            brainStatus={brainStatus}
            redirectUri={redirectUri}
            appId={appId}
            patAppId={patAppId}
            oauthError={oauthError}
            connectingOAuth={connectingOAuth}
            onStartOAuth={handleStartOAuth}
            onCancelOAuth={handleCancelOAuth}
            onSubmitFallback={handleSubmitFallback}
            onSwitchAccount={handleSwitchAccount}
            onSyncPositions={handleSyncPositions}
            onSellEarly={handleSellEarly}
            onLogout={handleLogout}
            onVerifyBrain={handleVerifyBrain}
            brainVerifyOutput={brainVerifyOutput}
            brainVerifying={brainVerifying}
          />
        )}

        {activeTab === 'scanner' && (
          <NotouchScannerPanel
            sessionId={sessionId}
            authorized={Boolean(derivStatus?.authorized)}
            appId={appId}
            browserBridge={bridgeRef.current}
            onBuyProposal={handleBuyProposal}
          />
        )}

        {activeTab === 'matrix' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-6 py-3.5">
              <div className="text-xs text-slate-600">
                Inspect live 8D Config Matrix tensor & persisted shadow replay or switch to the 7-Method Learning Council & 4-Phase Roadmap.
              </div>
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setMatrixSubView('matrix')}
                  className={`rounded-md px-3 py-1.5 font-medium whitespace-nowrap ${
                    matrixSubView === 'matrix' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  8D Matrix & Replay
                </button>
                <button
                  type="button"
                  onClick={() => setMatrixSubView('blueprint')}
                  className={`rounded-md px-3 py-1.5 font-medium whitespace-nowrap ${
                    matrixSubView === 'blueprint' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Council & Roadmap
                </button>
              </div>
            </div>
            {matrixSubView === 'matrix' ? (
              <Phase2MatrixPanel />
            ) : (
              <LearningBlueprintPanel defaultMode="council" />
            )}
          </div>
        )}

        {activeTab === 'agents' && (
          <Phase3AgentsPanel
            sessionId={sessionId}
            authorized={Boolean(derivStatus?.authorized)}
          />
        )}

        {activeTab === 'warroom' && (
          <Phase4WarRoomPanel
            sessionId={sessionId}
            authorized={Boolean(derivStatus?.authorized)}
          />
        )}
      </main>
    </div>
  );
}
