// Convert simple {role, content} messages to Ollama API messages.
// The chat participant only deals with text (no VS Code LanguageModel parts),
// so this is much simpler than the language-model-provider version.
import type { OllamaChatRequestMessage } from './ollamaClient';

export interface SimpleMessage {
    role: 'user' | 'assistant' | 'system';
    content: string;
}

export function toOllamaMessages(messages: readonly SimpleMessage[]): OllamaChatRequestMessage[] {
    return messages.map((m) => ({
        role: m.role,
        content: m.content,
    }));
}