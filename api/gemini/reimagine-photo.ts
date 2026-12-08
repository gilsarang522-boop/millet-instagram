import { GoogleGenAI } from '@google/genai';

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
      message:
        'AI 배경 재촬영 모델은 결제가 연결된 유료 등급 API 키가 필요합니다. 기본 사진 자동 보정·필터·프레임 합성·인스타 문구·해시태그 생성은 결제 없이 바로 이용하실 수 있습니다.',
    };
  }

  if (lower.includes('permission_denied') || lower.includes('403') || lower.includes('api_key_invalid')) {
    return {
      status: 403,
      code: 'API_KEY_ERROR',
      message: `API 키가 유효하지 않거나 권한이 없습니다. Vercel 환경 변수(GEMINI_API_KEY)를 확인해 주세요. (${detail})`,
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
// 2) 그래도 안 되면 예비 모델로 자동 전환합니다. (지금 실제로 서비스 중인 이미지 모델만 사용)
// 3) 모든 재시도와 예비 모델이 실패해야만, 원시 JSON 대신 읽기 쉬운 한국어 안내를 돌려줍니다.
// gemini-2.5-flash-image는 2026-10-02에 종료됐으므로 목록에서 뺐습니다.
const IMAGE_MODEL_CHAIN = ['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image', 'gemini-nano-banana-2.1'];

// 같은 모델을 다시 시도하기까지 기다리는 시간 (1.2초 → 3초)
const RETRY_DELAYS_MS = [1200, 3000];
// 한 번의 호출이 이 시간을 넘으면 실패로 보고 다음 시도로 넘어갑니다.
const ATTEMPT_TIMEOUT_MS = 30000;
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

export default async function handler(req: VercelRequestLike, res: VercelResponseLike) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const { imageBase64, mimeType, sceneStyle, aspectRatio, customPrompt } = parseBody<{
      imageBase64?: string;
      mimeType?: string;
      sceneStyle?: string;
      aspectRatio?: string;
      customPrompt?: string;
    }>(req.body);

    if (!imageBase64 || !mimeType) {
      res.status(400).json({ error: '원본 사진이 필요합니다.' });
      return;
    }

    const scenePrompts: Record<string, string> = {
      'clean-studio':
        'Place the exact outdoor product from this photo in a bright minimalist commercial photography studio with a clean warm limestone pedestal, soft diffused side lighting, crisp shadows, no cluttered store background, 8k e-commerce lookbook quality. Keep the product color, logo, and details completely faithful.',
      'alpine-ridge':
        'Keep the exact outdoor product from this photo intact and place it naturally on a scenic rocky alpine mountain overlook with crisp morning sunlight, subtle distant peaks, shallow depth of field, high-end Millet outdoor campaign photography.',
      'forest-trail':
        'Keep the exact outdoor product from this photo completely faithful and restage it in a sunlit Korean mountain forest trail setting with natural wood and moss textures, warm golden hour sunlight filtering through trees, editorial outdoor photography.',
      'wooden-chalet':
        'Keep the exact outdoor product from this photo faithful and display it neatly in a warm architectural alpine wood and slate boutique showroom with soft museum-grade spotlighting and clean negative space.',
    };

    const chosenScene = scenePrompts[sceneStyle ?? 'clean-studio'] ?? scenePrompts['clean-studio'];
    const finalPrompt = [chosenScene, customPrompt ? `Additional direction: ${customPrompt}` : '']
      .filter(Boolean)
      .join(' ');

    const mappedRatio = aspectRatio === '4:5' ? '3:4' : aspectRatio === '9:16' ? '9:16' : '1:1';

    const ai = getAiClient();
    const imagePart = { inlineData: { mimeType, data: imageBase64 } };

    const callImageModel = (model: string, prompt: string, withImageConfig: boolean) => {
      if (withImageConfig) {
        return ai.models.generateContent({
          model,
          contents: {
            parts: [imagePart, { text: prompt }],
          },
          config: {
            imageConfig: {
              aspectRatio: mappedRatio,
            },
          },
        });
      }
      // imageConfig를 지원하지 않는 폴백 모델은 비율을 프롬프트로만 전달합니다.
      return ai.models.generateContent({
        model,
        contents: {
          parts: [imagePart, { text: prompt }],
        },
      });
    };

    let generatedDataUrl: string | null = null;
    let usedModel: string | null = null;
    const startedAt = Date.now();
    let lastErr: any = null;

    for (let i = 0; i < IMAGE_MODEL_CHAIN.length; i += 1) {
      const model = IMAGE_MODEL_CHAIN[i];
      // imageConfig는 첫 모델만 지원합니다.
      const supportsImageConfig = i === 0;
      const prompt = supportsImageConfig
        ? finalPrompt
        : `${finalPrompt} Output aspect ratio: ${aspectRatio ?? '1:1'}.`;

      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
        if (remaining < 2500) break;

        try {
          const request: any = callImageModel(model, prompt, supportsImageConfig);
          const response: any = await withTimeout<any>(request, Math.min(ATTEMPT_TIMEOUT_MS, remaining));
          for (const part of response?.candidates?.[0]?.content?.parts ?? []) {
            if (part?.inlineData?.data) {
              const outMime = part.inlineData.mimeType ?? 'image/png';
              generatedDataUrl = `data:${outMime};base64,${part.inlineData.data}`;
              usedModel = model;
              break;
            }
          }
          if (generatedDataUrl) break;
          lastErr = new Error('이미지 생성 결과가 비어 있습니다.');
          console.warn(`[reimagine-photo] ${model} ${attempt + 1}차 시도 결과가 비어 있습니다.`);
        } catch (err) {
          lastErr = err;
          const kind = classifyFailure(err);
          console.warn(
            `[reimagine-photo] ${model} ${attempt + 1}차 시도 실패(${kind}):`,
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

      if (generatedDataUrl) break;
    }

    if (!generatedDataUrl) {
      const lastLower = (lastErr instanceof Error ? lastErr.message : String(lastErr ?? '')).toLowerCase();
      // 사용량 한도·결제 문제는 그대로 알려 주는 편이 낫습니다.
      if (
        lastLower.includes('resource_exhausted') ||
        lastLower.includes('429') ||
        lastLower.includes('quota') ||
        lastLower.includes('billing') ||
        lastLower.includes('paid')
      ) {
        throw lastErr;
      }
      throw new AiBusyError(
        '지금 구글 AI 이미지 서버에 요청이 몰려서 배경 사진을 만들지 못했어요. 1~2분 뒤에 다시 눌러 주세요. (자동 재시도와 예비 AI 모델까지 모두 응답이 없었습니다.)',
      );
    }

    res.setHeader?.('X-Gemini-Model', usedModel ?? IMAGE_MODEL_CHAIN[0]);
    res.status(200).json({ imageDataUrl: generatedDataUrl });
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
