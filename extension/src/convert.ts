// Convert VS Code Language Model chat messages to Ollama API messages.
import * as vscode from 'vscode';
import type { OllamaChatRequestMessage, OllamaChatToolCall } from './ollamaClient';

// Re-exported so the rest of the extension uses a single message type definition.
export type OllamaMessage = OllamaChatRequestMessage;
export type { OllamaChatRequestMessage, OllamaChatToolCall };

export interface OllamaTool {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: unknown;
    };
}

export function toOllamaMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): OllamaMessage[] {
    const converted: OllamaMessage[] = [];
    for (const message of messages) {
        const text: string[] = [];
        const images: string[] = [];
        const toolCalls: OllamaMessage['tool_calls'] = [];
        const toolResults: OllamaMessage[] = [];

        for (const part of message.content) {
            if (part instanceof vscode.LanguageModelTextPart) {
                text.push(part.value);
            } else if (part instanceof vscode.LanguageModelDataPart) {
                if (part.mimeType.startsWith('image/')) {
                    // part.data is a Uint8Array in the web worker.
                    images.push(uint8ArrayToBase64(part.data));
                } else if (part.mimeType.startsWith('text/')) {
                    text.push(new TextDecoder().decode(part.data));
                }
            } else if (part instanceof vscode.LanguageModelToolCallPart) {
                toolCalls.push({
                    id: part.callId,
                    function: { name: part.name, arguments: part.input },
                });
            } else if (part instanceof vscode.LanguageModelToolResultPart) {
                toolResults.push({
                    role: 'tool',
                    content: toolResultContent(part),
                    tool_call_id: part.callId,
                });
            }
        }

        if (text.length > 0 || images.length > 0 || toolCalls.length > 0) {
            converted.push({
                role: roleToOllama(message.role),
                content: text.join('\n'),
                images: images.length > 0 ? images : undefined,
                tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
            });
        }
        converted.push(...toolResults);
    }
    return converted;
}

export function toOllamaTools(tools: readonly vscode.LanguageModelChatTool[] | undefined): OllamaTool[] {
    return (tools ?? []).map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema ?? {},
        },
    }));
}

function roleToOllama(role: vscode.LanguageModelChatMessageRole): OllamaMessage['role'] {
    if (role === vscode.LanguageModelChatMessageRole.Assistant) {
        return 'assistant';
    }
    // This API version only has User and Assistant roles. Treat anything else
    // (user messages, and any future system role) as 'user' for Ollama.
    return 'user';
}

function toolResultContent(part: vscode.LanguageModelToolResultPart): string {
    return part.content
        .map((item) => {
            if (item instanceof vscode.LanguageModelTextPart) {
                return item.value;
            }
            if (item instanceof vscode.LanguageModelDataPart && item.mimeType.startsWith('text/')) {
                return new TextDecoder().decode(item.data);
            }
            try {
                return JSON.stringify(item);
            } catch {
                return String(item);
            }
        })
        .join('\n');
}

// Browser-compatible base64 encoder for Uint8Array (no Node Buffer).
function uint8ArrayToBase64(data: Uint8Array): string {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
        binary += String.fromCharCode(...chunk);
    }
    // btoa is available in the web worker environment.
    return btoa(binary);
}