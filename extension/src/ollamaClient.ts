// Minimal browser-native Ollama HTTP client.
//
// The official `ollama` npm package depends on Node.js APIs (http, crypto.randomUUID
// via node:crypto, Buffer, etc.) that are not available in the Web IDE's web worker.
// This module re-implements the small surface we need using the browser `fetch` API
// plus the Web Crypto API, so the extension can run as a VS Code Web Extension.

export interface OllamaModelTag {
    name: string;
    model?: string;
    modified_at?: string;
    size?: number;
    digest?: string;
    details?: {
        family?: string;
        parameter_size?: string;
        quantization_level?: string;
    };
    capabilities?: string[];
}

export interface OllamaShowResponse {
    capabilities?: string[];
    model_info?: Record<string, unknown>;
    parameters?: string;
}

export interface OllamaListResponse {
    models?: OllamaModelTag[];
}

export interface OllamaChatRequestMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    images?: string[];
    tool_calls?: Array<{
        id?: string;
        function: { name: string; arguments: unknown };
    }>;
    tool_call_id?: string;
}

export interface OllamaChatToolCall {
    id?: string;
    function: { name: string; arguments: unknown };
}

export interface OllamaChatResponseChunk {
    message?: {
        role: string;
        content: string;
        tool_calls?: OllamaChatToolCall[];
    };
    done: boolean;
    prompt_eval_count?: number;
    eval_count?: number;
}

export interface OllamaChatRequest {
    model: string;
    messages: OllamaChatRequestMessage[];
    stream: boolean;
    tools?: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>;
    options?: Record<string, unknown>;
}

export interface OllamaVersionResponse {
    version: string;
}

export class OllamaHTTPError extends Error {
    constructor(
        message: string,
        public readonly status: number,
        public readonly endpoint: string,
        public readonly signinURL?: string,
    ) {
        super(message);
    }
}

export interface OllamaClientOptions {
    host: string;
    headers?: Record<string, string>;
    fetch?: typeof fetch;
    signal?: AbortSignal;
    apiFormat?: 'ollama' | 'openai';
}

function joinUrl(base: string, path: string): string {
    if (base.endsWith('/') && path.startsWith('/')) {
        return base + path.slice(1);
    }
    if (!base.endsWith('/') && !path.startsWith('/')) {
        return base + '/' + path;
    }
    return base + path;
}

export class OllamaClient {
    private readonly host: string;
    private readonly headers: Record<string, string>;
    private readonly fetchImpl: typeof fetch;
    private readonly signal?: AbortSignal;
    private readonly apiFormat: 'ollama' | 'openai';

    constructor(opts: OllamaClientOptions) {
        // Auto-prepend http:// if no protocol specified
        let host = opts.host || 'http://127.0.0.1:11434';
        if (!host.includes('://')) {
            host = 'http://' + host;
        }
        this.host = host.replace(/\/+$/, '');
        this.apiFormat = opts.apiFormat ?? 'ollama';
        // For Ollama: use text/plain to avoid CORS preflight (Ollama parses JSON regardless of Content-Type)
        // For OpenAI: use application/json (OpenAI API requires it)
        this.headers = { 'Content-Type': this.apiFormat === 'openai' ? 'application/json' : 'text/plain', ...(opts.headers ?? {}) };
        this.fetchImpl = opts.fetch ?? fetch.bind(globalThis);
        this.signal = opts.signal;
        this.apiFormat = opts.apiFormat ?? 'ollama';
    }

    async version(): Promise<OllamaVersionResponse> {
        // For OpenAI format, the endpoint already includes /v1, so just append /models
        const path = this.apiFormat === 'openai' ? '/models' : '/api/version';
        const res = await this.fetchImpl(joinUrl(this.host, path), {
            method: 'GET',
            headers: this.headers,
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        if (this.apiFormat === 'openai') {
            // OpenAI/llama.cpp doesn't have a version endpoint; return a placeholder
            return { version: 'openai-compatible' };
        }
        return (await res.json()) as OllamaVersionResponse;
    }

    async list(): Promise<OllamaListResponse> {
        // For OpenAI format, the endpoint already includes /v1, so just append /models
        const path = this.apiFormat === 'openai' ? '/models' : '/api/tags';
        const res = await this.fetchImpl(joinUrl(this.host, path), {
            method: 'GET',
            headers: this.headers,
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        const data = await res.json();
        if (this.apiFormat === 'openai') {
            // Convert OpenAI format { data: [{ id: "model-name" }] } to Ollama format
            const openaiData = data as { data?: Array<{ id: string }> };
            const models: OllamaModelTag[] = (openaiData.data ?? []).map((m) => ({
                name: m.id,
                model: m.id,
            }));
            return { models };
        }
        return data as OllamaListResponse;
    }

    async show(model: string): Promise<OllamaShowResponse> {
        const res = await this.fetchImpl(joinUrl(this.host, '/api/show'), {
            method: 'POST',
            headers: this.headers,
            body: JSON.stringify({ model }),
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        return (await res.json()) as OllamaShowResponse;
    }

    /**
     * Streaming chat. Yields response chunks.
     * - Ollama format: NDJSON (one JSON object per line)
     * - OpenAI format: SSE (data: {JSON}\n\n lines, ending with data: [DONE])
     */
    async *chat(req: OllamaChatRequest): AsyncGenerator<OllamaChatResponseChunk, void, unknown> {
        if (this.apiFormat === 'openai') {
            yield* this.chatOpenAI(req);
        } else {
            yield* this.chatOllama(req);
        }
    }

    private async *chatOllama(req: OllamaChatRequest): AsyncGenerator<OllamaChatResponseChunk, void, unknown> {
        const res = await this.fetchImpl(joinUrl(this.host, '/api/chat'), {
            method: 'POST',
            headers: this.headers,
            body: JSON.stringify({ ...req, stream: true }),
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        if (!res.body) {
            const data = (await res.json()) as OllamaChatResponseChunk;
            yield data;
            return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const MAX_BUFFER = 10_000_000;
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > MAX_BUFFER) {
                    throw new Error('Ollama stream buffer exceeded 10MB limit');
                }
                let idx: number;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (line.length === 0) continue;
                    try {
                        yield JSON.parse(line) as OllamaChatResponseChunk;
                    } catch {
                        // Ignore malformed partial line.
                    }
                }
            }
            const tail = buffer.trim();
            if (tail.length > 0) {
                try {
                    yield JSON.parse(tail) as OllamaChatResponseChunk;
                } catch {
                    /* ignore */
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    private async *chatOpenAI(req: OllamaChatRequest): AsyncGenerator<OllamaChatResponseChunk, void, unknown> {
        // Convert Ollama chat request to OpenAI format
        const openaiReq = {
            model: req.model,
            messages: req.messages.map(m => ({ role: m.role, content: m.content })),
            stream: true,
        };
        const res = await this.fetchImpl(joinUrl(this.host, '/chat/completions'), {
            method: 'POST',
            headers: this.headers,
            body: JSON.stringify(openaiReq),
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        if (!res.body) {
            // Non-streaming fallback
            const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
            const content = data.choices?.[0]?.message?.content ?? '';
            yield { message: { role: 'assistant', content }, done: true };
            return;
        }
        // Parse SSE stream: lines starting with "data: "
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const MAX_BUFFER = 10_000_000;
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > MAX_BUFFER) {
                    throw new Error('Stream buffer exceeded 10MB limit');
                }
                // SSE events are separated by double newlines
                let idx: number;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (line.length === 0) continue;
                    if (!line.startsWith('data:')) continue;
                    const dataStr = line.slice(5).trim();
                    if (dataStr === '[DONE]') {
                        yield { message: { role: 'assistant', content: '' }, done: true };
                        return;
                    }
                    try {
                        const sse = JSON.parse(dataStr) as {
                            choices?: Array<{
                                delta?: { content?: string };
                                finish_reason?: string | null;
                            }>;
                        };
                        const delta = sse.choices?.[0]?.delta;
                        const finishReason = sse.choices?.[0]?.finish_reason;
                        if (delta?.content) {
                            yield { message: { role: 'assistant', content: delta.content }, done: false };
                        }
                        if (finishReason) {
                            yield { message: { role: 'assistant', content: '' }, done: true };
                        }
                    } catch {
                        // Ignore malformed SSE line
                    }
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    private async toError(res: Response): Promise<OllamaHTTPError> {
        let body: string;
        try {
            body = await res.text();
        } catch {
            body = '';
        }
        let message = `Ollama request failed: ${res.status} ${res.statusText}`;
        let signinURL: string | undefined;
        try {
            const json = JSON.parse(body);
            if (typeof json?.error === 'string') message = json.error;
            if (typeof json?.signin_url === 'string') {
                // Only accept signin URLs from the same host to prevent phishing
                try {
                    const signinUrl = new URL(json.signin_url);
                    const hostUrl = new URL(this.host);
                    if (signinUrl.origin === hostUrl.origin) {
                        signinURL = json.signin_url;
                    }
                } catch {
                    // Invalid URL, ignore
                }
            }
        } catch {
            if (body.length > 0) message = `${message}: ${body}`;
        }
        return new OllamaHTTPError(message, res.status, this.host, signinURL);
    }
}

/** Generate a UUID v4 using the Web Crypto API (available in the Web IDE worker). */
export function randomUUID(): string {
    const g = globalThis as { crypto?: { randomUUID?: () => string } };
    if (g.crypto?.randomUUID) {
        return g.crypto.randomUUID();
    }
    // Fallback per RFC4122 v4 using getRandomValues.
    const c = g.crypto as { getRandomValues?: (arr: Uint8Array) => Uint8Array } | undefined;
    if (c?.getRandomValues) {
        const b = c.getRandomValues(new Uint8Array(16));
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'));
        return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`;
    }
    // No crypto available - return a fixed placeholder (not used for security)
    return '00000000-0000-4000-8000-000000000000';
}