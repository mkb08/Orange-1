export type AccountType = 'real' | 'demo';

export interface DerivAccountSummary {
  loginId: string;
  currency: string;
  accountType: AccountType;
  isVirtual: boolean;
  balance?: number;
  landingCompany?: string;
}

export interface DerivStatusSnapshot {
  connected: boolean;
  connecting: boolean;
  authorized: boolean;
  connectionMode?: 'server_ws' | 'browser_bridge' | 'disconnected';
  wsFallbackRequired?: boolean;
  activeLoginId: string | null;
  activeAccountType: AccountType | null;
  activeCurrency: string | null;
  activeBalance: number | null;
  latencyMs: number | null;
  lastHeartbeatAt: number | null;
  reconnectAttempts: number;
  lastError: string | null;
  accounts: DerivAccountSummary[];
}

export interface DerivOpenContract {
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  bidPrice: number;
  payout: number;
  profit: number;
  profitPercentage: number;
  entrySpot: number;
  currentSpot: number;
  barrier: string;
  dateStart: number;
  dateExpiry: number;
  isSold: boolean;
  isValidToSell: boolean;
  status: string;
  longcode: string;
}

export interface DerivTransaction {
  transactionId: number;
  action: string;
  amount: number;
  balanceAfter: number;
  contractId?: number;
  symbol?: string;
  transactionTime: number;
  longcode?: string;
}

/** A NOTOUCH contract Deriv has already settled (profit_table row) — Deriv's authoritative closed-position record. */
export interface DerivClosedContract {
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  sellPrice: number;
  payout: number;
  profit: number;
  status: string;
  barrier: string;
  entrySpot: number;
  exitSpot: number;
  purchaseTime: number;
  sellTime: number;
  dateExpiry: number;
  longcode: string;
  shortcode: string;
}

export interface DerivSymbolItem {
  symbol: string;
  displayName: string;
  market: string;
  marketDisplayName: string;
  submarket: string;
  submarketDisplayName: string;
  pip: number;
  exchangeIsOpen: boolean;
}

export interface NotouchProposalItem {
  id: string;
  symbol: string;
  barrier: string;
  barrierPrice: number | null;
  duration: number;
  durationUnit: string;
  askPrice: number;
  payout: number;
  spot: number;
  netProfit: number;
  impliedNoTouchBreakEvenProb: number;
  impliedTouchBreakEvenProb: number;
  fptSurvivalProb: number;
  expectedValue: number;
  evRatio: number;
  yieldRatio: number;
  dateExpiry: number;
  longcode: string;
}

export interface BrainStatusSnapshot {
  configuredProviders: string[];
  totalKeys: number;
  slots: Array<{
    provider: string;
    slotIndex: number;
    maskedKey: string;
    cooldownUntil: number;
    totalCalls: number;
    totalErrors: number;
    lastError?: string;
  }>;
}
