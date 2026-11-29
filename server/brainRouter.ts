import { GoogleGenAI, Type, type Schema } from '@google/genai';
import { appConfig } from './config.ts';

export type ProviderName = 'gemini' | 'groq' | 'nvidia_nim';

export interface KeySlotStatus {
  provider: ProviderName;
  slotIndex: number;
  maskedKey: string;
  cooldownUntil: number;
  totalCalls: number;
  totalErrors: number;
  lastError?: string;
}

export interface BrainCallRequest<T = unknown> {
  systemInstruction: string;
  prompt: string;
  tier?: 'primary' | 'fast';
  preferredProvider?: ProviderName;
  responseSchema?: Schema;
  validate?: (data: unknown) => data is T;
  seed?: number;
}

export interface BrainCallResult<T = unknown> {
  provider: ProviderName;
  model: string;
  keySlot: number;
  latencyMs: number;
  data: T;
  rawText: string;
}

interface InternalKeySlot {
  provider: ProviderName;
  slotIndex: number;
  apiKey: string;
  maskedKey: string;
  cooldownUntil: number;
  totalCalls: number;
  totalErrors: number;
  lastError?: string;
}

export function maskApiKey(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

export function extractJsonFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Model returned empty response text.');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fencedMatch?.[1]) {
      return JSON.parse(fencedMatch[1].trim());
    }
    const objStart = trimmed.indexOf('{');
    const arrStart = trimmed.indexOf('[');
    const start =
      objStart >= 0 && arrStart >= 0
        ? Math.min(objStart, arrStart)
        : Math.max(objStart, arrStart);
    if (start >= 0) {
      const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
      if (end > start) {
        return JSON.parse(trimmed.slice(start, end + 1));
      }
    }
    throw new Error('Unable to parse valid JSON from model response.');
  }
}

export function isRateLimitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  );
}

class AsyncSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export class CognitiveBrainRouter {
  private slots: InternalKeySlot[] = [];
  private roundRobinIndex: Record<ProviderName, number> = {
    gemini: 0,
    groq: 0,
    nvidia_nim: 0,
  };
  private readonly semaphore: AsyncSemaphore;
  private readonly cooldownMs: number;

  constructor(options?: {
    geminiKeys?: string[];
    groqKeys?: string[];
    nvidiaNimKeys?: string[];
    maxConcurrentCalls?: number;
    cooldownMs?: number;
  }) {
    const geminiKeys = options?.geminiKeys ?? appConfig.llm.geminiKeys;
    const groqKeys = options?.groqKeys ?? appConfig.llm.groqKeys;
    const nvidiaKeys = options?.nvidiaNimKeys ?? appConfig.llm.nvidiaNimKeys;
    this.cooldownMs = options?.cooldownMs ?? appConfig.llm.keyCooldownMs;
    this.semaphore = new AsyncSemaphore(options?.maxConcurrentCalls ?? appConfig.llm.maxConcurrentCalls);

    geminiKeys.forEach((k, idx) => this.addSlot('gemini', idx, k));
    groqKeys.forEach((k, idx) => this.addSlot('groq', idx, k));
    nvidiaKeys.forEach((k, idx) => this.addSlot('nvidia_nim', idx, k));
  }

  private addSlot(provider: ProviderName, slotIndex: number, apiKey: string): void {
    this.slots.push({
      provider,
      slotIndex,
      apiKey,
      maskedKey: maskApiKey(apiKey),
      cooldownUntil: 0,
      totalCalls: 0,
      totalErrors: 0,
    });
  }

  public getStatus(): {
    configuredProviders: ProviderName[];
    totalKeys: number;
    slots: KeySlotStatus[];
  } {
    const providers = Array.from(new Set(this.slots.map((s) => s.provider)));
    return {
      configuredProviders: providers,
      totalKeys: this.slots.length,
      slots: this.slots.map(({ apiKey: _secret, ...rest }) => rest),
    };
  }

  public pickNextAvailableSlot(provider: ProviderName, now = Date.now()): InternalKeySlot | null {
    const providerSlots = this.slots.filter((s) => s.provider === provider);
    if (providerSlots.length === 0) return null;

    const startIdx = this.roundRobinIndex[provider] % providerSlots.length;
    for (let offset = 0; offset < providerSlots.length; offset += 1) {
      const idx = (startIdx + offset) % providerSlots.length;
      const candidate = providerSlots[idx];
      if (candidate.cooldownUntil <= now) {
        this.roundRobinIndex[provider] = (idx + 1) % providerSlots.length;
        return candidate;
      }
    }
    return null;
  }

  public markSlotRateLimited(provider: ProviderName, slotIndex: number, errMessage: string, now = Date.now()): void {
    const slot = this.slots.find((s) => s.provider === provider && s.slotIndex === slotIndex);
    if (slot) {
      slot.cooldownUntil = now + this.cooldownMs;
      slot.totalErrors += 1;
      slot.lastError = errMessage;
    }
  }

  public async generateStructuredJson<T>(request: BrainCallRequest<T>): Promise<BrainCallResult<T>> {
    const release = await this.semaphore.acquire();
    try {
      const providerOrder: ProviderName[] = request.preferredProvider
        ? [
            request.preferredProvider,
            ...(['gemini', 'groq', 'nvidia_nim'] as ProviderName[]).filter(
              (p) => p !== request.preferredProvider,
            ),
          ]
        : ['gemini', 'groq', 'nvidia_nim'];

      let lastErr: Error | null = null;

      for (const provider of providerOrder) {
        const providerSlots = this.slots.filter((s) => s.provider === provider);
        if (providerSlots.length === 0) continue;

        for (let attempt = 0; attempt < providerSlots.length; attempt += 1) {
          const slot = this.pickNextAvailableSlot(provider);
          if (!slot) break;

          const start = performance.now();
          slot.totalCalls += 1;
          try {
            const { rawText, model } = await this.dispatchToProvider(provider, slot.apiKey, request);
            const parsed = extractJsonFromText(rawText);
            if (request.validate && !request.validate(parsed)) {
              throw new Error(`Structured JSON failed runtime schema validation for ${provider}/${model}.`);
            }
            return {
              provider,
              model,
              keySlot: slot.slotIndex,
              latencyMs: Math.round(performance.now() - start),
              data: parsed as T,
              rawText,
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            lastErr = err instanceof Error ? err : new Error(message);
            if (isRateLimitError(err)) {
              this.markSlotRateLimited(provider, slot.slotIndex, message);
            } else {
              slot.totalErrors += 1;
              slot.lastError = message;
            }
          }
        }
      }

      if (this.slots.length === 0) {
        throw new Error(
          'No LLM API keys configured on server. Set GEMINI_API_KEY (or GEMINI_API_KEYS / GROQ_API_KEYS / NVIDIA_NIM_API_KEYS) in server secrets.',
        );
      }
      throw lastErr || new Error('All configured LLM provider key slots failed or are in cooldown.');
    } finally {
      release();
    }
  }

  private async dispatchToProvider(
    provider: ProviderName,
    apiKey: string,
    request: BrainCallRequest,
  ): Promise<{ rawText: string; model: string }> {
    if (provider === 'gemini') {
      const model =
        request.tier === 'fast' ? appConfig.llm.fastGeminiModel : appConfig.llm.primaryGeminiModel;
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      const response = await ai.models.generateContent({
        model,
        contents: request.prompt,
        config: {
          systemInstruction: request.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: request.responseSchema,
          seed: request.seed,
        },
      });
      return { rawText: response.text || '', model };
    }

    const endpoint =
      provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://integrate.api.nvidia.com/v1/chat/completions';
    const candidateModels =
      provider === 'groq'
        ? Array.from(
            new Set([
              request.tier === 'fast' ? appConfig.llm.groqFastModel : appConfig.llm.groqModel,
              appConfig.llm.groqModel,
            ]),
          )
        : Array.from(
            new Set([
              appConfig.llm.nvidiaNimModel,
              'nvidia/nemotron-3.5-lightning-30b-a3b',
              'nvidia/nemotron-3-super-120b-a12b',
              'deepseek-ai/deepseek-v4.1-flash',
            ]),
          );

    const schemaHint = request.responseSchema
      ? `\nYou MUST return a single valid JSON object matching this exact schema (preserve exact property names): ${JSON.stringify(request.responseSchema)}`
      : '\nReturn a single valid JSON object only.';

    let lastModelErr: Error | null = null;
    for (const model of candidateModels) {
      const buildPayload = (includeResponseFormat: boolean) => ({
        model,
        messages: [
          { role: 'system', content: `${request.systemInstruction}${schemaHint}` },
          { role: 'user', content: request.prompt },
        ],
        ...(includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
        temperature: 0.1,
        max_tokens: 1024,
      });

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), appConfig.llm.requestTimeoutMs);
      try {
        let res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(buildPayload(true)),
          signal: controller.signal,
        });

        if (res.status === 400) {
          const firstErr = await res.text().catch(() => '');
          if (/response_format|json_object/i.test(firstErr)) {
            res = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
              },
              body: JSON.stringify(buildPayload(false)),
              signal: controller.signal,
            });
          } else {
            throw new Error(`${provider} HTTP 400: ${firstErr.slice(0, 220)}`);
          }
        }

        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          const err = new Error(`${provider} HTTP ${res.status}: ${bodyText.slice(0, 220)}`);
          if ((res.status === 404 || res.status === 410) && model !== candidateModels[candidateModels.length - 1]) {
            lastModelErr = err;
            continue;
          }
          throw err;
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
        };
        const rawText = (data.choices?.[0]?.message?.content || '').trim();
        return { rawText, model };
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastModelErr || new Error(`${provider}: all candidate models failed.`);
  }
}

export const AgentVoteSchema: Schema = {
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

export const brainRouter = new CognitiveBrainRouter();
