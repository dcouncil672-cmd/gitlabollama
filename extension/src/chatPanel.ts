// A self-contained webview-based chat panel for Ollama.
//
// The GitLab Web IDE's built-in chat view may not always be available or usable
// for third-party participants. This webview panel is a reliable fallback that
// works in any VS Code fork (webview panels are a core stable API). It runs its
// own HTML/CSS/JS chat UI inside a webview and posts messages back to the
// extension host, which calls Ollama via fetch and streams the response back.
import * as vscode from 'vscode';
import { OllamaClient, OllamaModelTag } from './ollamaClient';
import { toOllamaMessages, SimpleMessage } from './convert';
import { renderMarkdown } from './markdown';

const defaultOllamaURL = 'http://localhost:11434';

export class OllamaChatPanel {
    public static readonly viewType = 'ollamaChat';
    private static instance: OllamaChatPanel | undefined;

    private readonly panel: vscode.WebviewPanel;
    private readonly extensionUri: vscode.Uri;
    private readonly output: vscode.OutputChannel;
    private models: OllamaModelTag[] = [];
    private selectedModel: string | undefined;
    private history: SimpleMessage[] = [];
    private lastActiveEditor: vscode.TextEditor | undefined;
    private contentProviderRegistered = false;
    private disposables: vscode.Disposable[] = [];

    public static createOrShow(
        extensionUri: vscode.Uri,
        output: vscode.OutputChannel,
        models: OllamaModelTag[],
        selectedModel: string | undefined,
    ): OllamaChatPanel {
        if (OllamaChatPanel.instance) {
            OllamaChatPanel.instance.panel.reveal(vscode.ViewColumn.Active);
            return OllamaChatPanel.instance;
        }
        const panel = vscode.window.createWebviewPanel(
            OllamaChatPanel.viewType,
            'Ollama Chat',
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
            },
        );
        OllamaChatPanel.instance = new OllamaChatPanel(panel, extensionUri, output, models, selectedModel);
        return OllamaChatPanel.instance;
    }

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        output: vscode.OutputChannel,
        models: OllamaModelTag[],
        selectedModel: string | undefined,
    ) {
        this.panel = panel;
        this.extensionUri = extensionUri;
        this.output = output;
        this.models = models;
        this.selectedModel = selectedModel;
        this.updateHtml();

        // Track the last active text editor so "Active Editor" works even when
        // the webview panel has taken focus away from the editor.
        this.lastActiveEditor = vscode.window.activeTextEditor;
        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor((editor) => {
                if (editor) this.lastActiveEditor = editor;
            }),
        );

        this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

        this.panel.webview.onDidReceiveMessage(
            async (msg) => {
                if (msg.type === 'send') {
                    await this.handleSend(msg.text as string, (msg.files as Array<{ name: string; content: string }>) ?? []);
                } else if (msg.type === 'clear') {
                    this.history = [];
                    this.postMessage({ type: 'cleared' });
                } else if (msg.type === 'selectModel') {
                    await this.handleSelectModel();
                } else if (msg.type === 'attachFile') {
                    await this.handleAttachFile();
                } else if (msg.type === 'attachActiveEditor') {
                    await this.handleAttachActiveEditor();
                } else if (msg.type === 'attachSelection') {
                    await this.handleAttachSelection();
                } else if (msg.type === 'applyChanges') {
                    await this.handleApplyChanges(msg.files as Array<{ name: string; content: string }>, msg.response as string);
                }
            },
            null,
            this.disposables,
        );
    }

    public updateModels(models: OllamaModelTag[], selectedModel: string | undefined): void {
        this.models = models;
        if (selectedModel) this.selectedModel = selectedModel;
        if (!this.selectedModel && models.length > 0) this.selectedModel = models[0].name;
        this.postMessage({ type: 'models', models: this.models.map((m) => m.name), selected: this.selectedModel });
    }

    private async handleSend(text: string, files: Array<{ name: string; path?: string; content: string; selectionStart?: number; selectionEnd?: number }>): Promise<void> {
        if (!text.trim()) return;

        // Build the user content: if files are attached, include their contents as context
        let userContent = text;
        if (files.length > 0) {
            const fileBlocks = files.map((f) => {
                const isSelection = f.selectionStart !== undefined && f.selectionEnd !== undefined;
                const header = isSelection
                    ? `// File: ${f.path || f.name} (selected lines ${f.selectionStart! + 1}-${f.selectionEnd! + 1})`
                    : `// File: ${f.path || f.name}`;
                return `\n\n\`\`\`\n${header}\n${f.content}\n\`\`\``;
            }).join('');
            userContent = `${text}\n\n--- Attached file context ---${fileBlocks}`;
            // Build the system prompt based on whether any files are selection-based
            const hasSelections = files.some(f => f.selectionStart !== undefined);
            const fileList = files.map(f => {
                const isSel = f.selectionStart !== undefined;
                return isSel
                    ? `${f.path || f.name} (lines ${f.selectionStart! + 1}-${f.selectionEnd! + 1})`
                    : f.path || f.name;
            }).join(', ');

            const promptParts = [
                `You have been given the following file(s) as context: ${fileList}.`,
                `When you suggest changes to a file, output the updated code in a code block.`,
                `The FIRST line of the code block MUST be: // File: <full-path>`,
                `where <full-path> is the exact file path as shown above (e.g. // File: ${files[0].path || files[0].name}).`,
                `Do NOT use just the filename - always use the full relative path.`,
            ];

            if (hasSelections) {
                promptParts.push(
                    `IMPORTANT: Some file context above shows only SELECTED LINES (marked with "(selected lines X-Y)").`,
                    `When suggesting changes for a selection, output ONLY the replacement code for those selected lines, NOT the entire file.`,
                    `The replacement code will be spliced into the original file at the selected line range.`,
                    `Do NOT include line numbers in your output.`,
                    `CRITICAL: In your // File: header, use ONLY the file path (e.g. // File: src/example.ts).`,
                    `Do NOT include "(selected lines...)" in the // File: header - just the path.`,
                );
            } else {
                promptParts.push(
                    `Output the complete file content with your changes applied, not just a diff or snippet.`,
                );
            }
            promptParts.push(
                `Example format:`,
                '```',
                `// File: src/example.ts`,
                `// code here...`,
                '```',
            );
            const systemPrompt = promptParts.join('\n');
            // Check if history already has a system message, replace it; otherwise prepend
            const existingSystemIdx = this.history.findIndex((m) => m.role === 'system');
            if (existingSystemIdx >= 0) {
                this.history[existingSystemIdx] = { role: 'system', content: systemPrompt };
            } else {
                this.history.unshift({ role: 'system', content: systemPrompt });
            }
            this.output.appendLine(`Ollama webview chat: including ${files.length} file(s) as context.`);
        }

        this.history.push({ role: 'user', content: userContent });
        // Show only the user's text (not the file dump) in the UI
        this.postMessage({ type: 'userMessage', text, files: files.map((f) => f.name) });

        const settings = vscode.workspace.getConfiguration('ollama');
        const endpoint = settings.get<string>('endpoint', defaultOllamaURL) || defaultOllamaURL;
        const headers = settings.get<Record<string, string>>('headers', {}) ?? {};

        if (!this.selectedModel) {
            if (this.models.length === 0) {
                this.postMessage({ type: 'error', text: `No models found at ${endpoint}. Check the Ollama output channel.` });
                return;
            }
            this.selectedModel = this.models[0].name;
        }

        this.postMessage({ type: 'streamStart', model: this.selectedModel });
        this.output.appendLine(`Ollama webview chat: sending to ${this.selectedModel} at ${endpoint}.`);

        const client = new OllamaClient({ host: endpoint, headers, fetch });
        try {
            const stream = client.chat({
                model: this.selectedModel,
                messages: toOllamaMessages(this.history),
                stream: true,
            });
            let full = '';
            for await (const chunk of stream) {
                const c = chunk.message?.content;
                if (c) {
                    full += c;
                    this.postMessage({ type: 'streamChunk', text: c });
                }
            }
            this.history.push({ role: 'assistant', content: full });
            // Check if the response contains code blocks that could be applied to files
            const canApply = files.length > 0 && this.responseHasCodeBlocks(full);
            // Send rendered markdown HTML to the webview for final display
            // Include the raw response and attached files so the webview can offer "Apply Changes"
            this.postMessage({ type: 'streamEnd', html: renderMarkdown(full), rawResponse: full, files: files, canApply });
        } catch (streamError) {
            // Streaming may fail in some WebWorker/CSP environments even when a
            // simple request works. Retry once with stream:false (single JSON
            // response, no ReadableStream needed).
            this.output.appendLine(`Ollama webview chat: stream failed (${streamError instanceof Error ? streamError.message : String(streamError)}), retrying non-streaming...`);
            try {
                const ns = await client.chat({
                    model: this.selectedModel,
                    messages: toOllamaMessages(this.history),
                    stream: false,
                });
                // Non-streaming: consume the single chunk.
                let full = '';
                for await (const chunk of ns) {
                    const c = chunk.message?.content;
                    if (c) { full += c; this.postMessage({ type: 'streamChunk', text: c }); }
                }
                this.history.push({ role: 'assistant', content: full });
                const canApply = files.length > 0 && this.responseHasCodeBlocks(full);
                this.postMessage({ type: 'streamEnd', html: renderMarkdown(full), rawResponse: full, files: files, canApply });
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.output.appendLine(`Ollama webview chat error: ${msg}`);
                this.postMessage({ type: 'error', text: `Failed to reach Ollama at ${endpoint}. ${msg}` });
                this.postMessage({ type: 'streamEnd' });
            }
        }
    }

    private responseHasCodeBlocks(response: string): boolean {
        // Check for code blocks with // File: headers
        const codeBlockRe = /```(?:\w+)?\s*\n\/\/\s*(?:File|file|FILE):\s*(.+?)\n([\s\S]*?)```/g;
        if (codeBlockRe.test(response)) return true;
        // Fallback: single code block (for single-file case)
        const simpleBlockRe = /```(?:\w+)?\s*\n([\s\S]*?)```/g;
        let count = 0;
        let m;
        while ((m = simpleBlockRe.exec(response)) !== null) { count++; }
        return count >= 1;
    }

    private async handleAttachFile(): Promise<void> {
        // Use workspace.fs.readDirectory to walk the workspace tree.
        // findFiles does not work in the GitLab Web IDE's virtual filesystem.
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            vscode.window.showInformationMessage('Ollama: No workspace folders found.');
            return;
        }

        const allFiles: { name: string; uri: vscode.Uri }[] = [];
        const ignoredDirs = new Set(['node_modules', '.git', 'dist', '.vscode', 'out', 'build', '__pycache__']);

        async function walk(dirUri: vscode.Uri, prefix: string, depth: number): Promise<void> {
            if (depth > 4 || allFiles.length > 500) return; // safety limits
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(dirUri);
            } catch {
                return; // can't read this directory, skip it
            }
            for (const [name, type] of entries) {
                const uri = vscode.Uri.joinPath(dirUri, name);
                const relativeName = prefix ? `${prefix}/${name}` : name;
                if (type === vscode.FileType.Directory) {
                    if (!ignoredDirs.has(name)) {
                        await walk(uri, relativeName, depth + 1);
                    }
                } else if (type === vscode.FileType.File) {
                    allFiles.push({ name: relativeName, uri });
                }
            }
        }

        for (const folder of workspaceFolders) {
            await walk(folder.uri, '', 0);
        }

        if (allFiles.length === 0) {
            vscode.window.showInformationMessage('Ollama: No files found in the workspace.');
            return;
        }

        allFiles.sort((a, b) => a.name.localeCompare(b.name));
        const items = allFiles.map((f) => ({
            label: f.name,
            description: '',
            uri: f.uri,
        }));
        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: `Select a file to include as context (${allFiles.length} files found)`,
            matchOnDescription: false,
            matchOnDetail: false,
        });
        if (!picked) return;
        await this.sendFileToWebview(picked.uri);
    }

    private async handleAttachActiveEditor(): Promise<void> {
        // When the webview panel has focus, activeTextEditor becomes undefined.
        // Fall back to the last known active editor.
        const editor = vscode.window.activeTextEditor ?? this.lastActiveEditor;
        if (!editor) {
            vscode.window.showInformationMessage('Ollama: No active editor open. Open a file first, then try again.');
            return;
        }
        await this.sendFileToWebview(editor.document.uri, editor.document.getText());
    }

    private async handleAttachSelection(): Promise<void> {
        // Same fallback as handleAttachActiveEditor.
        const editor = vscode.window.activeTextEditor ?? this.lastActiveEditor;
        if (!editor || editor.selection.isEmpty) {
            vscode.window.showInformationMessage('Ollama: No text selected in the active editor.');
            return;
        }
        const text = editor.document.getText(editor.selection);
        const fileName = vscode.workspace.asRelativePath(editor.document.uri);
        const fullFileContent = editor.document.getText();
        const startLine = editor.selection.start.line;
        const endLine = editor.selection.end.line;
        this.postMessage({
            type: 'fileAttached',
            name: `${fileName} (selection: lines ${startLine + 1}-${endLine + 1})`,
            path: fileName,
            content: text,
            fullFileContent,
            selectionStart: startLine,
            selectionEnd: endLine,
        });
    }

    private async sendFileToWebview(uri: vscode.Uri, contentOverride?: string): Promise<void> {
        let content: string;
        if (contentOverride !== undefined) {
            content = contentOverride;
        } else {
            const bytes = await vscode.workspace.fs.readFile(uri);
            content = new TextDecoder().decode(bytes);
        }
        const name = vscode.workspace.asRelativePath(uri);
        this.postMessage({ type: 'fileAttached', name, path: name, content });
    }

    private async handleApplyChanges(files: Array<{ name: string; path?: string; content: string; fullFileContent?: string; selectionStart?: number; selectionEnd?: number }>, response: string): Promise<void> {
        if (files.length === 0 || !response) {
            vscode.window.showInformationMessage('Ollama: No files or response to apply.');
            return;
        }

        // Extract code blocks from the LLM response
        // Matches ```\n// File: path\n...code...\n``` or ```lang\n// File: path\n...```
        const codeBlockRe = /```(?:\w+)?\s*\n\/\/\s*(?:File|file|FILE):\s*(.+?)\n([\s\S]*?)```/g;
        const matches: { fileName: string; newContent: string }[] = [];
        let match;
        while ((match = codeBlockRe.exec(response)) !== null) {
            // Strip any "(selected lines X-Y)" suffix the LLM may have included
            let fileName = match[1].trim();
            fileName = fileName.replace(/\s*\(selected lines.*\)\s*$/, '').trim();
            const newContent = match[2].trimEnd();
            matches.push({ fileName, newContent });
        }

        if (matches.length === 0) {
            // Fallback: if the response has a single code block and we have a single file,
            // assume the code block is the new file content
            const simpleBlockRe = /```(?:\w+)?\s*\n([\s\S]*?)```/g;
            const simpleMatches: string[] = [];
            let sm;
            while ((sm = simpleBlockRe.exec(response)) !== null) {
                simpleMatches.push(sm[1].trimEnd());
            }
            if (simpleMatches.length === 1 && files.length === 1) {
                matches.push({ fileName: files[0].path || files[0].name, newContent: simpleMatches[0] });
            }
        }

        if (matches.length === 0) {
            vscode.window.showInformationMessage('Ollama: No code blocks with file references found in the response.');
            return;
        }

        this.output.appendLine(`Ollama: applying ${matches.length} file change(s) from LLM response.`);

        for (const { fileName, newContent } of matches) {
            // Find the matching attached file (by clean path, not display name)
            // Also try matching by basename (LLM may output just "foo.ts" instead of "src/foo.ts")
            const attachedFile = files.find(f => {
                const fp = f.path || f.name;
                if (fp === fileName || fp.endsWith(fileName) || fileName.endsWith(fp)) return true;
                // Try basename match: get the last segment of each path
                const fileBase = fp.split('/').pop() || fp;
                const nameBase = fileName.split('/').pop() || fileName;
                return fileBase === nameBase;
            });
            const originalContent = attachedFile?.content ?? '';

            // Determine the clean file path to search for in the workspace
            // Prefer the attached file's path; fall back to the LLM's fileName
            const cleanPath = attachedFile?.path || fileName;

            // Find the file URI in the workspace
            const wsFolders = vscode.workspace.workspaceFolders;
            if (!wsFolders) {
                vscode.window.showWarningMessage('Ollama: No workspace folder open.');
                return;
            }

            let fileUri: vscode.Uri | undefined;
            // First try the clean path directly
            for (const folder of wsFolders) {
                const uri = vscode.Uri.joinPath(folder.uri, cleanPath);
                try {
                    await vscode.workspace.fs.stat(uri);
                    fileUri = uri;
                    break;
                } catch {
                    // File not found at this path, try next folder
                }
            }
            // If not found, try searching by basename using workspace.fs.readDirectory
            if (!fileUri) {
                const basename = cleanPath.split('/').pop() || cleanPath;
                this.output.appendLine(`Ollama: exact path "${cleanPath}" not found, searching for "${basename}"...`);
                for (const folder of wsFolders) {
                    fileUri = await this.findFileByName(folder.uri, basename);
                    if (fileUri) break;
                }
            }

            if (!fileUri) {
                vscode.window.showWarningMessage(`Ollama: Could not find file "${cleanPath}" in the workspace.`);
                continue;
            }

            // Build the modified content
            let modifiedContent: string;
            if (attachedFile && attachedFile.selectionStart !== undefined && attachedFile.selectionEnd !== undefined && attachedFile.fullFileContent !== undefined) {
                // Selection-based change: only replace the selected lines in the full file
                const fileLines = attachedFile.fullFileContent.split('\n');
                const newLines = newContent.split('\n');
                // Replace lines from selectionStart to selectionEnd (0-indexed, inclusive)
                fileLines.splice(attachedFile.selectionStart, attachedFile.selectionEnd - attachedFile.selectionStart + 1, ...newLines);
                modifiedContent = fileLines.join('\n');
                this.output.appendLine(`Ollama: applying selection-based change to ${cleanPath} (lines ${attachedFile.selectionStart + 1}-${attachedFile.selectionEnd + 1}).`);
            } else {
                // Full file replacement
                modifiedContent = newContent;
            }

            // Show a diff view: original vs modified
            const originalUri = fileUri;
            const modifiedUri = fileUri.with({ scheme: 'ollama-modified', query: encodeURIComponent(modifiedContent) });

            // Register a content provider for the modified scheme
            if (!this.contentProviderRegistered) {
                this.contentProviderRegistered = true;
                this.disposables.push(
                    vscode.workspace.registerTextDocumentContentProvider('ollama-modified', {
                        provideTextDocumentContent: (uri: vscode.Uri) => {
                            return decodeURIComponent(uri.query);
                        },
                    }),
                );
            }

            // Show the diff
            const diffLabel = attachedFile && attachedFile.selectionStart !== undefined
                ? `Ollama: ${cleanPath} (Review Selection Changes)`
                : `Ollama: ${cleanPath} (Review Changes)`;
            await vscode.commands.executeCommand('vscode.diff', originalUri, modifiedUri, diffLabel);
        }

        vscode.window.showInformationMessage(`Ollama: Opened ${matches.length} diff view(s). Apply changes in the diff editor if you're happy with them.`);
    }

    private async findFileByName(dirUri: vscode.Uri, name: string, depth = 0): Promise<vscode.Uri | undefined> {
        if (depth > 5) return undefined;
        const ignored = new Set(['node_modules', '.git', 'dist', '.vscode', 'out', 'build', '__pycache__']);
        let entries: [string, vscode.FileType][];
        try {
            entries = await vscode.workspace.fs.readDirectory(dirUri);
        } catch {
            return undefined;
        }
        for (const [entryName, type] of entries) {
            if (type === vscode.FileType.Directory) {
                if (ignored.has(entryName)) continue;
                const found = await this.findFileByName(vscode.Uri.joinPath(dirUri, entryName), name, depth + 1);
                if (found) return found;
            } else if (type === vscode.FileType.File && entryName === name) {
                return vscode.Uri.joinPath(dirUri, entryName);
            }
        }
        return undefined;
    }

    private async handleSelectModel(): Promise<void> {
        if (this.models.length === 0) {
            vscode.window.showWarningMessage('Ollama: no models available. Run Ollama: Refresh Models first.');
            return;
        }
        const items = this.models.map((m) => ({
            label: m.name,
            description: m.details?.parameter_size ?? '',
            picked: m.name === this.selectedModel,
        }));
        const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select an Ollama model' });
        if (picked) {
            this.selectedModel = picked.label;
            this.postMessage({ type: 'models', models: this.models.map((m) => m.name), selected: this.selectedModel });
            this.output.appendLine(`Ollama webview chat: selected model ${this.selectedModel}.`);
        }
    }

    private postMessage(msg: unknown): void {
        this.panel.webview.postMessage(msg);
    }

    private updateHtml(): void {
        this.panel.webview.html = this.getHtml();
    }

    private getHtml(): string {
        const modelNames = this.models.map((m) => m.name);
        return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Ollama Chat</title>
<style>
  :root { color-scheme: light dark; }
  body {
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground, inherit);
    background: var(--vscode-editor-background, inherit);
    margin: 0; display: flex; flex-direction: column; height: 100vh;
  }
  #header {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border, #ccc);
  }
  #modelBtn {
    background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff);
    border: none; padding: 4px 10px; border-radius: 2px; cursor: pointer; font-size: 12px;
  }
  #clearBtn {
    background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff);
    border: none; padding: 4px 10px; border-radius: 2px; cursor: pointer; font-size: 12px; margin-left: auto;
  }
  #messages {
    flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
  }
  .msg { padding: 8px 12px; border-radius: 6px; white-space: pre-wrap; word-wrap: break-word; max-width: 90%; }
  .user { background: var(--vscode-input-background, #2a2a2a); align-self: flex-end; }
  .assistant { background: var(--vscode-editor-inactive-selection-background, #1e1e1e); align-self: flex-start; }
  .error { background: rgba(255,0,0,0.15); color: var(--vscode-errorForeground, #f48771); align-self: flex-start; border: 1px solid var(--vscode-inputValidation-errorBorder, #f48771); }
  .meta { font-size: 11px; opacity: 0.6; margin-bottom: 4px; }
  #inputbar {
    display: flex; gap: 8px; padding: 8px 12px;
    border-top: 1px solid var(--vscode-panel-border, #ccc);
  }
  #input {
    flex: 1; resize: none; min-height: 60px; max-height: 200px;
    background: var(--vscode-input-background, inherit); color: var(--vscode-input-foreground, inherit);
    border: 1px solid var(--vscode-input-border, #3c3c3c); border-radius: 4px; padding: 8px;
    font-family: inherit; font-size: inherit;
  }
  #send {
    background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff);
    border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-size: 13px;
  }
  #send:disabled { opacity: 0.5; cursor: default; }
  .cursor::after { content: '|'; animation: blink 1s step-start infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  #filebar { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 12px; }
  .filechip {
    display: inline-flex; align-items: center; gap: 4px;
    background: var(--vscode-badge-background, #4d4d4d); color: var(--vscode-badge-foreground, #fff);
    border-radius: 10px; padding: 2px 8px; font-size: 11px; cursor: default;
  }
  .filechip .remove { cursor: pointer; opacity: 0.6; font-weight: bold; }
  .filechip .remove:hover { opacity: 1; }
  #toolbar { display: flex; gap: 4px; padding: 4px 12px; }
  .toolbtn {
    background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff);
    border: none; padding: 2px 8px; border-radius: 2px; cursor: pointer; font-size: 11px;
  }
  .filelabel { font-size: 11px; opacity: 0.6; margin-bottom: 2px; }
  /* Markdown rendered HTML inside assistant messages */
  .msg.assistant .body p { margin: 4px 0; }
  .msg.assistant .body h1, .msg.assistant .body h2, .msg.assistant .body h3 { margin: 8px 0 4px; font-weight: 600; }
  .msg.assistant .body h1 { font-size: 1.4em; }
  .msg.assistant .body h2 { font-size: 1.25em; }
  .msg.assistant .body h3 { font-size: 1.1em; }
  .msg.assistant .body ul, .msg.assistant .body ol { margin: 4px 0; padding-left: 20px; }
  .msg.assistant .body li { margin: 2px 0; }
  .msg.assistant .body code {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: var(--vscode-editor-font-size, 12px);
    background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.1));
    padding: 1px 4px; border-radius: 3px;
  }
  .msg.assistant .body pre {
    background: var(--vscode-textCodeBlock-background, rgba(127,127,127,0.15));
    border: 1px solid var(--vscode-panel-border, #444);
    border-radius: 4px; padding: 8px 12px; overflow-x: auto;
    margin: 6px 0; white-space: pre;
  }
  .msg.assistant .body pre code { background: none; padding: 0; white-space: pre; }
  .msg.assistant .body blockquote {
    border-left: 3px solid var(--vscode-textBlockQuote-border, #555);
    margin: 6px 0; padding: 2px 12px; opacity: 0.8;
  }
  .msg.assistant .body a { color: var(--vscode-textLink-foreground, #4daafc); }
  .msg.assistant .body table { border-collapse: collapse; margin: 6px 0; }
  .msg.assistant .body th, .msg.assistant .body td { border: 1px solid var(--vscode-panel-border, #444); padding: 4px 8px; }
  .msg.assistant .body hr { border: none; border-top: 1px solid var(--vscode-panel-border, #444); margin: 8px 0; }
  .msg.assistant .body strong { font-weight: 700; }
  .msg.assistant .body em { font-style: italic; }
</style>
</head>
<body>
  <div id="header">
    <button id="modelBtn" title="Select model">Model: loading...</button>
    <button id="clearBtn" title="Clear conversation">Clear</button>
  </div>
  <div id="messages"></div>
  <div id="filebar"></div>
  <div id="toolbar">
    <button class="toolbtn" id="attachFileBtn" title="Attach a file from the workspace">[+] Attach File</button>
    <button class="toolbtn" id="attachActiveBtn" title="Include the current open file">[F] Active Editor</button>
    <button class="toolbtn" id="attachSelectionBtn" title="Include the selected text">[S] Selection</button>
  </div>
  <div id="inputbar">
    <textarea id="input" placeholder="Message Ollama...  (Ctrl+Enter to send)"></textarea>
    <button id="send">Send</button>
  </div>
<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById('messages');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const modelBtn = document.getElementById('modelBtn');
  const clearBtn = document.getElementById('clearBtn');
  let currentAssistantEl = null;
  let currentRawText = '';
  let streaming = false;
  let attachedFiles = [];

  function setStreaming(on) {
    streaming = on;
    sendBtn.disabled = on;
    if (on) sendBtn.textContent = '...'; else sendBtn.textContent = 'Send';
  }

  function addMsg(role, text) {
    const div = document.createElement('div');
    div.className = 'msg ' + role;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return div;
  }

  function addMsgWithFiles(role, text, fileNames) {
    const div = document.createElement('div');
    div.className = 'msg ' + role;
    if (fileNames && fileNames.length > 0) {
      const fileLabel = document.createElement('div');
      fileLabel.className = 'filelabel';
      fileLabel.textContent = '[+] ' + fileNames.join(', ');
      div.appendChild(fileLabel);
      const body = document.createElement('span'); body.className = 'body';
      body.textContent = text;
      div.appendChild(body);
    } else {
      div.textContent = text;
    }
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return div;
  }

  function renderFileChips() {
    const filebar = document.getElementById('filebar');
    filebar.innerHTML = '';
    attachedFiles.forEach((f, i) => {
      const chip = document.createElement('span');
      chip.className = 'filechip';
      chip.textContent = '[+] ' + f.name + ' ';
      const remove = document.createElement('span');
      remove.className = 'remove';
      remove.textContent = 'x';
      remove.addEventListener('click', () => {
        attachedFiles.splice(i, 1);
        renderFileChips();
      });
      chip.appendChild(remove);
      filebar.appendChild(chip);
    });
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'models') {
      modelBtn.textContent = 'Model: ' + (msg.selected || '(none)');
    } else if (msg.type === 'userMessage') {
      addMsgWithFiles('user', msg.text, msg.files);
    } else if (msg.type === 'fileAttached') {
      attachedFiles.push({
        name: msg.name,
        path: msg.path || msg.name,
        content: msg.content,
        fullFileContent: msg.fullFileContent,
        selectionStart: msg.selectionStart,
        selectionEnd: msg.selectionEnd
      });
      renderFileChips();
    } else if (msg.type === 'streamStart') {
      currentAssistantEl = document.createElement('div');
      currentAssistantEl.className = 'msg assistant cursor';
      const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = msg.model;
      currentAssistantEl.appendChild(meta);
      const body = document.createElement('span'); body.className = 'body';
      currentAssistantEl.appendChild(body);
      currentRawText = '';
      messagesEl.appendChild(currentAssistantEl);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      setStreaming(true);
    } else if (msg.type === 'streamChunk') {
      if (currentAssistantEl) {
        currentAssistantEl.querySelector('.body').textContent += msg.text;
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    } else if (msg.type === 'streamEnd') {
      if (currentAssistantEl) {
        currentAssistantEl.classList.remove('cursor');
        // Swap from raw text to rendered markdown HTML
        if (msg.html) {
          currentAssistantEl.querySelector('.body').innerHTML = msg.html;
        }
        // Show "Apply Changes" button only if the host detected code blocks
        if (msg.canApply && msg.files && msg.files.length > 0 && msg.rawResponse) {
          var applyBar = document.createElement('div');
          applyBar.style.cssText = 'margin-top:6px;';
          var applyBtn = document.createElement('button');
          applyBtn.textContent = '[Apply Changes to Files]';
          applyBtn.style.cssText = 'background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border:none;padding:4px 12px;border-radius:3px;cursor:pointer;font-size:12px;';
          applyBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'applyChanges', files: msg.files, response: msg.rawResponse });
          });
          applyBar.appendChild(applyBtn);
          currentAssistantEl.appendChild(applyBar);
        }
      }
      currentRawText = '';
      currentAssistantEl = null;
      setStreaming(false);
    } else if (msg.type === 'error') {
      addMsg('error', 'ERROR: ' + msg.text);
      setStreaming(false);
    } else if (msg.type === 'cleared') {
      messagesEl.innerHTML = '';
      attachedFiles = [];
      renderFileChips();
    }
  });

  function send() {
    const text = inputEl.value.trim();
    if (!text || streaming) return;
    vscode.postMessage({ type: 'send', text, files: attachedFiles });
    inputEl.value = '';
    attachedFiles = [];
    renderFileChips();
  }

  sendBtn.addEventListener('click', send);
  inputEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send(); }
  });
  modelBtn.addEventListener('click', () => vscode.postMessage({ type: 'selectModel' }));
  clearBtn.addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
  document.getElementById('attachFileBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachFile' }));
  document.getElementById('attachActiveBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachActiveEditor' }));
  document.getElementById('attachSelectionBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachSelection' }));
  inputEl.focus();
</script>
</body>
</html>`;
    }

    public dispose(): void {
        OllamaChatPanel.instance = undefined;
        this.panel.dispose();
        while (this.disposables.length) {
            const d = this.disposables.pop();
            if (d) d.dispose();
        }
    }
}
