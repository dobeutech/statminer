/**
 * Unit tests for the useChat hook added in PR #10.
 * All provider calls are mocked through global.fetch.
 */
import { renderHook, act } from '@testing-library/react';
import { useChat } from '@/lib/hooks/useChat';

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

function jsonResponse(body: unknown, ok = true, status = 200, statusText = 'OK') {
  return {
    ok,
    status,
    statusText,
    json: async () => body,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('useChat', () => {
  it('starts idle with no error', () => {
    const { result } = renderHook(() => useChat());
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('returns an error response when a provider has no API key', async () => {
    const onError = jest.fn();
    const { result } = renderHook(() => useChat({ onError }));
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage('hi', ['openai'], {});
    });
    expect(responses).toHaveLength(1);
    expect(responses[0].error).toContain('No API key configured for openai');
    expect(onError).toHaveBeenCalledWith('openai', expect.stringContaining('No API key'));
    expect(result.current.isLoading).toBe(false);
  });

  it('parses an OpenAI-style response and reports metadata', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        choices: [{ message: { content: 'Hello from GPT' } }],
        usage: { total_tokens: 42 },
        model: 'gpt-4-turbo-preview',
      })
    );
    const onResponse = jest.fn();
    const onComplete = jest.fn();
    const { result } = renderHook(() => useChat({ onResponse, onComplete }));
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage('hi', ['openai'], { openai: 'sk-test' });
    });
    expect(responses[0].response).toBe('Hello from GPT');
    expect(responses[0].metadata.tokensUsed).toBe(42);
    expect(responses[0].metadata.cost).toBeCloseTo(0.00042);
    expect(onResponse).toHaveBeenCalledWith('openai', 'Hello from GPT', expect.any(Object));
    expect(onComplete).toHaveBeenCalled();
    const [, init] = mockFetch.mock.calls[0];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
  });

  it('parses an Anthropic-style response', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [{ text: 'Hello from Claude' }],
        usage: { input_tokens: 10, output_tokens: 5 },
        model: 'claude-3-5-sonnet-20241022',
      })
    );
    const { result } = renderHook(() => useChat());
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage('hi', ['anthropic'], { anthropic: 'key' });
    });
    expect(responses[0].response).toBe('Hello from Claude');
    expect(responses[0].metadata.tokensUsed).toBe(15);
  });

  it('handles OpenRouter and Grok providers', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        choices: [{ message: { content: 'ok' } }],
        usage: { total_tokens: 10 },
        model: 'm',
      })
    );
    const { result } = renderHook(() => useChat());
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage(
        'hi',
        ['openrouter', 'grok'],
        { openrouter: 'k1', grok: 'k2' }
      );
    });
    expect(responses).toHaveLength(2);
    expect(responses.every((r) => r.response === 'ok')).toBe(true);
  });

  it('converts provider failures into error responses', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ error: { message: 'rate limited' } }, false, 429, 'Too Many Requests')
    );
    const onError = jest.fn();
    const { result } = renderHook(() => useChat({ onError }));
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage('hi', ['openai'], { openai: 'sk' });
    });
    expect(responses[0].error).toBe('rate limited');
    expect(onError).toHaveBeenCalledWith('openai', 'rate limited');
  });

  it('reports unknown providers as errors without calling fetch', async () => {
    const { result } = renderHook(() => useChat());
    let responses: Awaited<ReturnType<typeof result.current.sendMessage>> = [];
    await act(async () => {
      responses = await result.current.sendMessage('hi', ['mystery'], { mystery: 'k' });
    });
    expect(responses[0].error).toContain('Unknown provider: mystery');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('streamMessage completes through the batch path', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        choices: [{ message: { content: 'streamed' } }],
        usage: { total_tokens: 1 },
        model: 'gpt-4-turbo-preview',
      })
    );
    const onResponse = jest.fn();
    const { result } = renderHook(() => useChat({ onResponse }));
    await act(async () => {
      await result.current.streamMessage('hi', ['openai'], { openai: 'sk' });
    });
    expect(onResponse).toHaveBeenCalledWith('openai', 'streamed', expect.any(Object));
    expect(result.current.isLoading).toBe(false);
  });

  it('cancelRequest is safe to call when idle', () => {
    const { result } = renderHook(() => useChat());
    act(() => {
      result.current.cancelRequest();
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });
});
