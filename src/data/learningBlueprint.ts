export interface LearningMethodSpec {
  id: string;
  name: string;
  category: string;
  formula: string;
  pros: string[];
  cons: string[];
  latencyImpact: string;
  sampleEfficiency: string;
  selectedInHybrid: boolean;
  roleInHybrid: string;
}

export interface PhaseRoadmapItem {
  phase: number;
  title: string;
  status: 'active' | 'planned';
  modules: string[];
  deliverables: string[];
}

export const SELF_LEARNING_METHODS: LearningMethodSpec[] = [
  {
    id: 'contextual-bandits',
    name: '1. Contextual Multi-Armed Bandits (Sliding-Window LinUCB / Thompson Sampling)',
    category: 'Online Exploration & Cell Selection',
    formula:
      'theta_a ~ N(mu_a, Sigma_a); select arm a* = argmax_a (x_t^T theta_a~), updating Sigma_a^-1 with exponential forgetting lambda in (0.95, 0.995)',
    pros: [
      'Balances exploration across Last-3-Minutes sub-windows (120-180s, 180-240s, 240-295s) and barrier offsets.',
      'Adapts to non-stationary volatility shifts via sliding-window covariance discounting.',
      'Conditions directly on Minute 0-2 reconnaissance features x_t.'
    ],
    cons: [
      'Linear payoff assumption misses sharp barrier boundary non-linearities unless features are engineered.',
      'Requires dense reward feedback to avoid cold-start over-exploration across 100+ matrix cells.'
    ],
    latencyImpact: '< 0.4ms per matrix evaluation (closed-form ridge updates)',
    sampleEfficiency: 'High when paired with counterfactual replay; slow if trained only on live executed trades.',
    selectedInHybrid: true,
    roleInHybrid: 'Primary Matrix Cell Selector & Exploration Scheduler'
  },
  {
    id: 'hierarchical-bayesian',
    name: '2. Hierarchical Bayesian Beta-Binomial & Dirichlet Survival Priors',
    category: 'Empirical Survival Estimation',
    formula:
      'p_c | alpha_c, beta_c ~ Beta(alpha_0 + S_c, beta_0 + F_c) with exponential decay gamma per (asset_class, offset_quartile, tau_bucket, vol_regime)',
    pros: [
      'Outputs calibrated posterior uncertainty (credible intervals) rather than brittle point estimates.',
      'Pools statistical strength from parent asset-class priors down to sparse barrier offsets.',
      'Directly feeds conservative lower-bound survival estimates into Fractional Kelly sizing.'
    ],
    cons: [
      'Discrete bucketing loses continuous precision near the edge of the 5-minute window.',
      'Does not model intra-window tick acceleration on its own.'
    ],
    latencyImpact: '< 0.1ms O(1) lookup and Beta update',
    sampleEfficiency: 'Very high; cold-starts gracefully from analytical FPT priors.',
    selectedInHybrid: true,
    roleInHybrid: 'Conservative Survival Prior & Kelly Credible-Interval Floor'
  },
  {
    id: 'counterfactual-shadow-replay',
    name: '3. Counterfactual Full-Matrix Shadow Replay Engine',
    category: 'Dense Off-Policy Supervision',
    formula:
      'For every closed M5 window W, evaluate I(max_{u in [t,T]} |S_u - B_{c}| > 0) and MAE(c) across all t in [120, 295] and all offsets B_c',
    pros: [
      'Multiplies learning signal by 100x-300x per 5-minute window (learns from rejected trades and alternative entry seconds).',
      'Eliminates survivorship bias by auditing skipped signals against actual barrier touches.',
      'Provides ground-truth Maximum Adverse Excursion (MAE) and optimal early-exit resale timestamps.'
    ],
    cons: [
      'Must model realistic Deriv ask/bid spread and proposal slippage so shadow EV is not inflated.',
      'Computes across hundreds of cells at window close (requires vectorized/typed loops).'
    ],
    latencyImpact: '0ms hot-path impact (runs asynchronously at t = 300s window close in ~15-40ms)',
    sampleEfficiency: 'Maximum possible: extracts full counterfactual tensor from every single M5 window.',
    selectedInHybrid: true,
    roleInHybrid: '100x Data Multiplier feeding Bandits, Priors, and Hazard Calibration'
  },
  {
    id: 'multiplicative-weights',
    name: '4. Dynamic Agent Credibility Meta-Learning (Discounted Exponential Hedge)',
    category: 'Swarm Governance & Vote Weighting',
    formula:
      'w_i^(k+1) = w_i^(k) * exp(-eta * Brier(p_i^(k), y^(k))) / Z_k, with floor w_min = 0.015 and separate entry vs exit track records',
    pros: [
      'Mathematically provable O(sqrt(T ln N)) regret bound relative to the best single agent.',
      'Automatically sidelines agents whose regime assumptions break down (e.g. mean-reversion agent in runaway trend).',
      'Keeps all 20 agents interpretable and accountable via real Brier/log-loss scorecards.'
    ],
    cons: [
      'If eta is too large, weights collapse prematurely onto 1-2 agents during lucky streaks.',
      'Requires proper scoring rules (Brier/log-loss) so agents cannot game votes with binary extremes.'
    ],
    latencyImpact: '< 0.05ms per window update',
    sampleEfficiency: 'Moderate-High when scored on every consensus debate (live + counterfactual consensus check).',
    selectedInHybrid: true,
    roleInHybrid: '20-Agent Consensus Weighting & Credibility Meta-Learner'
  },
  {
    id: 'episodic-rag-symbolic',
    name: '5. Episodic Vector-Memory RAG + Symbolic Veto Rule Extraction',
    category: 'Structural Failure Prevention',
    formula:
      'Sim(x_t, e_j) = cosine(phi(x_t), phi(e_j)); distill recurring loss clusters into symbolic guard predicates V_m(x_t) -> {VETO, ALLOW}',
    pros: [
      'Captures sharp tail-risk traps (e.g., round-number liquidity magnets, hour-boundary volatility spikes) missed by smooth statistical models.',
      'Produces human-readable post-mortem lessons broadcast directly to the 20 agents before the next window.',
      'Hard veto predicates prevent repeating identical blow-up setups.'
    ],
    cons: [
      'Overly aggressive veto rules can overfit single outlier losses and starve trade frequency.',
      'Requires periodic pruning/expiration when market microstructure evolves.'
    ],
    latencyImpact: '< 1.5ms for deterministic symbolic guards and top-K cosine similarity lookup',
    sampleEfficiency: 'Immediate 1-shot memory for catastrophic tail events.',
    selectedInHybrid: true,
    roleInHybrid: 'Agent 17/18 Post-Mortem Memory & Hard Tail-Risk Veto Shield'
  },
  {
    id: 'online-ftrl-hazard',
    name: '6. Online FTRL-Proximal Calibrated Logistic Hazard Regression',
    category: 'Continuous Probability Calibration',
    formula:
      'P_cal(NoTouch | x_t, B, tau) = sigmoid(w_0 + w_1 * logit(P_FPT) + w^T phi(x_t)), updated via FTRL-Proximal L1/L2 online gradient steps',
    pros: [
      'Directly bridges theoretical Brownian First-Passage Time math with real Deriv tick/jump-diffusion microstructure.',
      'L1/L2 proximal regularization zeroes out noisy features automatically.',
      'Produces strictly well-calibrated probabilities needed for accurate EV = P*Profit - (1-P)*Stake.'
    ],
    cons: [
      'Requires strictly ordered online updates and feature scaling to remain numerically stable.',
      'Less suited for discrete regime switching without interaction terms.'
    ],
    latencyImpact: '< 0.1ms per inference & update',
    sampleEfficiency: 'High; converges rapidly because logit(P_FPT) provides a strong physics-informed anchor.',
    selectedInHybrid: true,
    roleInHybrid: 'Physics-Anchored Survival Probability Calibrator'
  },
  {
    id: 'evolutionary-walk-forward',
    name: '7. Constrained Differential Evolution & Walk-Forward Cohort Optimizer',
    category: 'Slow-Loop Hyperparameter Evolution',
    formula:
      'theta* = argmax_theta Sharpe_OOS(theta) - penalty * MaxDrawdown(theta) across rolling 50-window walk-forward folds',
    pros: [
      'Optimizes non-differentiable thresholds (Min 0-2 sweep ratio, Agent 16 early-sell take-profit %, rescue barrier-distance trigger).',
      'Walk-forward gate prevents promotion of overfitted parameter mutations.'
    ],
    cons: [
      'Too slow and sample-hungry to serve as the primary per-window learner.',
      'Can destabilize live behavior if mutation bounds are not tightly constrained.'
    ],
    latencyImpact: '0ms online (runs offline every 25 windows in async worker)',
    sampleEfficiency: 'Low (needs 30-50 windows per cohort).',
    selectedInHybrid: true,
    roleInHybrid: 'Slow-Loop Threshold & Early-Exit Policy Optimizer (Walk-Forward Gated)'
  }
];

export const CHIMERA_HYBRID_SPEC = {
  codename: 'CHIMERA-NT (Counterfactual Hierarchical Meta-Calibrated Bandit)',
  thesis:
    'No single ML paradigm solves high-frequency Last-3-Minutes NOTOUCH trading alone: pure bandits starve on sparse live trades, pure Bayesian buckets miss continuous tick acceleration, and pure neural/logistic models lack hard tail-risk vetoes. CHIMERA-NT unifies all 7 layers into a two-speed closed loop.',
  fastLoop: [
    'Step 1 (Calibration): Compute analytical drift-adjusted First-Passage Time survival P_FPT, blend with Hierarchical Bayesian Beta prior floor, and pass through Online FTRL Hazard Calibration.',
    'Step 2 (Cell Selection): Contextual Thompson Sampling bandit scores every (symbol, duration, offset, sub-window) cell in the Last-3-Minutes Config Matrix.',
    'Step 3 (Safety & Governance): Episodic RAG + Symbolic Veto Predicates screen out known liquidity-magnet traps; 20 agents debate weighted by Discounted Hedge credibility weights.',
    'Step 4 (Active Execution & Rescue): Agent 16 monitors proposal_open_contract tick-by-tick and triggers Deriv sell API early exit if Theta resale profit target or velocity breach trigger fires.'
  ],
  slowAndCounterfactualLoop: [
    'At t = 300s window close, Counterfactual Full-Matrix Shadow Replay evaluates every second t in [120, 295] and every barrier offset against the recorded tick path.',
    'Agent 17 produces a structured tick-by-tick autopsy (MAE, best entry second, early-sell vs hold counterfactual) stored in
    Postgres.',
    'Agent 18 updates FTRL weights, Beta priors, LinUCB covariance matrices, Hedge agent weights, and symbolic veto rules before the next 5-minute Reconnaissance phase begins.',
    'Every 25 windows, Constrained Differential Evolution evaluates candidate Agent 16 exit thresholds on walk-forward OOS folds.'
  ]
};

export const PHASE_ROADMAP: PhaseRoadmapItem[] = [
  {
    phase: 1,
    title: 'Phase 1: Core Architecture, Deriv OAuth 2.0, WS Engine & Multi-Key Brain Router',
    status: 'active',
    modules: [
      'server/config.ts',
      'server/derivOauthAndWs.ts',
      'server/brainRouter.ts',
      'server.ts',
      'src/App.tsx'
    ],
    deliverables: [
      '7-Method Self-Learning Architecture Council & CHIMERA-NT Blueprint',
      'Official Deriv OAuth 2.0 flow (/auth/callback + multi-account URL/token fallback)',
      'Real (CR/MF) & Demo (VRTC) account switcher with live balance & transaction mirroring',
      'NOTOUCH contract scanner (active_symbols, contracts_for, concurrent proposals, buy, sell)',
      'Async multi-key Gemini/Groq/Nvidia brain router with rotation & JSON schema enforcement'
    ]
  },
  {
    phase: 2,
    title: 'Phase 2: 5-Min Window Chronometrist, Last-3-Min Matrix Tensor & Self-Learning Engine',
    status: 'active',
    modules: [
      'server/windowClockAndMatrix.ts',
      'server/dataCollector.ts',
      'server/selfLearningEngine.ts'
    ],
    deliverables: [
      'Exact 300s cycle controller (Min 0-2 Recon vs Min 2-5 Last-3-Minutes Sniper Gate)',
      '8-Dimensional Config Matrix Tensor across timing, duration, barrier, asset, EV, and exit rules',
      'Postgres persistence + full CHIMERA-NT Counterfactual Shadow Replay & FTRL/Bayesian/Hedge engine'
    ]
  },
  {
    phase: 3,
    title: 'Phase 3: The 20 Specialized NOTOUCH Quantitative Agents',
    status: 'active',
    modules: ['server/agentsNotouch.ts', 'src/components/Phase3AgentsPanel.tsx'],
    deliverables: [
      'All 20 specialized agent personas equipped with quantitative analytical tools',
      'Empirical sandbox back-verifier (Agent 14), Red-Team critic (Agent 13) & Liquidity Magnet veto (Agent 8)',
      'Agent 16 Live Contract Guardian early profit-lock & breach rescue evaluator + Supreme Consensus Arbiter'
    ]
  },
  {
    phase: 4,
    title: 'Phase 4: Live War Room Council, Agent 16 Early-Sell Guardian & Full Telemetry UI',
    status: 'active',
    modules: ['server/warRoomCouncil.ts', 'src/components/WarRoomHeatmap.tsx', 'src/components/Phase4WarRoomPanel.tsx'],
    deliverables: [
      'Real-time 20-agent debate loop & Supreme Consensus Arbiter execution gate over WebSockets',
      'Tick-by-tick Agent 16 Best-Way-Out active profit-lock & breach rescue sell loop',
      'Live Config Matrix Heatmap, War Room transcript stream & CHIMERA-NT evolution analytics'
    ]
  }
];
