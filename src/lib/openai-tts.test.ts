import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_OPENAI_TTS_MODEL, OPENAI_TTS_MODELS, pcm16ToWav, synthesizeOpenAISpeech } from './openai-tts';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  protocols: string | string[] | undefined;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, handler: (event: { data?: string }) => void) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(handler);
    this.listeners.set(type, existing);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, event: { data?: string } = {}) {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(event);
    }
  }
}

describe('openai-tts', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('defaults to gpt-realtime-2.1-mini and lists it first in OPENAI_TTS_MODELS', () => {
    expect(DEFAULT_OPENAI_TTS_MODEL).toBe('gpt-realtime-2.1-mini');
    expect(OPENAI_TTS_MODELS[0]).toBe('gpt-realtime-2.1-mini');
  });

  it('synthesizes WAV audio via OpenAI Realtime WebSocket by default', async () => {
    const promise = synthesizeOpenAISpeech({
      apiKey: 'sk-test',
      text: 'Hello world',
      voice: 'nova',
      speed: 1.2,
      instructions: 'Warm tone.',
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(ws.protocols).toEqual(['realtime', 'openai-insecure-api-key.sk-test']);

    ws.emit('open');
    expect(ws.sent).toHaveLength(3);
    const sessionUpdate = JSON.parse(ws.sent[0]);
    expect(sessionUpdate.type).toBe('session.update');
    expect(sessionUpdate.session.audio.output.voice).toBe('marin');
    expect(sessionUpdate.session.instructions).toContain('Warm tone.');

    const pcm = Buffer.from([1, 2, 3, 4]);
    ws.emit('message', {
      data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm.toString('base64') }),
    });
    ws.emit('message', { data: JSON.stringify({ type: 'response.done', response: { status: 'completed' } }) });

    const result = await promise;
    expect(result.contentType).toBe('audio/wav');
    expect(result.audioBuffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(result.audioBuffer.subarray(44)).toEqual(pcm);
    expect(result.audioBuffer).toEqual(pcm16ToWav(pcm));
    expect(ws.closed).toBe(true);
  });

  it('rejects when Realtime WebSocket returns an error event', async () => {
    const promise = synthesizeOpenAISpeech({
      apiKey: 'sk-test',
      text: 'Hello',
      voice: 'marin',
    });

    const ws = MockWebSocket.instances[0];
    ws.emit('open');
    ws.emit('message', { data: JSON.stringify({ type: 'error', error: { message: 'Invalid key' } }) });

    await expect(promise).rejects.toThrow('OpenAI TTS synthesis failed: Invalid key');
  });

  it('synthesizes MP3 audio through a custom OpenAI-compatible base URL', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    const result = await synthesizeOpenAISpeech({
      apiKey: 'key',
      baseUrl: 'https://gateway.example/v1/',
      text: 'Hello',
      model: 'gpt-4o-mini-tts',
      voice: 'marin',
      speed: 10,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gateway.example/v1/audio/speech',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          input: 'Hello',
          voice: 'marin',
          response_format: 'mp3',
          speed: 4,
        }),
      }),
    );
    expect(result.contentType).toBe('audio/mpeg');
    expect([...result.audioBuffer]).toEqual([1, 2, 3]);
  });

  it('includes instructions only for gpt-4o TTS models on /audio/speech', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    });

    await synthesizeOpenAISpeech({
      apiKey: 'key',
      baseUrl: 'https://gateway.example/v1',
      text: 'Hello',
      model: 'gpt-4o-mini-tts',
      voice: 'cedar',
      instructions: 'Speak clearly.',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gateway.example/v1/audio/speech',
      expect.objectContaining({
        body: expect.stringContaining('"instructions":"Speak clearly."'),
      }),
    );
  });

  it('throws a useful error when /audio/speech synthesis fails with JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ error: { message: 'Not Found' } }),
    });

    await expect(
      synthesizeOpenAISpeech({
        apiKey: 'key',
        model: 'tts-1',
        text: 'Hello',
        voice: 'marin',
      }),
    ).rejects.toThrow('OpenAI TTS synthesis failed (404): Not Found');
  });

  it('throws when /audio/speech synthesis returns empty audio', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    await expect(
      synthesizeOpenAISpeech({
        apiKey: 'key',
        model: 'tts-1',
        text: 'Hello',
        voice: 'marin',
      }),
    ).rejects.toThrow('OpenAI TTS synthesis returned no audio.');
  });
});
