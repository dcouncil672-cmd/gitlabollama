// Extension entry point for the GitLab Web IDE (VS Code Web Extension host).
//
// This runs inside a Browser WebWorker. It registers the Ollama language model
// provider so Ollama models appear in the Web IDE chat model picker.
import * as vscode from 'vscode';
import { OllamaLanguageModelProvider } from './provider';
import { OllamaClient, OllamaModelTag } from './ollamaClient';

const ollamaVendor = 'ollama-models';

export function activate(context: vscode.ExtensionContext): void {
    const output = vscode.window.createOutputChannel('Ollama');
    const provider = new OllamaLanguageModelProvider(output);
    output.appendLine('Activated Ollama language model provider (GitLab Web IDE edition).');

    context.subscriptions.push(
        output,
        provider,
        vscode.lm.registerLanguageModelChatProvider(ollamaVendor, provider),
        vscode.commands.registerCommand('ollama.refreshModels', () => provider.refresh()),
        vscode.commands.registerCommand('ollama.diagnoseModels', () => diagnoseModels(output)),
    );
}

export function deactivate(): void {
    /* nothing to clean up */
}

async function diagnoseModels(output: vscode.OutputChannel): Promise<void> {
    output.show(true);
    output.appendLine('--- Diagnostics ---');
    const allVSCodeModels = await vscode.lm.selectChatModels();
    output.appendLine(`VS Code returned ${allVSCodeModels.length} total language model(s).`);
    for (const model of allVSCodeModels) {
        output.appendLine(`- ${model.vendor}/${model.id} (${model.name})`);
    }
    const ollamaVSCodeModels = allVSCodeModels.filter((m) => m.vendor === ollamaVendor);
    output.appendLine(`VS Code returned ${ollamaVSCodeModels.length} Ollama language model(s).`);

    const directModels = await listDirectOllamaModels(output);
    if (directModels.length > 0) {
        output.appendLine(`Direct Ollama API returned ${directModels.length} model(s):`);
        for (const model of directModels.slice(0, 20)) {
            output.appendLine(`- ${model}`);
        }
        if (directModels.length > 20) {
            output.appendLine(`... ${directModels.length - 20} more`);
        }
    }
    output.appendLine('--- End Diagnostics ---');
}

async function listDirectOllamaModels(output: vscode.OutputChannel): Promise<string[]> {
    const settings = vscode.workspace.getConfiguration('ollama');
    const endpoint = settings.get<string>('endpoint', 'https://ollama.wolkie.homes') || 'https://ollama.wolkie.homes';
    const headers = settings.get<Record<string, string>>('headers', {}) ?? {};
    const client = new OllamaClient({ host: endpoint, headers, fetch });
    try {
        const list = await client.list();
        return (list.models ?? [])
            .filter((m: OllamaModelTag): m is OllamaModelTag & { name: string } => typeof m.name === 'string' && m.name.length > 0)
            .map((m) => m.name);
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        output.appendLine(`Direct Ollama API failed at ${endpoint}: ${msg}`);
        return [];
    }
}