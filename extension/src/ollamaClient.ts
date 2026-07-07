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

    constructor(opts: OllamaClientOptions) {
        // Auto-prepend http:// if no protocol specified
        let host = opts.host || 'http://127.0.0.1:11434';
        if (!host.includes('://')) {
            host = 'http://' + host;
        }
        this.host = host.replace(/\/+$/, '');
        // Use text/plain instead of application/json so the POST is a CORS
        // "simple request" (no preflight OPTIONS). Ollama's Go server parses
        // the JSON body regardless of the Content-Type header, so this works.
        // Without this, the browser sends a preflight that some reverse proxies
        // or Ollama versions mishandle in the WebWorker context - "Failed to fetch".
        this.headers = { 'Content-Type': 'text/plain', ...(opts.headers ?? {}) };
        this.fetchImpl = opts.fetch ?? fetch.bind(globalThis);
        this.signal = opts.signal;
    }

    async version(): Promise<OllamaVersionResponse> {
        const res = await this.fetchImpl(joinUrl(this.host, '/api/version'), {
            method: 'GET',
            headers: this.headers,
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        return (await res.json()) as OllamaVersionResponse;
    }

    async list(): Promise<OllamaListResponse> {
        const res = await this.fetchImpl(joinUrl(this.host, '/api/tags'), {
            method: 'GET',
            headers: this.headers,
            signal: this.signal,
        });
        if (!res.ok) {
            throw await this.toError(res);
        }
        return (await res.json()) as OllamaListResponse;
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
     * Streaming chat. Yields response chunks. Uses the browser fetch streaming
     * API to read the newline-delimited JSON (`application/x-ndjson`) stream.
     */
    async *chat(req: OllamaChatRequest): AsyncGenerator<OllamaChatResponseChunk, void, unknown> {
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
            // Fallback: no streaming support, parse single JSON object.
            const data = (await res.json()) as OllamaChatResponseChunk;
            yield data;
            return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const MAX_BUFFER = 10_000_000; // 10MB safety limit
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > MAX_BUFFER) {
                    throw new Error('Ollama stream buffer exceeded 10MB limit');
                }
                let idx: number;
                // Ollama streams one JSON object per line.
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