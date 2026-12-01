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
    const {
      imageBase64,
      mimeType,
      category,
      productName,
      overlayHeadline,
      overlaySubcopy,
      overlayBadgeText,
      answers,
      selectedCaptionBody,
      hashtagStrategy,
    } = parseBody<{
      imageBase64?: string;
      mimeType?: string;
      category?: string;
      productName?: string;
      overlayHeadline?: string;
      overlaySubcopy?: string;
      overlayBadgeText?: string;
      answers?: Array<{ question: string; answer: string }>;
      selectedCaptionBody?: string;
      hashtagStrategy?: string;
    }>(req.body);

    const ai = getAiClient();

    const categoryLabel =
      category === 'apparel'
        ? '아웃도어 의류'
        : category === 'footwear'
          ? '등산화 · 신발'
          : '등산 장비 · 용품';

    const answerLines = (answers ?? [])
      .filter((a) => a.answer && a.answer.trim().length > 0)
      .map((a) => `- ${a.question}: ${a.answer}`)
      .join('\n');

    const strategyGuide =
      hashtagStrategy === 'local'
        ? '김포시(김포한강신도시, 구래동, 장기동, 운양동, 풍무동, 사우동) 및 근교 산행(문수산, 계양산, 강화 마니산) 고객의 매장 방문 유입용 지역 해시태그 비중을 높여주세요.'
        : hashtagStrategy === 'search'
          ? '실제 인스타그램에서 제품명, 기능성 소재(고어텍스, 비브람 등), 등산 장비 검색 시 상위 노출에 유리한 구체적 제품/스펙 해시태그 비중을 높여주세요.'
          : '밀레김포모아점 지역 유입 태그 + 브랜드/제품 핵심 태그 + 아웃도어 라이프스타일 태그를 균형 있게 구성해 주세요.';

    const promptText = [
      '당신은 "밀레김포모아점" 인스타그램 마케팅 해시태그 전략가입니다.',
      '지금까지 편집한 사진, 이미지 위 문구, 품목 질문 답변, 완성된 본문 내용을 종합하여 인스타그램에 바로 복사해 붙여넣을 최적의 해시태그 세트를 생성해 주세요.',
      '',
      `[품목] ${categoryLabel}`,
      productName ? `[제품명] ${productName}` : '',
      overlayHeadline ? `[이미지 헤드라인] ${overlayHeadline}` : '',
      overlaySubcopy ? `[이미지 보조문구] ${overlaySubcopy}` : '',
      overlayBadgeText ? `[이미지 강조태그] ${overlayBadgeText}` : '',
      answerLines ? `[질문 답변]\n${answerLines}` : '',
      selectedCaptionBody ? `[작성된 인스타 본문]\n${selectedCaptionBody}` : '',
      `[해시태그 전략] ${strategyGuide}`,
      '',
      '규칙:',
      '- 모든 해시태그는 반드시 #으로 시작하고 띄어쓰기 없이 작성하세요 (예: #밀레김포모아점).',
      '- 중복 태그 없이 3개 그룹으로 나누어 생성하세요:',
      '  1. storeAndLocal (5~6개): #밀레김포모아점 필수 포함, 김포·근교 아웃도어 매장 방문 유입 태그',
      '  2. brandAndProduct (6~7개): #밀레 필수 포함, 사진 속 제품 특징/소재/기능 관련 검색 태그',
      '  3. activityAndSeason (6~7개): 산행, 계절, 아웃도어 코디·커뮤니티 유입 태그',
      '- tip: 생성된 해시태그 조합이 왜 효과적인지 1문장 한국어 조언',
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
        storeAndLocal: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        brandAndProduct: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        activityAndSeason: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        tip: { type: Type.STRING },
      },
      required: ['storeAndLocal', 'brandAndProduct', 'activityAndSeason', 'tip'],
    };

    // thinkingConfig는 첫 모델(gemini-3.8-flash)에만 넣습니다. 이 모델은 low/medium/high를
    // 지원하지만 기본값이 medium이라 처리 시간이 길어집니다. 폴백 모델은 thinking level
    // 지원이 달라질 수 있으므로 baseConfig만으로 호출합니다.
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
          contents: { parts },
          config: i === 0 ? primaryConfig : baseConfig,
        });
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (!shouldFallbackModel(err)) throw err;
        console.warn(`[generate-hashtags] ${model} 호출 실패, 다음 모델로 폴백합니다:`,
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
        );
      }
    }

    if (!response) {
      throw lastErr ?? new Error('해시태그 생성 모델 호출에 모두 실패했습니다.');
    }

    const parsed = JSON.parse(stripJsonFences(response.text ?? '{}'));
    res.status(200).json(parsed);
  } catch (err) {
    const info = extractErrorDetails(err);
    res.status(info.status).json({ error: info.message, code: info.code });
  }
}
