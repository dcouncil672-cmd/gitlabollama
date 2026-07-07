// Extension entry point for the GitLab Web IDE (VS Code Web Extension host).
//
// This runs inside a Browser WebWorker. It registers an `@ollama` chat participant
// that the user invokes in the Web IDE chat to talk to models on their Ollama server.
//
// This uses only STABLE VS Code APIs (chat.createChatParticipant) that are available
// in VS Code 1.90+, so it works in the GitLab Web IDE (VS Code 1.94). The official
// Ollama extension uses the proposed `LanguageModelChatProvider` API which requires
// VS Code 1.120+ and is not available to third-party extensions on 1.94.
import * as vscode from 'vscode';
import { OllamaClient, OllamaModelTag } from './ollamaClient';
import { toOllamaMessages } from './convert';
import { OllamaChatPanel } from './chatPanel';

const defaultOllamaURL = 'http://localhost:11434';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const output = vscode.window.createOutputChannel('Ollama');
    output.appendLine('Activating Ollama chat participant for GitLab Web IDE.');

    let cachedModels: OllamaModelTag[] = [];
    let selectedModel: string | undefined;
    let modelsCacheTime = 0;
    const MODELS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

    async function refreshModels(): Promise<OllamaModelTag[]> {
        const settings = vscode.workspace.getConfiguration('ollama');
        const endpoint = settings.get<string>('endpoint', defaultOllamaURL) ?? defaultOllamaURL;
        const headers = settings.get<Record<string, string>>('headers', {}) ?? {};
        const client = new OllamaClient({ host: endpoint, headers, fetch });
        try {
            const list = await client.list();
            cachedModels = (list.models ?? []).filter(
                (m): m is OllamaModelTag => typeof m.name === 'string' && m.name.length > 0,
            );
            if (!selectedModel && cachedModels.length > 0) {
                selectedModel = cachedModels[0].name;
            }
            output.appendLine(`Ollama: discovered ${cachedModels.length} model(s) from ${endpoint}.`);
            modelsCacheTime = Date.now();
            return cachedModels;
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            output.appendLine(`Ollama: failed to list models from ${endpoint}: ${msg}`);
            return [];
        }
    }

    void refreshModels().catch(e => output.appendLine(`Ollama: startup refresh failed: ${e instanceof Error ? e.message : String(e)}`));

    // Helper to get models with cache TTL
    async function getModels(): Promise<OllamaModelTag[]> {
        if (cachedModels.length > 0 && Date.now() - modelsCacheTime < MODELS_CACHE_TTL) {
            return cachedModels;
        }
        return refreshModels();
    }

    const participant = vscode.chat.createChatParticipant('ollama', async (request, chatContext, stream, token) => {
        const settings = vscode.workspace.getConfiguration('ollama');
        const endpoint = settings.get<string>('endpoint', defaultOllamaURL) ?? defaultOllamaURL;
        const headers = settings.get<Record<string, string>>('headers', {}) ?? {};

        let model = selectedModel;
        if (!model || model.trim().length === 0) {
            const models = await getModels();
            if (models.length === 0) {
                stream.markdown(
                    `No Ollama models found at \`${endpoint}\`. Check that Ollama is running and CORS is configured. See the Ollama output channel for details.`,
                );
                return;
            }
            model = models[0].name;
        }

        const messages = await buildMessages(request, chatContext, output);
        const client = new OllamaClient({ host: endpoint, headers, fetch, signal: tokenToAbortSignal(token) });

        stream.markdown(`*Talking to **${model}** on \`${endpoint}\`...*\n\n`);
        output.appendLine(`Ollama: sending chat request to ${model} at ${endpoint}.`);

        try {
            const ollamaStream = client.chat({
                model,
                messages: toOllamaMessages(messages),
                stream: true,
            });

            for await (const chunk of ollamaStream) {
                const content = chunk.message?.content;
                if (content) {
                    stream.markdown(content);
                }
            }
            stream.markdown('\n');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            output.appendLine(`Ollama: chat request failed: ${msg}`);
            stream.markdown(`\n\n[!] **Error:** ${msg}`);
            if (msg.includes('403') || msg.toLowerCase().includes('cors')) {
                stream.markdown(
                    `\n\nThis looks like a CORS error. Check your reverse proxy or Ollama CORS settings.`,
                );
            }
        }
    });

    participant.iconPath = new vscode.ThemeIcon('hub');

    const refreshCommand = vscode.commands.registerCommand('ollama.refreshModels', async () => {
        const models = await refreshModels();
        vscode.window.showInformationMessage(`Ollama: found ${models.length} model(s).`);
    });

    const selectModelCommand = vscode.commands.registerCommand('ollama.selectModel', async () => {
        const models = await refreshModels();
        if (models.length === 0) {
            vscode.window.showWarningMessage('Ollama: no models found. Check the Ollama output channel.');
            return;
        }
        const items = models.map((m) => ({
            label: m.name,
            description: m.details?.parameter_size ?? '',
            detail: m.details?.family ?? '',
            picked: m.name === selectedModel,
        }));
        const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select an Ollama model' });
        if (picked) {
            selectedModel = picked.label;
            vscode.window.showInformationMessage(`Ollama: selected model ${selectedModel}.`);
        }
    });

    const openChatCommand = vscode.commands.registerCommand('ollama.openChat', () => {
        OllamaChatPanel.createOrShow(context.extensionUri, context, output, cachedModels, selectedModel);
    });

    const diagnoseCommand = vscode.commands.registerCommand('ollama.diagnoseModels', async () => {
        output.show(true);
        output.appendLine('--- Diagnostics ---');
        const settings = vscode.workspace.getConfiguration('ollama');
        const endpoint = settings.get<string>('endpoint', defaultOllamaURL) ?? defaultOllamaURL;
        const headers = settings.get<Record<string, string>>('headers', {}) ?? {};
        output.appendLine(`Configured endpoint: ${endpoint}`);
        // Mask sensitive headers to avoid leaking tokens in logs
        const maskedHeaders: Record<string, string> = {};
        const sensitiveKeys = ['authorization', 'x-api-key', 'token', 'cookie', 'set-cookie'];
        for (const [key, value] of Object.entries(headers)) {
            if (sensitiveKeys.some(s => key.toLowerCase().includes(s))) {
                maskedHeaders[key] = value.length > 8 ? value.substring(0, 4) + '****' + value.substring(value.length - 4) : '****';
            } else {
                maskedHeaders[key] = value;
            }
        }
        output.appendLine(`Headers: ${JSON.stringify(maskedHeaders)}`);
        output.appendLine(`Selected model: ${selectedModel ?? '(none)'}`);

        const client = new OllamaClient({ host: endpoint, headers, fetch });
        try {
            const version = await client.version();
            output.appendLine(`Ollama version: ${version.version}`);
        } catch (e) {
            output.appendLine(`Ollama version check failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        try {
            const list = await client.list();
            const models = list.models ?? [];
            output.appendLine(`Direct API returned ${models.length} model(s):`);
            for (const m of models.slice(0, 20)) {
                output.appendLine(`  - ${m.name} (${m.details?.family ?? '?'}, ${m.details?.parameter_size ?? '?'})`);
            }
            if (models.length > 20) output.appendLine(`  ... ${models.length - 20} more`);
        } catch (e) {
            output.appendLine(`Direct API failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        output.appendLine('--- End Diagnostics ---');
    });

    context.subscriptions.push(participant, refreshCommand, selectModelCommand, openChatCommand, diagnoseCommand, output);
    output.appendLine('Ollama chat participant activated. Use @ollama in the Web IDE chat.');
}

export function deactivate(): void {
    /* nothing to clean up */
}

async function buildMessages(
    request: { prompt: string; variables?: { [key: string]: unknown } },
    chatContext: { history: readonly unknown[] },
    output: vscode.OutputChannel,
): Promise<Array<{ role: 'user' | 'assistant' | 'system'; content: string }>> {
    const messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> = [];
    const MAX_FILE_SIZE = 1_000_000; // 1MB limit per file
    const MAX_TOTAL_CONTEXT = 5_000_000; // 5MB total context limit

    // Extract file references from chat variables and add them as context
    const fileContexts: string[] = [];
    let totalContextSize = 0;
    if (request.variables) {
        for (const [key, value] of Object.entries(request.variables)) {
            if (value instanceof vscode.Uri) {
                try {
                    // Check file size before reading
                    const stat = await vscode.workspace.fs.stat(value);
                    if (stat.size > MAX_FILE_SIZE) {
                        output.appendLine(`Ollama: skipping ${vscode.workspace.asRelativePath(value)} - file too large (${stat.size} bytes, max ${MAX_FILE_SIZE})`);
                        continue;
                    }
                    const bytes = await vscode.workspace.fs.readFile(value);
                    const content = new TextDecoder().decode(bytes);
                    const path = vscode.workspace.asRelativePath(value);
                    const fileContext = `\n\`\`\`${getLanguageFromUri(value)}\n// File: ${path}\n${content}\n\`\`\``;
                    fileContexts.push(fileContext);
                    totalContextSize += content.length;
                    output.appendLine(`Ollama: included file context from ${path} (${content.length} bytes)`);
                } catch (e) {
                    output.appendLine(`Ollama: failed to read file ${value}: ${e instanceof Error ? e.message : String(e)}`);
                }
            }
        }
    }

    // Warn if total context is very large (rough estimate: ~4 chars per token)
    if (totalContextSize > MAX_TOTAL_CONTEXT) {
        output.appendLine(`Ollama: WARNING - total file context is ${(totalContextSize / 1000).toFixed(0)}KB, may exceed model context window`);
    }

    // Add file context as a system message if we have any files
    if (fileContexts.length > 0) {
        messages.push({
            role: 'system',
            content: `You have access to the following file(s) from the user's project:${fileContexts.join('')}`,
        });
    }

    // Add chat history
    for (const turn of chatContext.history) {
        const t = turn as { participant?: string; prompt?: string; response?: unknown };
        if (t && typeof t.prompt === 'string') {
            messages.push({ role: 'user', content: t.prompt });
        }
        if (t && t.response) {
            const text = responseToText(t.response);
            if (text) messages.push({ role: 'assistant', content: text });
        }
    }
    messages.push({ role: 'user', content: request.prompt });
    return messages;
}

function getLanguageFromUri(uri: vscode.Uri): string {
    const ext = uri.path.split('.').pop() ?? '';
    const languageMap: { [key: string]: string } = {
        ts: 'typescript',
        tsx: 'tsx',
        js: 'javascript',
        jsx: 'jsx',
        py: 'python',
        java: 'java',
        cpp: 'cpp',
        c: 'c',
        cs: 'csharp',
        go: 'go',
        rs: 'rust',
        rb: 'ruby',
        php: 'php',
        json: 'json',
        xml: 'xml',
        html: 'html',
        css: 'css',
        md: 'markdown',
        yml: 'yaml',
        yaml: 'yaml',
    };
    return languageMap[ext] ?? ext;
}

function responseToText(response: unknown): string {
    if (typeof response === 'string') return response;
    if (Array.isArray(response)) {
        return response
            .map((part) => {
                if (typeof part === 'string') return part;
                const p = part as { value?: string };
                return p.value ?? '';
            })
            .join('');
    }
    return '';
}

function tokenToAbortSignal(token: vscode.CancellationToken): AbortSignal | undefined {
    if (!token) return undefined;
    const controller = new AbortController();
    // Dispose the listener after aborting to prevent memory leak
    const disposable = token.onCancellationRequested(() => {
        controller.abort();
        disposable.dispose();
    });
    return controller.signal;
}