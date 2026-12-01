import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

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

  return {
    status: 500,
    code: 'AI_REQUEST_FAILED',
    message: detail || '요청을 처리하는 중 문제가 발생했습니다.',
  };
}

// 모델을 아예 쓸 수 없을 때(404/403)뿐 아니라, 일시적인 서버 혼잡·과부하(503/500 등)일 때도
// 다음 모델로 넘어가야 500/503 에러가 그대로 사용자에게 노출되지 않습니다.
// 종료(shutdown)된 gemini-2.0-flash는 제거하고, 최신 안정 Flash 모델을 우선 시도합니다.
const MODEL_CHAIN = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'] as const;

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

    let response;
    let lastErr: unknown;
    for (let i = 0; i < MODEL_CHAIN.length; i += 1) {
      const model = MODEL_CHAIN[i];
      try {
        response = await ai.models.generateContent({
          model,
          contents,
          config: i === 0 ? primaryConfig : baseConfig,
        });
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (!shouldFallbackModel(err)) throw err;
        console.warn(`[analyze-photo] ${model} 호출 실패, 다음 모델로 폴백합니다:`,
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
        );
      }
    }

    if (!response) {
      throw lastErr ?? new Error('사진 분석 모델 호출에 모두 실패했습니다.');
    }

    const parsed = JSON.parse(stripJsonFences(response.text ?? '{}'));
    res.status(200).json(parsed);
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
