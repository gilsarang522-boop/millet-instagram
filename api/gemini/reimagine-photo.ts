import { GoogleGenAI } from '@google/genai';

interface VercelRequestLike {
  method?: string;
  body?: unknown;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  json: (data: unknown) => void;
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

  return {
    status: 500,
    code: 'AI_REQUEST_FAILED',
    message: detail || '요청을 처리하는 중 문제가 발생했습니다.',
  };
}

// 이미지 모델이 혼잡(503)하거나 결과가 비어 있을 때도 사용자에게 500 에러가 그대로
// 노출되지 않도록, 같은 모델 1회 재시도 후 안정적인 이미지 모델로 폴백합니다.
const IMAGE_MODEL_CHAIN = ['gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'] as const;

const FALLBACK_ERROR_HINTS = [
  'not_found',
  '404',
  'permission_denied',
  '403',
  'not supported',
  'unsupported model',
  '503',
  'unavailable',
  'high demand',
  'overloaded',
  'overload',
  '500',
  'internal',
  'deadline_exceeded',
  'deadline exceeded',
  'timeout',
  'timed out',
  'econnreset',
  'fetch failed',
  'socket hang up',
];

function shouldFallbackModel(err: unknown): boolean {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('api key not valid') || lower.includes('reported as leaked')) {
    return false;
  }
  return FALLBACK_ERROR_HINTS.some((hint) => lower.includes(hint));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
    let lastErr: unknown;

    for (const model of IMAGE_MODEL_CHAIN) {
      const supportsImageConfig = model === IMAGE_MODEL_CHAIN[0];
      const prompt = supportsImageConfig
        ? finalPrompt
        : `${finalPrompt} Output aspect ratio: ${aspectRatio ?? '1:1'}.`;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const response = await callImageModel(model, prompt, supportsImageConfig);
          for (const part of response.candidates?.[0]?.content?.parts ?? []) {
            if (part.inlineData?.data) {
              const outMime = part.inlineData.mimeType ?? 'image/png';
              generatedDataUrl = `data:${outMime};base64,${part.inlineData.data}`;
              break;
            }
          }
          if (!generatedDataUrl) {
            lastErr = new Error('이미지 생성 결과가 비어 있습니다.');
          }
        } catch (err) {
          lastErr = err;
          if (!shouldFallbackModel(err)) throw err;
          console.warn(`[reimagine-photo] ${model} ${attempt}차 시도 실패:`,
            (err instanceof Error ? err.message : String(err)).slice(0, 200),
          );
        }

        if (generatedDataUrl) break;
        if (attempt === 1) await sleep(800);
      }

      if (generatedDataUrl) break;
    }

    if (!generatedDataUrl) {
      throw lastErr ?? new Error('이미지를 생성하지 못했습니다. 다시 시도해 주세요.');
    }

    res.status(200).json({ imageDataUrl: generatedDataUrl });
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
