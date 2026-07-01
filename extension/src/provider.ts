// Ollama language model provider for the GitLab Web IDE (VS Code Web Extension).
//
// This is a port of the official Ollama VS Code extension, rewritten to run in the
// browser web worker environment used by the GitLab Web IDE. It uses the native
// `fetch` API instead of the Node.js `ollama` package.
import * as vscode from 'vscode';
import {
    OllamaClient,
    OllamaHTTPError,
    OllamaModelTag,
    OllamaShowResponse,
    randomUUID,
} from './ollamaClient';
import { toOllamaMessages, toOllamaTools } from './convert';
import type { OllamaTool } from './convert';

const defaultOllamaURL = 'https://ollama.wolkie.homes';
const fallbackMaxInputTokens = 32768;
const defaultCharsPerToken = 4;

interface ProviderConfiguration {
    url: string;
    models: string[];
    headers: Record<string, string>;
}

// The model object returned to VS Code. It must satisfy LanguageModelChatInformation
// (the public descriptor) and also carry the data needed to actually make the chat
// request (model name, url, headers).
interface ResolvedModel extends vscode.LanguageModelChatInformation {
    model: string;
    url: string;
    headers: Record<string, string>;
}

// The `languageModelChatProviders` contribution point lets the user supply a
// `configuration` object (url/models/headers). That value is passed to the provider
// via the proposed API, which is not in stable @types/vscode. We read it loosely.
interface ProviderOptionsWithConfiguration extends vscode.PrepareLanguageModelChatModelOptions {
    configuration?: Record<string, unknown>;
}

class TokenEstimator {
    private readonly calibration = new Map<string, { charsPerToken: number; samples: number }>();

    record(modelId: string, messages: readonly vscode.LanguageModelChatRequestMessage[], promptTokenCount: number) {
        const charCount = countMessageChars(messages);
        if (charCount <= 0 || promptTokenCount <= 0) return;
        const existing = this.calibration.get(modelId) ?? { charsPerToken: defaultCharsPerToken, samples: 0 };
        const blended = (existing.charsPerToken * existing.samples + charCount / promptTokenCount) / (existing.samples + 1);
        this.calibration.set(modelId, { charsPerToken: blended, samples: existing.samples + 1 });
    }

    count(modelId: string, messages: readonly vscode.LanguageModelChatRequestMessage[]): number {
        const charCount = countMessageChars(messages);
        const charsPerToken = this.calibration.get(modelId)?.charsPerToken ?? defaultCharsPerToken;
        return Math.ceil(charCount / charsPerToken);
    }
}

function countMessageChars(messages: readonly vscode.LanguageModelChatRequestMessage[]): number {
    let total = 0;
    for (const m of messages) {
        for (const part of m.content) {
            if (part instanceof vscode.LanguageModelTextPart) {
                total += part.value.length;
            } else if (part instanceof vscode.LanguageModelDataPart) {
                if (part.mimeType.startsWith('text/')) {
                    total += new TextDecoder().decode(part.data).length;
                }
            } else {
                total += String((part as { value?: unknown }).value ?? '').length;
            }
        }
    }
    return total;
}

export class OllamaLanguageModelProvider implements vscode.LanguageModelChatProvider<ResolvedModel> {
    private readonly output: vscode.OutputChannel;
    private readonly changeEmitter = new vscode.EventEmitter<void>();
    private readonly tokenCounts = new TokenEstimator();

    readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;

    constructor(output: vscode.OutputChannel) {
        this.output = output;
    }

    refresh(): void {
        this.output.appendLine('Refreshing Ollama language models.');
        this.changeEmitter.fire();
    }

    dispose(): void {
        this.changeEmitter.dispose();
    }

    async provideLanguageModelChatInformation(
        options: vscode.PrepareLanguageModelChatModelOptions,
        token: vscode.CancellationToken,
    ): Promise<ResolvedModel[]> {
        const configuration = getConfiguration(options as ProviderOptionsWithConfiguration);
        const client = new OllamaClient({
            host: configuration.url,
            headers: configuration.headers,
            signal: tokenToAbortSignal(token),
        });

        const version = await client.version().then((r) => r.version).catch(() => undefined);

        let models: OllamaModelTag[];
        try {
            const body = await client.list();
            const available = (body.models ?? []).filter(isOllamaTagsModel);
            models = configuration.models.length > 0
                ? selectConfiguredModels(configuration.models, available)
                : available;
        } catch (error) {
            this.output.appendLine(`Ollama model discovery failed at ${configuration.url}: ${formatError(error)}`);
            throw toUserFacingError(error);
        }

        const hydrated = await hydrateModels(client, models, configuration.models);
        const versionSuffix = version ? ` with Ollama ${version}` : '';
        this.output.appendLine(`Providing ${models.length} Ollama model(s) from ${configuration.url}${versionSuffix}.`);
        return hydrated.map(({ model, show }) => this.toLanguageModel(model, show, configuration));
    }

    async provideLanguageModelChatResponse(
        model: ResolvedModel,
        messages: readonly vscode.LanguageModelChatRequestMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        token: vscode.CancellationToken,
    ): Promise<void> {
        const client = new OllamaClient({
            host: model.url,
            headers: model.headers,
            signal: tokenToAbortSignal(token),
        });
        const tools: OllamaTool[] = toOllamaTools(options.tools as readonly vscode.LanguageModelChatTool[] | undefined);

        this.output.appendLine(`Sending chat request to ${model.model} at ${model.url}.`);
        try {
            let promptTokenCount: number | undefined;
            const stream = client.chat({
                model: model.model,
                messages: toOllamaMessages(messages),
                stream: true,
                tools: tools.length > 0 ? tools : undefined,
                options: options.modelOptions ? { ...options.modelOptions } : undefined,
            });

            for await (const chunk of stream) {
                if (typeof chunk.prompt_eval_count === 'number' && chunk.prompt_eval_count > 0) {
                    promptTokenCount = chunk.prompt_eval_count;
                }
                const content = chunk.message?.content;
                if (content) {
                    progress.report(new vscode.LanguageModelTextPart(content));
                }
                for (const toolCall of chunk.message?.tool_calls ?? []) {
                    progress.report(
                        new vscode.LanguageModelToolCallPart(
                            toolCall.id ?? randomUUID(),
                            toolCall.function.name,
                            toolCall.function.arguments as object,
                        ),
                    );
                }
            }
            if (promptTokenCount !== undefined) {
                this.tokenCounts.record(model.id, messages, promptTokenCount);
            }
        } catch (error) {
            this.output.appendLine(`Ollama chat request failed for ${model.model}: ${formatError(error)}`);
            throw await this.handleChatError(model, error);
        }
    }

    provideTokenCount(
        model: ResolvedModel,
        text: string | vscode.LanguageModelChatRequestMessage,
        _token: vscode.CancellationToken,
    ): Thenable<number> {
        if (typeof text === 'string') {
            return Promise.resolve(Math.ceil(text.length / defaultCharsPerToken));
        }
        return Promise.resolve(this.tokenCounts.count(model.id, [text]));
    }

    private async handleChatError(model: ResolvedModel, error: unknown): Promise<Error> {
        if (error instanceof OllamaHTTPError && (error.status === 401 || error.status === 403)) {
            const message = isCloudModel(model.model)
                ? `Run ollama signin to use ${model.model}.`
                : 'Run ollama signin and try again.';
            if (error.signinURL) {
                const action = 'Sign in to Ollama';
                const selected = await vscode.window.showErrorMessage(message, action);
                if (selected === action) {
                    await vscode.env.openExternal(vscode.Uri.parse(error.signinURL));
                }
            } else {
                void vscode.window.showErrorMessage(message);
            }
            return new Error(message);
        }
        return toUserFacingError(error);
    }

    private toLanguageModel(
        model: OllamaModelTag,
        show: OllamaShowResponse | undefined,
        configuration: ProviderConfiguration,
    ): ResolvedModel {
        const capabilities = model.capabilities ?? show?.capabilities ?? [];
        const name = model.name;
        const maxInputTokens = tokenLimit(model, show, 'input') ?? fallbackMaxInputTokens;
        return {
            id: name,
            name,
            family: modelFamily(model, show),
            tooltip: name,
            version: '1.0',
            maxInputTokens,
            maxOutputTokens: tokenLimit(model, show, 'output') ?? maxInputTokens,
            capabilities: {
                toolCalling: hasCapability(capabilities, 'tools', 'tool'),
                imageInput: hasCapability(capabilities, 'vision', 'image'),
            },
            model: name,
            url: configuration.url,
            headers: configuration.headers,
        };
    }
}

function getConfiguration(options: ProviderOptionsWithConfiguration | undefined): ProviderConfiguration {
    const configuration = options?.configuration;
    const settings = vscode.workspace.getConfiguration('ollama');
    const endpoint = settings.get<string>('endpoint', defaultOllamaURL) || defaultOllamaURL;
    return {
        url: typeof configuration?.url === 'string' && configuration.url.length > 0 ? configuration.url : endpoint,
        models: Array.isArray(configuration?.models)
            ? configuration.models.filter((m: unknown): m is string => typeof m === 'string' && m.length > 0)
            : [],
        headers: getConfiguredHeaders(configuration?.headers, settings),
    };
}

function selectConfiguredModels(configured: string[], available: OllamaModelTag[]): OllamaModelTag[] {
    const byName = new Map(available.map((m) => [m.name, m]));
    return configured.map((name) => byName.get(name) ?? { name });
}

async function hydrateModels(
    client: OllamaClient,
    models: OllamaModelTag[],
    configuredModels: string[],
): Promise<Array<{ model: OllamaModelTag; show: OllamaShowResponse | undefined }>> {
    const configured = new Set(configuredModels);
    const hydrated: Array<{ model: OllamaModelTag; show: OllamaShowResponse | undefined }> = [];
    for (const model of models) {
        hydrated.push({
            model,
            show: configured.has(model.name) && isFallbackModel(model)
                ? await client.show(model.name).then((s) => s).catch(() => undefined)
                : undefined,
        });
    }
    return hydrated;
}

function isOllamaTagsModel(model: unknown): model is OllamaModelTag {
    return typeof model === 'object' && model !== null && typeof (model as OllamaModelTag).name === 'string' && (model as OllamaModelTag).name.length > 0;
}

function isFallbackModel(model: OllamaModelTag): boolean {
    return model.details === undefined && model.capabilities === undefined;
}

function getConfiguredHeaders(headers: unknown, settings: vscode.WorkspaceConfiguration): Record<string, string> {
    const source = typeof headers === 'object' && headers !== null && !Array.isArray(headers)
        ? (headers as Record<string, unknown>)
        : settings.get<Record<string, string>>('headers', {});
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(source)) {
        if (typeof value === 'string') result[name] = value;
    }
    return result;
}

function hasCapability(caps: string[], ...names: string[]): boolean {
    return caps.some((c) => names.includes(c));
}

function modelFamily(model: OllamaModelTag, show: OllamaShowResponse | undefined): string {
    return model.details?.family ?? show?.model_info?.['general.architecture']?.toString() ?? 'ollama';
}

function tokenLimit(model: OllamaModelTag, show: OllamaShowResponse | undefined, kind: 'input' | 'output'): number | undefined {
    if (model.details?.parameter_size) {
        // crude heuristic: parameter size is a proxy for context window; not precise.
        return undefined;
    }
    if (show?.parameters) {
        const match = new RegExp(`${kind}_len\\s+(\\d+)`).exec(show.parameters);
        if (match) return Number.parseInt(match[1], 10);
    }
    return undefined;
}

function isCloudModel(model: string): boolean {
    return model.includes(':cloud');
}

function formatError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

function toUserFacingError(error: unknown): Error {
    if (error instanceof OllamaHTTPError) {
        if (error.status === 401 || error.status === 403) {
            return new Error('Run ollama signin and try again.');
        }
        return new Error(error.message);
    }
    return error instanceof Error ? error : new Error(String(error));
}

/**
 * Bridge a VS Code CancellationToken to a browser AbortSignal so we can cancel
 * the underlying fetch() when the user cancels the chat request.
 */
function tokenToAbortSignal(token: vscode.CancellationToken): AbortSignal | undefined {
    if (!token) return undefined;
    const controller = new AbortController();
    token.onCancellationRequested(() => controller.abort());
    return controller.signal;
}