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
    const { imageBase64, mimeType, category, productName, answers, extraNotes, tone } =
      parseBody<{
        imageBase64?: string;
        mimeType?: string;
        category?: string;
        productName?: string;
        answers?: Array<{ question: string; answer: string }>;
        extraNotes?: string;
        tone?: string;
      }>(req.body);

    const ai = getAiClient();

    const categoryLabel =
      category === 'apparel'
        ? '아웃도어 의류 (자켓·다운·플리스·팬츠 등)'
        : category === 'footwear'
          ? '등산화 · 트레킹화 · 아웃도어 신발'
          : '등산 장비 · 배낭 · 스틱 · 아웃도어 용품';

    const answerSummary = (answers ?? [])
      .filter((a) => a.answer && a.answer.trim().length > 0)
      .map((a) => `- ${a.question}: ${a.answer}`)
      .join('\n');

    const promptText = [
      '당신은 아웃도어 전문 매장 "밀레김포모아점"의 인스타그램 마케팅 전담 에디터입니다.',
      '매장 직원이 선택한 제품 품목과 질문 답변을 바탕으로, 고객의 발길을 사로잡는 인스타그램 홍보 문구와 이미지용 타이틀을 작성해 주세요.',
      imageBase64 ? '첨부된 제품 사진의 색상, 디자인, 소재감도 자연스럽게 문구에 녹여주세요.' : '',
      '',
      `[매장명] 밀레김포모아점`,
      `[품목 분류] ${categoryLabel}`,
      productName ? `[제품명/모델] ${productName}` : '',
      tone ? `[원하는 분위기/톤] ${tone}` : '',
      answerSummary ? `[강조 포인트 질문 답변]\n${answerSummary}` : '',
      extraNotes ? `[추가 전달 사항 (가격/이벤트/매장안내)]\n${extraNotes}` : '',
      '',
      '작성 지침:',
      '1. overlaySuggestions: 이미지 카드 위에 얹을 수 있는 간결한 헤드라인(15자 이내)과 서브카피(24자 이내) 조합 3가지',
      '2. captions: 바로 복사해서 인스타그램에 올릴 수 있는 본문 3가지 스타일',
      '   - 첫 번째: "감성 아웃도어형" (계절감, 산행의 설렘, 라이프스타일 공감)',
      '   - 두 번째: "기능·스펙 강조형" (원단, 접지력, 내구성 등 제품 강점 중심)',
      '   - 세 번째: "매장 방문·혜택 유도형" (밀레김포모아점 직접 착용/피팅/상담 권유, 친근한 매장 소식)',
      '   * 각 본문은 가독성 좋은 줄바꿈과 적절한 아웃도어 이모지를 사용하고, 과장되지 않으면서 신뢰감 있는 한국어 매장 톤으로 작성하세요.',
      '3. hashtags: #밀레김포모아점 #김포아웃도어 #밀레 등을 포함하여 검색 유입에 유리한 한국어 해시태그 15개 (각 항목은 #으로 시작)',
      '4. postingTip: 이 제품을 인스타그램에 올릴 때 매장 상담·방문 전환율을 높이는 실전 팁 1문장',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    if (imageBase64 && mimeType) {
      parts.push({
        inlineData: {
          mimeType,
          data: imageBase64,
        },
      });
    }
    parts.push({ text: promptText });

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        overlaySuggestions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              headline: { type: Type.STRING },
              subcopy: { type: Type.STRING },
            },
            required: ['headline', 'subcopy'],
          },
        },
        captions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              style: { type: Type.STRING },
              title: { type: Type.STRING },
              body: { type: Type.STRING },
              cta: { type: Type.STRING },
            },
            required: ['style', 'title', 'body', 'cta'],
          },
        },
        hashtags: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        postingTip: { type: Type.STRING },
      },
      required: ['overlaySuggestions', 'captions', 'hashtags', 'postingTip'],
    };

    // thinkingConfig는 첫 모델(gemini-3.8-flash)에만 넣습니다. 이 모델은 low/medium/high를
    // 지원하지만 기본값이 medium이라 처리 시간이 길어집니다. 폴백 모델은 thinking level
    // 지원이 달라질 수 있으므로 baseConfig만으로 호출합니다.
    const baseConfig = {
      responseMimeType: 'application/json' as const,
      responseSchema,
    };
    const primaryConfig = { ...baseConfig, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };

    const { data, model } = await generateJsonWithFallback(
      ai,
      { parts },
      baseConfig,
      primaryConfig,
      '지금 구글 AI 서버에 요청이 몰려서 홍보 문구를 만들지 못했어요. 1~2분 뒤에 다시 눌러 주세요. (자동 재시도와 예비 AI 모델까지 모두 응답이 없었습니다.)',
    );

    res.setHeader?.('X-Gemini-Model', model);
    res.status(200).json(data);
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
