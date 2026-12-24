export interface OpenAITTSVoice {
  id: string;
  name: string;
  description: string;
  gender: 'neutral' | 'female' | 'male';
}

export interface OpenAISpeechInput {
  apiKey: string;
  baseUrl?: string;
  text: string;
  model?: string;
  voice?: string;
  speed?: number;
  instructions?: string;
}

export const DEFAULT_OPENAI_TTS_MODEL = 'gpt-realtime-2.1-mini';

export const DEPRECATED_OPENAI_TTS_MODELS = ['gpt-4o-mini-tts', 'tts-1-hd', 'tts-1'] as const;

export const OPENAI_TTS_MODELS = [DEFAULT_OPENAI_TTS_MODEL, ...DEPRECATED_OPENAI_TTS_MODELS] as const;

const REALTIME_TTS_VOICES = new Set([
  'marin',
  'cedar',
  'coral',
  'shimmer',
  'alloy',
  'ash',
  'ballad',
  'echo',
  'sage',
  'verse',
]);

export const OPENAI_TTS_VOICES: OpenAITTSVoice[] = [
  { id: 'marin', name: 'Marin', description: 'Best quality OpenAI voice', gender: 'neutral' },
  { id: 'cedar', name: 'Cedar', description: 'Best quality OpenAI voice', gender: 'neutral' },
  { id: 'coral', name: 'Coral', description: 'Bright and expressive', gender: 'female' },
  { id: 'nova', name: 'Nova', description: 'Clear and energetic', gender: 'female' },
  { id: 'shimmer', name: 'Shimmer', description: 'Warm and polished', gender: 'female' },
  { id: 'alloy', name: 'Alloy', description: 'Balanced and neutral', gender: 'neutral' },
  { id: 'ash', name: 'Ash', description: 'Calm and natural', gender: 'neutral' },
  { id: 'ballad', name: 'Ballad', description: 'Soft narration style', gender: 'neutral' },
  { id: 'echo', name: 'Echo', description: 'Crisp male voice', gender: 'male' },
  { id: 'fable', name: 'Fable', description: 'Narrative voice', gender: 'neutral' },
  { id: 'onyx', name: 'Onyx', description: 'Deep male voice', gender: 'male' },
  { id: 'sage', name: 'Sage', description: 'Steady and conversational', gender: 'neutral' },
  { id: 'verse', name: 'Verse', description: 'Expressive narration', gender: 'neutral' },
];

export function normalizeOpenAIBaseUrl(baseUrl = 'https://api.openai.com/v1'): string {
  return baseUrl.trim().replace(/\/+$/, '') || 'https://api.openai.com/v1';
}

export function isOfficialOpenAIBaseUrl(baseUrl?: string): boolean {
  try {
    const url = new URL(normalizeOpenAIBaseUrl(baseUrl));
    return url.hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

export function isOpenAIRealtimeTTSModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('gpt-realtime');
}

export function isDeprecatedOpenAITTSModel(model: string): boolean {
  return (DEPRECATED_OPENAI_TTS_MODELS as readonly string[]).includes(model.trim());
}

export function resolveOpenAITTSVoice(voice: string, model: string): string {
  const normalized = voice.trim() || 'marin';
  if (isOpenAIRealtimeTTSModel(model) && !REALTIME_TTS_VOICES.has(normalized)) {
    return 'marin';
  }
  return normalized;
}

function buildRealtimeUrl(baseUrl: string, model: string): string {
  const normalized = normalizeOpenAIBaseUrl(baseUrl);
  const url = new URL(`${normalized}/realtime`);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('model', model);
  return url.toString();
}

export function pcm16ToWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

function formatOpenAIError(status: number, fallback: string, body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) {
    const error = (body as { error?: { message?: string } | string }).error;
    if (typeof error === 'string') return `${fallback} (${status}): ${error}`;
    if (error?.message) return `${fallback} (${status}): ${error.message}`;
  }
  return `${fallback} (${status}).`;
}

async function synthesizeOpenAIRealtimeSpeech({
  apiKey,
  baseUrl,
  text,
  model,
  voice,
  speed,
  instructions,
}: Required<Pick<OpenAISpeechInput, 'apiKey' | 'text' | 'model' | 'voice' | 'speed'>> &
  Pick<OpenAISpeechInput, 'baseUrl' | 'instructions'>): Promise<{ audioBuffer: Buffer; contentType: string }> {
  if (typeof WebSocket === 'undefined') {
    throw new Error('OpenAI Realtime TTS requires WebSocket support in the runtime.');
  }

  const wsUrl = buildRealtimeUrl(normalizeOpenAIBaseUrl(baseUrl), model);
  const resolvedVoice = resolveOpenAITTSVoice(voice, model);
  const clampedSpeed = Math.min(1.5, Math.max(0.25, speed));
  const baseInstructions =
    'Read the user text aloud verbatim with natural pronunciation. Do not add, omit, translate, or comment on the text.';
  const fullInstructions = instructions?.trim() ? `${baseInstructions} ${instructions.trim()}` : baseInstructions;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const socket = new WebSocket(wsUrl, ['realtime', `openai-insecure-api-key.${apiKey}`]);

    const finish = (err: Error | null, result?: { audioBuffer: Buffer; contentType: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {
        /* ignore close errors */
      }
      if (err) reject(err);
      else if (result) resolve(result);
    };

    const timeout = setTimeout(() => {
      finish(new Error('OpenAI Realtime TTS timed out.'));
    }, 30000);

    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: fullInstructions,
            audio: {
              output: {
                voice: resolvedVoice,
                format: { type: 'audio/pcm', rate: 24000 },
                speed: clampedSpeed,
              },
            },
          },
        }),
      );
      socket.send(
        JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          },
        }),
      );
      socket.send(
        JSON.stringify({
          type: 'response.create',
          response: { output_modalities: ['audio'] },
        }),
      );
    });

    socket.addEventListener('message', (event) => {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (
        (payload.type === 'response.output_audio.delta' || payload.type === 'response.audio.delta') &&
        typeof payload.delta === 'string'
      ) {
        chunks.push(Buffer.from(payload.delta, 'base64'));
        return;
      }

      if (payload.type === 'error') {
        const errorObj = payload.error as { message?: string } | undefined;
        finish(new Error(`OpenAI TTS synthesis failed: ${errorObj?.message || 'Realtime error'}`));
        return;
      }

      if (payload.type === 'response.done') {
        const responseObj = payload.response as
          | { status?: string; status_details?: { error?: { message?: string } } }
          | undefined;
        if (responseObj?.status === 'failed') {
          const msg = responseObj.status_details?.error?.message || 'Realtime response failed';
          finish(new Error(`OpenAI TTS synthesis failed: ${msg}`));
          return;
        }
        const pcm = Buffer.concat(chunks);
        if (pcm.length === 0) {
          finish(new Error('OpenAI TTS synthesis returned no audio.'));
          return;
        }
        finish(null, {
          audioBuffer: pcm16ToWav(pcm),
          contentType: 'audio/wav',
        });
      }
    });

    socket.addEventListener('error', () => {
      finish(new Error('OpenAI Realtime TTS connection failed.'));
    });

    socket.addEventListener('close', () => {
      if (!settled) {
        const pcm = Buffer.concat(chunks);
        if (pcm.length > 0) {
          finish(null, { audioBuffer: pcm16ToWav(pcm), contentType: 'audio/wav' });
        } else {
          finish(new Error('OpenAI TTS synthesis returned no audio.'));
        }
      }
    });
  });
}

export async function synthesizeOpenAISpeech({
  apiKey,
  baseUrl,
  text,
  model = DEFAULT_OPENAI_TTS_MODEL,
  voice = 'marin',
  speed = 1,
  instructions,
}: OpenAISpeechInput): Promise<{ audioBuffer: Buffer; contentType: string }> {
  if (isOpenAIRealtimeTTSModel(model)) {
    return synthesizeOpenAIRealtimeSpeech({
      apiKey,
      baseUrl,
      text,
      model,
      voice,
      speed,
      instructions,
    });
  }

  const response = await fetch(`${normalizeOpenAIBaseUrl(baseUrl)}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      input: text,
      voice,
      response_format: 'mp3',
      speed: Math.min(4, Math.max(0.25, speed)),
      ...(instructions?.trim() && model.startsWith('gpt-4o') ? { instructions: instructions.trim() } : {}),
    }),
  });

  const contentType = response.headers.get('Content-Type') ?? 'audio/mpeg';

  if (!response.ok) {
    const body = contentType.includes('application/json') ? await response.json().catch(() => ({})) : {};
    throw new Error(formatOpenAIError(response.status, 'OpenAI TTS synthesis failed', body));
  }

  const audioBuffer = Buffer.from(await response.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new Error('OpenAI TTS synthesis returned no audio.');
  }

  return {
    audioBuffer,
    contentType: contentType.includes('audio/') ? contentType : 'audio/mpeg',
  };
}
