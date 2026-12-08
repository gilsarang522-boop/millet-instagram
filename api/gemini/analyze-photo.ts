import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

interface VercelRequestLike {
  method?: string;
  body?: unknown;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  json: (data: unknown) => void;
  setHeader?: (name: string, value: string) => void;
}

function parseBody<T>(body: unknown): T {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as T;
    } catch {
      return {} as T;
    }
  }
  return (body ?? {}) as T;
}

function stripJsonFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim().replace(/^['"]|['"]$/g, '');
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY 환경 변수가 설정되어 있지 않습니다. Vercel 프로젝트 설정에서 GEMINI_API_KEY를 추가한 뒤 Redeploy 해주세요.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sanitizeErrorSnippet(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function extractErrorDetails(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof AiBusyError) {
    return { status: 503, code: 'AI_BUSY', message: err.message };
  }

  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  const detail = sanitizeErrorSnippet(raw);

  if (
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('quota') ||
    lower.includes('billing') ||
    lower.includes('paid')
  ) {
    return {
      status: 402,
      code: 'PAID_KEY_REQUIRED',
      message: `API 사용량 한도 또는 결제 설정 확인이 필요합니다. (${detail})`,
    };
  }

  if (lower.includes('permission_denied') || lower.includes('403') || lower.includes('api_key_invalid')) {
    return {
      status: 403,
      code: 'API_KEY_ERROR',
      message: `API 키가 유효하지 않거나 권한이 없습니다. Vercel 환경 변수(GEMINI_API_KEY)를 다시 확인한 뒤 Redeploy 해주세요. (${detail})`,
    };
  }

  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('overload') || lower.includes('high demand')) {
    return { status: 503, code: 'AI_BUSY', message: BUSY_NOTICE };
  }

  if (detail && !detail.startsWith('{')) {
    return { status: 500, code: 'AI_REQUEST_FAILED', message: detail };
  }

  return {
    status: 500,
    code: 'AI_REQUEST_FAILED',
    message: 'AI 응답을 받는 중 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.',
  };
}

// ── Gemini 호출 공통 처리 ──────────────────────────────────────────────
// 1) 503 UNAVAILABLE·과부하·일시적 네트워크 오류가 나면 1.2초, 3초 기다렸다가 같은 모델로 다시 시도합니다.
// 2) 그래도 안 되면 예비 모델로 자동 전환합니다. (지금 실제로 서비스 중인 모델만 사용)
// 3) 모든 재시도와 예비 모델이 실패해야만, 원시 JSON 대신 읽기 쉬운 한국어 안내를 돌려줍니다.
const MODEL_CHAIN = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen'];

// 같은 모델을 다시 시도하기까지 기다리는 시간 (1.2초 → 3초)
const RETRY_DELAYS_MS = [1200, 3000];
// 한 번의 호출이 이 시간을 넘으면 실패로 보고 다음 시도로 넘어갑니다.
const ATTEMPT_TIMEOUT_MS = 28000;
// Vercel 함수 제한(60초)을 넘기지 않도록 재시도에 쓰는 전체 시간 예산.
const TOTAL_BUDGET_MS = 45000;

// 모델이 없거나 종료된 경우(404) — 재시도하지 않고 바로 다음 예비 모델로 넘어갑니다.
const DEAD_MODEL_HINTS = ['not_found', '404', 'not supported', 'unsupported', 'does not exist', 'model_not_found'];
// 다시 시도해도 결과가 같은 오류 — 즉시 중단합니다.
const FATAL_HINTS = ['api_key_invalid', 'api key not valid', 'reported as leaked', 'permission_denied', 'unauthenticated', 'api key expired'];
// 사용량 한도·결제 문제 — 기다려도 풀리지 않으므로 바로 다음 예비 모델로 넘어갑니다.
const QUOTA_HINTS = ['resource_exhausted', 'quota', 'billing', 'requires a paid', 'paid key required'];
// 잠시 뒤 다시 시도하면 풀릴 수 있는 오류 — 503 UNAVAILABLE, 과부하, 레이트리밋, 네트워크.
const BUSY_HINTS = [
  '503',
  'unavailable',
  'high demand',
  'spike',
  'overloaded',
  'overload',
  '429',
  'resource_exhausted',
  'rate limit',
  '500',
  'internal',
  'deadline_exceeded',
  'deadline exceeded',
  'timeout',
  'timed out',
  'econnreset',
  'econnrefused',
  'fetch failed',
  'socket hang up',
  'network',
  'enotfound',
];

type FailureKind = 'fatal' | 'dead' | 'quota' | 'busy' | 'other';

function classifyFailure(err: unknown): FailureKind {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (FATAL_HINTS.some((hint) => lower.includes(hint))) return 'fatal';
  if (DEAD_MODEL_HINTS.some((hint) => lower.includes(hint))) return 'dead';
  if (QUOTA_HINTS.some((hint) => lower.includes(hint))) return 'quota';
  if (BUSY_HINTS.some((hint) => lower.includes(hint))) return 'busy';
  return 'other';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`deadline_exceeded: ${ms}ms 안에 응답이 없습니다.`)), ms);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

class AiBusyError extends Error {
  readonly code = 'AI_BUSY';
  constructor(message: string) {
    super(message);
    this.name = 'AiBusyError';
  }
}

const BUSY_NOTICE =
  '지금 구글 AI 서버에 요청이 몰려서 답을 받지 못했어요. 1~2분 뒤에 버튼을 다시 한 번 눌러 주세요. (자동 재시도와 예비 AI 모델까지 모두 응답이 없었습니다.)';

function parseModelJson(raw: string | undefined): Record<string, unknown> | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const cleaned = stripJsonFences(text);
  const candidates = [cleaned];
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // 다음 후보로 넘어갑니다.
    }
  }
  return null;
}

async function generateJsonWithFallback(
  ai: GoogleGenAI,
  contents: any,
  baseConfig: any,
  primaryConfig: any,
  failureMessage: string = BUSY_NOTICE,
): Promise<{ data: Record<string, unknown>; model: string }> {
  const startedAt = Date.now();
  let lastErr: any = null;

  for (let i = 0; i < MODEL_CHAIN.length; i += 1) {
    const model = MODEL_CHAIN[i];
    const config = i === 0 ? primaryConfig : baseConfig;

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 2500) break;

      try {
        const request: any = ai.models.generateContent({ model, contents, config });
        const response: any = await withTimeout<any>(request, Math.min(ATTEMPT_TIMEOUT_MS, remaining));
        const data = parseModelJson(response?.text);
        if (data) {
          if (i > 0 || attempt > 0) {
            console.warn(`[gemini] ${model}로 응답했습니다 (시도 ${attempt + 1}회, 모델 순번 ${i + 1}).`);
          }
          return { data, model };
        }
        lastErr = new Error('모델 응답을 해석하지 못했습니다.');
        console.warn(`[gemini] ${model} 응답을 해석하지 못해 다음 시도로 넘어갑니다.`);
      } catch (err) {
        lastErr = err;
        const kind = classifyFailure(err);
        console.warn(
          `[gemini] ${model} ${attempt + 1}차 시도 실패(${kind}):`,
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
        );
        if (kind === 'fatal') throw err;
        if (kind === 'dead' || kind === 'quota') break;
      }

      if (attempt === RETRY_DELAYS_MS.length) break;
      const wait = RETRY_DELAYS_MS[attempt];
      if (Date.now() - startedAt + wait + 2500 > TOTAL_BUDGET_MS) break;
      await sleep(wait);
    }
  }

  const lastLower = (lastErr instanceof Error ? lastErr.message : String(lastErr ?? '')).toLowerCase();
  // 사용량 한도·결제 문제는 그대로 알려 주는 편이 낫습니다.
  if (lastLower.includes('resource_exhausted') || lastLower.includes('429') || lastLower.includes('quota')) {
    throw lastErr;
  }
  throw new AiBusyError(failureMessage);
}

export default async function handler(req: VercelRequestLike, res: VercelResponseLike) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const { imageBase64, mimeType, categoryHint } = parseBody<{
      imageBase64?: string;
      mimeType?: string;
      categoryHint?: string;
    }>(req.body);

    if (!imageBase64 || !mimeType) {
      res.status(400).json({ error: '분석할 사진 데이터가 필요합니다.' });
      return;
    }

    const ai = getAiClient();
    const promptText = [
      '당신은 대한민국 김포시 아웃도어 전문 매장 "밀레김포모아점"의 비주얼 머천다이저이자 인스타그램 사진 보정 전문가입니다.',
      '직원이 매장에서 스마트폰으로 찍은 아웃도어 제품 사진을 분석하여, 촬영 실력이 다소 부족하더라도 인스타그램 피드에서 돋보이도록 보정값과 이미지 내 짧은 타이틀 문구를 추천해 주세요.',
      categoryHint ? `참고 품목 힌트: ${categoryHint}` : '',
      '',
      '다음 기준을 지켜 JSON으로만 응답하세요:',
      '- detectedCategory: 의류면 "apparel", 신발/등산화면 "footwear", 배낭/스틱/모자/용품이면 "gear"',
      '- detectedProduct: 사진 속 제품 특징을 담은 짧은 한국어 제품명 (예: "고어텍스 방수 하드쉘 자켓", "비브람창 미드컷 등산화")',
      '- recommendedPreset: "clean-store" | "alpine-crisp" | "trail-warm" | "studio-deep" | "outdoor-film" 중 가장 잘 어울리는 1개',
      '- suggestedAdjustments: 매장 실내 형광등/어두운 그림자를 보정하고 제품 색감을 살리는 수치',
      '  * brightness (-25 ~ 35): 어두운 사진이면 +10~+25 추천',
      '  * contrast (-15 ~ 35): 흐릿한 매장 사진이면 +8~+22 추천',
      '  * saturation (-15 ~ 30): 원단 컬러가 죽어있으면 +6~+18 추천',
      '  * warmth (-25 ~ 25): 누런 조명이면 -5~-15, 차갑거나 칙칙하면 +5~+15 추천',
      '  * sharpness (0 ~ 50): 제품 질감을 살리도록 12~30 추천',
      '  * vignette (0 ~ 45): 주변 배경 산만함을 줄이고 제품에 시선이 모이도록 15~32 추천',
      '- retouchReason: 어떤 조명/구도 아쉬움을 어떻게 보정했는지 매장 직원에게 친절히 설명하는 1~2문장 한국어',
      '- suggestedHeadline: 인스타그램 사진 위에 올릴 강렬하고 간결한 한국어 헤드라인 (공백 포함 16자 이내)',
      '- suggestedSubcopy: 헤드라인 아래에 들어갈 짧은 보조 문구 (공백 포함 24자 이내, 예: "밀레김포모아점 신상 입고 · 방수 투습")',
    ]
      .filter(Boolean)
      .join('\n');

    const contents = {
      parts: [
        {
          inlineData: {
            mimeType,
            data: imageBase64,
          },
        },
        { text: promptText },
      ],
    };

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        detectedCategory: { type: Type.STRING },
        detectedProduct: { type: Type.STRING },
        recommendedPreset: { type: Type.STRING },
        suggestedAdjustments: {
          type: Type.OBJECT,
          properties: {
            brightness: { type: Type.NUMBER },
            contrast: { type: Type.NUMBER },
            saturation: { type: Type.NUMBER },
            warmth: { type: Type.NUMBER },
            sharpness: { type: Type.NUMBER },
            vignette: { type: Type.NUMBER },
          },
          required: ['brightness', 'contrast', 'saturation', 'warmth', 'sharpness', 'vignette'],
        },
        retouchReason: { type: Type.STRING },
        suggestedHeadline: { type: Type.STRING },
        suggestedSubcopy: { type: Type.STRING },
      },
      required: [
        'detectedCategory',
        'detectedProduct',
        'recommendedPreset',
        'suggestedAdjustments',
        'retouchReason',
        'suggestedHeadline',
        'suggestedSubcopy',
      ],
    };

    // thinkingConfig는 첫 모델(gemini-3.8-flash)에만 넣습니다. 이 모델은 low/medium/high를
    // 지원하지만 기본값이 medium이라 사진 분석이 60초 함수 제한에 닿을 만큼 느려집니다.
    // 폴백 모델은 thinking level 지원이 달라질 수 있으므로 baseConfig만으로 호출합니다.
    const baseConfig = {
      responseMimeType: 'application/json' as const,
      responseSchema,
    };
    const primaryConfig = { ...baseConfig, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };

    const { data, model } = await generateJsonWithFallback(
      ai,
      contents,
      baseConfig,
      primaryConfig,
      '지금 구글 AI 서버에 요청이 몰려서 사진 분석을 마치지 못했어요. 1~2분 뒤에 다시 눌러 주세요. (자동 재시도와 예비 AI 모델까지 모두 응답이 없었습니다.)',
    );

    res.setHeader?.('X-Gemini-Model', model);
    res.status(200).json(data);
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
