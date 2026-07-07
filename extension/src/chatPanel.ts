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

    public static getInstance(): OllamaChatPanel | undefined {
        return OllamaChatPanel.instance;
    }

    private readonly panel: vscode.WebviewPanel;
    private readonly extensionUri: vscode.Uri;
    private readonly context: vscode.ExtensionContext;
    private readonly output: vscode.OutputChannel;
    private models: OllamaModelTag[] = [];
    private selectedModel: string | undefined;
    private history: SimpleMessage[] = [];
    private lastActiveEditor: vscode.TextEditor | undefined;
    private contentProviderRegistered = false;
    private currentAbortController: AbortController | undefined;
    private disposables: vscode.Disposable[] = [];

    public static createOrShow(
        extensionUri: vscode.Uri,
        context: vscode.ExtensionContext,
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
        OllamaChatPanel.instance = new OllamaChatPanel(panel, extensionUri, context, output, models, selectedModel);
        return OllamaChatPanel.instance;
    }

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        context: vscode.ExtensionContext,
        output: vscode.OutputChannel,
        models: OllamaModelTag[],
        selectedModel: string | undefined,
    ) {
        this.panel = panel;
        this.extensionUri = extensionUri;
        this.context = context;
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
                    this.saveCurrentSession();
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
                } else if (msg.type === 'applySingleChange') {
                    await this.handleApplySingleChange(msg.codeBlock as { fileName: string; newContent: string; isNew: boolean }, msg.files as Array<{ name: string; path?: string; content: string; fullFileContent?: string; selectionStart?: number; selectionEnd?: number }>);
                } else if (msg.type === 'cancel') {
                    this.handleCancel();
                } else if (msg.type === 'newSession') {
                    await this.handleNewSession();
                } else if (msg.type === 'loadSession') {
                    await this.handleLoadSession(msg.sessionId as string);
                } else if (msg.type === 'deleteSession') {
                    await this.handleDeleteSession(msg.sessionId as string);
                } else if (msg.type === 'ready') {
                    await this.handleWebviewReady();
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
            // Add instruction for creating new files (scaffolding)
            promptParts.push(
                `If the user asks you to create new files, scaffold a project, or generate new code that doesn't exist yet,`,
                `output each new file in its own code block with // File: <full-relative-path> as the header.`,
                `Use the full relative path from the workspace root (e.g. // File: src/components/Button.tsx).`,
                `Each new file will be created automatically when the user clicks "Create New File".`,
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
        } else {
            // No files attached - add a system prompt for scaffolding support
            const systemPrompt = [
                `You are an AI coding assistant in a VS Code web IDE.`,
                `If the user asks you to create new files, scaffold a project, or generate new code,`,
                `output each new file in its own code block with // File: <full-relative-path> as the header.`,
                `Use the full relative path from the workspace root (e.g. // File: src/components/Button.tsx).`,
                `Each new file will be created automatically when the user clicks the "Create New File" button.`,
                `When modifying existing files is requested, always include // File: <path> header in the code block.`,
            ].join('\n');
            const existingSystemIdx = this.history.findIndex((m) => m.role === 'system');
            if (existingSystemIdx >= 0) {
                this.history[existingSystemIdx] = { role: 'system', content: systemPrompt };
            } else {
                this.history.unshift({ role: 'system', content: systemPrompt });
            }
        }

        this.history.push({ role: 'user', content: userContent });
        // Show only the user's text (not the file dump) in the UI
        this.postMessage({ type: 'userMessage', text, files: files.map((f) => f.name) });

        const settings = vscode.workspace.getConfiguration('ollama');
        const endpoint = settings.get<string>('endpoint', defaultOllamaURL) ?? defaultOllamaURL;
        // Build headers, injecting API key from per-endpoint storage as Authorization if available
        const headers: Record<string, string> = {};
        const customHeaders = settings.get<Record<string, string>>('headers', {}) ?? {};
        for (const [key, value] of Object.entries(customHeaders)) {
            headers[key] = value;
        }
        // Get API key for this specific endpoint
        const stateKey = 'ollama.apiKey.' + endpoint.replace(/[^a-zA-Z0-9]/g, '_');
        let apiKey = await this.context.secrets.get(stateKey) ?? '';
        if (!apiKey) {
            apiKey = this.context.globalState.get<string>(stateKey, '') ?? '';
        }
        if (apiKey && !headers['Authorization'] && !headers['authorization']) {
            headers['Authorization'] = `Bearer ${apiKey}`;
        }

        if (!this.selectedModel) {
            if (this.models.length === 0) {
                this.postMessage({ type: 'error', text: `No models found at ${endpoint}. Check the Ollama output channel.` });
                return;
            }
            this.selectedModel = this.models[0].name;
        }

        this.postMessage({ type: 'streamStart', model: this.selectedModel });
        this.output.appendLine(`Ollama webview chat: sending to ${this.selectedModel} at ${endpoint}.`);

        // Set up abort controller for cancellation
        this.currentAbortController = new AbortController();
        const apiFormat = vscode.workspace.getConfiguration('ollama').get<'ollama' | 'openai'>('apiFormat', 'ollama') ?? 'ollama';
        const client = new OllamaClient({ host: endpoint, headers, fetch, signal: this.currentAbortController.signal, apiFormat });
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
            // Extract per-code-block changes and send to webview
            const codeBlocks = this.extractCodeBlocks(full, files);
            const canApply = codeBlocks.length > 0;
            // Send rendered markdown HTML to the webview for final display
            // Include the raw response and attached files so the webview can offer "Apply Changes"
            this.postMessage({ type: 'streamEnd', html: renderMarkdown(full), rawResponse: full, files: files, canApply, codeBlocks });
            this.saveCurrentSession();
        } catch (streamError) {
            // If user cancelled, don't retry
            if (streamError instanceof Error && streamError.name === 'AbortError') {
                this.currentAbortController = undefined;
                this.postMessage({ type: 'streamEnd' });
                return;
            }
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
                const codeBlocks = this.extractCodeBlocks(full, files);
                const canApply = codeBlocks.length > 0;
                this.postMessage({ type: 'streamEnd', html: renderMarkdown(full), rawResponse: full, files: files, canApply, codeBlocks });
                this.saveCurrentSession();
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.output.appendLine(`Ollama webview chat error: ${msg}`);
                this.postMessage({ type: 'error', text: `Failed to reach Ollama at ${endpoint}. ${msg}` });
                this.postMessage({ type: 'streamEnd' });
            }
        }
        this.currentAbortController = undefined;
    }

    private extractCodeBlocks(response: string, files: Array<{ name: string; path?: string; content: string }>): Array<{ fileName: string; newContent: string; isNew: boolean }> {
        const results: { fileName: string; newContent: string; isNew: boolean }[] = [];
        // Preprocess: normalize "// File: <path>" headers that appear OUTSIDE code fences
        // (on the line before ```) to be INSIDE the fence.
        // Some LLMs (e.g. qwen3-coder) put the header outside, others inside.
        const normalized = response.replace(/(\/\/\s*(?:File|file|FILE):\s*[^\n]+)\n(```)/g, '$2\n$1\n');
        // Match code blocks with // File: headers (inside fence, after normalization)
        const codeBlockRe = /```(?:\w+)?\s*\n\/\/\s*(?:File|file|FILE):\s*(.+?)\n([\s\S]*?)```/g;
        let match;
        while ((match = codeBlockRe.exec(normalized)) !== null) {
            let fileName = match[1].trim();
            fileName = fileName.replace(/\s*\(selected lines.*\)\s*$/, '').trim();
            const newContent = match[2].trimEnd();
            results.push({ fileName, newContent, isNew: false });
        }
        if (results.length === 0) {
            // Fallback: single code block + single file
            const simpleBlockRe = /```(?:\w+)?\s*\n([\s\S]*?)```/g;
            const simpleMatches: string[] = [];
            let sm;
            while ((sm = simpleBlockRe.exec(normalized)) !== null) {
                simpleMatches.push(sm[1].trimEnd());
            }
            if (simpleMatches.length === 1 && files.length === 1) {
                results.push({ fileName: files[0].path || files[0].name, newContent: simpleMatches[0], isNew: false });
            }
        }
        // Check if any code blocks reference files not in the attached list (new files to create)
        if (files.length > 0) {
            for (const r of results) {
                const isAttached = files.some(f => {
                    const fp = f.path || f.name;
                    if (fp === r.fileName || fp.endsWith(r.fileName) || r.fileName.endsWith(fp)) return true;
                    const fileBase = fp.split('/').pop() || fp;
                    const nameBase = r.fileName.split('/').pop() || r.fileName;
                    return fileBase === nameBase;
                });
                r.isNew = !isAttached;
            }
        } else {
            // No files attached - all code blocks with // File: headers are new files
            for (const r of results) {
                r.isNew = true;
            }
        }
        return results;
    }

    private handleCancel(): void {
        if (this.currentAbortController) {
            this.currentAbortController.abort();
            this.currentAbortController = undefined;
            this.output.appendLine('Ollama webview chat: request cancelled by user.');
        }
    }

    // --- Session persistence ---

    private getProjectKey(): string {
        // Namespace session storage by workspace folder path so each project
        // has its own chat history. Fall back to 'default' if no workspace.
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0) {
            // Use the first workspace folder's path, sanitized for use as a key
            const path = folders[0].uri.path.replace(/[^a-zA-Z0-9]/g, '_');
            return 'ollama.' + path;
        }
        return 'ollama.default';
    }

    private getSessionsKey(): string {
        return this.getProjectKey() + '.chatSessions';
    }

    private getCurrentSessionKey(): string {
        return this.getProjectKey() + '.currentSessionId';
    }

    private getSessions(): Array<{ id: string; title: string; timestamp: number; history: SimpleMessage[]; model?: string }> {
        return this.context.globalState.get(this.getSessionsKey(), []) ?? [];
    }

    private async saveSessions(sessions: Array<{ id: string; title: string; timestamp: number; history: SimpleMessage[]; model?: string }>): Promise<void> {
        await this.context.globalState.update(this.getSessionsKey(), sessions);
    }

    private getCurrentSessionId(): string | undefined {
        return this.context.globalState.get(this.getCurrentSessionKey(), undefined);
    }

    private async setCurrentSessionId(id: string | undefined): Promise<void> {
        await this.context.globalState.update(this.getCurrentSessionKey(), id);
    }

    private saveCurrentSession(): void {
        if (this.history.length === 0) return;
        const sessions = this.getSessions();
        let currentId = this.getCurrentSessionId();
        // Generate a session title from the first user message
        const firstUserMsg = this.history.find(m => m.role === 'user');
        const title = firstUserMsg
            ? firstUserMsg.content.substring(0, 60).split('\n')[0].trim() || 'New Chat'
            : 'New Chat';
        if (currentId) {
            // Update existing session
            const idx = sessions.findIndex(s => s.id === currentId);
            if (idx >= 0) {
                sessions[idx] = { id: currentId, title, timestamp: Date.now(), history: this.history, model: this.selectedModel };
            } else {
                sessions.push({ id: currentId, title, timestamp: Date.now(), history: this.history, model: this.selectedModel });
            }
        } else {
            // Create new session
            currentId = `session-${Date.now()}`;
            sessions.push({ id: currentId, title, timestamp: Date.now(), history: this.history, model: this.selectedModel });
            void this.setCurrentSessionId(currentId);
        }
        // Keep only the last 50 sessions
        sessions.sort((a, b) => b.timestamp - a.timestamp);
        const trimmed = sessions.slice(0, 50);
        void this.saveSessions(trimmed);
        this.sendSessionList();
    }

    private sendSessionList(): void {
        const sessions = this.getSessions();
        const currentId = this.getCurrentSessionId();
        const sessionList = sessions.map(s => ({
            id: s.id,
            title: s.title,
            timestamp: s.timestamp,
            isActive: s.id === currentId,
        }));
        this.postMessage({ type: 'sessionList', sessions: sessionList });
    }

    private async handleWebviewReady(): Promise<void> {
        // Send the list of saved sessions and load the most recent one
        const sessions = this.getSessions();
        if (sessions.length > 0) {
            // Load the most recent session
            sessions.sort((a, b) => b.timestamp - a.timestamp);
            const latest = sessions[0];
            await this.setCurrentSessionId(latest.id);
            this.history = [...latest.history];
            if (latest.model) this.selectedModel = latest.model;
            // Send history to webview with pre-rendered HTML for assistant messages
            const historyWithHtml = this.history.map(m => ({
                ...m,
                html: m.role === 'assistant' ? renderMarkdown(m.content) : undefined,
            }));
            this.postMessage({ type: 'loadHistory', history: historyWithHtml, model: this.selectedModel });
        }
        this.sendSessionList();
        // Send models if available
        if (this.models.length > 0) {
            this.postMessage({ type: 'models', models: this.models.map((m) => m.name), selected: this.selectedModel });
        }
    }

    private async handleNewSession(): Promise<void> {
        // Save current session if it has history
        this.saveCurrentSession();
        // Start a new session
        this.history = [];
        await this.setCurrentSessionId(undefined);
        this.postMessage({ type: 'cleared' });
        this.sendSessionList();
    }

    private async handleLoadSession(sessionId: string): Promise<void> {
        // Save current session first
        this.saveCurrentSession();
        // Load the requested session
        const sessions = this.getSessions();
        const session = sessions.find(s => s.id === sessionId);
        if (!session) {
            vscode.window.showWarningMessage('Ollama: Chat session not found.');
            return;
        }
        this.history = [...session.history];
        if (session.model) this.selectedModel = session.model;
        await this.setCurrentSessionId(sessionId);
        // Send history with pre-rendered HTML for assistant messages
        const historyWithHtml = this.history.map(m => ({
            ...m,
            html: m.role === 'assistant' ? renderMarkdown(m.content) : undefined,
        }));
        this.postMessage({ type: 'loadHistory', history: historyWithHtml, model: this.selectedModel });
        this.sendSessionList();
    }

    private async handleDeleteSession(sessionId: string): Promise<void> {
        const sessions = this.getSessions();
        const filtered = sessions.filter(s => s.id !== sessionId);
        await this.saveSessions(filtered);
        // If we deleted the current session, clear the view
        if (this.getCurrentSessionId() === sessionId) {
            this.history = [];
            await this.setCurrentSessionId(undefined);
            this.postMessage({ type: 'cleared' });
        }
        this.sendSessionList();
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
        // Fall back to the last known active editor, but validate it's still open.
        const editor = vscode.window.activeTextEditor ?? this.lastActiveEditor;
        if (!editor || editor.document.isClosed) {
            vscode.window.showInformationMessage('Ollama: No active editor open. Open a file first, then try again.');
            return;
        }
        await this.sendFileToWebview(editor.document.uri, editor.document.getText());
    }

    private async handleAttachSelection(): Promise<void> {
        // Same fallback as handleAttachActiveEditor, with validation.
        const editor = vscode.window.activeTextEditor ?? this.lastActiveEditor;
        if (!editor || editor.document.isClosed || editor.selection.isEmpty) {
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
            // Check file size before reading (max 1MB)
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.size > 1_000_000) {
                vscode.window.showWarningMessage(`Ollama: File ${vscode.workspace.asRelativePath(uri)} is too large (${(stat.size / 1000).toFixed(0)}KB). Max 1MB.`);
                return;
            }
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

        // Normalize: merge outside-fence // File: headers into code blocks
        const normalizedResponse = response.replace(/(\/\/\s*(?:File|file|FILE):\s*[^\n]+)\n(```)/g, '$2\n$1\n');

        // Extract code blocks from the LLM response
        // Matches ```\n// File: path\n...code...\n``` or ```lang\n// File: path\n...```
        const codeBlockRe = /```(?:\w+)?\s*\n\/\/\s*(?:File|file|FILE):\s*(.+?)\n([\s\S]*?)```/g;
        const matches: { fileName: string; newContent: string }[] = [];
        let match;
        while ((match = codeBlockRe.exec(normalizedResponse)) !== null) {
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
            while ((sm = simpleBlockRe.exec(normalizedResponse)) !== null) {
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

            // Security: reject path traversal attempts (LLM could output ../../etc/passwd)
            if (cleanPath.includes('..') || cleanPath.startsWith('/') || cleanPath.startsWith('\\')) {
                this.output.appendLine(`Ollama: SECURITY - rejected path traversal attempt: "${cleanPath}"`);
                vscode.window.showWarningMessage(`Ollama: Rejected file path "${cleanPath}" for security reasons.`);
                continue;
            }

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

    private async handleApplySingleChange(codeBlock: { fileName: string; newContent: string; isNew: boolean }, files: Array<{ name: string; path?: string; content: string; fullFileContent?: string; selectionStart?: number; selectionEnd?: number }>): Promise<void> {
        const { fileName, newContent, isNew } = codeBlock;
        const wsFolders = vscode.workspace.workspaceFolders;
        if (!wsFolders) {
            vscode.window.showWarningMessage('Ollama: No workspace folder open.');
            return;
        }

        // Security: reject path traversal
        if (fileName.includes('..') || fileName.startsWith('/') || fileName.startsWith('\\')) {
            vscode.window.showWarningMessage(`Ollama: Rejected file path "${fileName}" for security reasons.`);
            return;
        }

        if (isNew) {
            // Create a new file
            const folder = wsFolders[0];
            const fileUri = vscode.Uri.joinPath(folder.uri, fileName);

            // Check if file already exists
            let exists = false;
            try { await vscode.workspace.fs.stat(fileUri); exists = true; } catch { /* doesn't exist */ }
            if (exists) {
                const overwrite = await vscode.window.showWarningMessage(
                    `Ollama: File "${fileName}" already exists. Overwrite?`,
                    { modal: true }, 'Overwrite', 'Cancel'
                );
                if (overwrite !== 'Overwrite') return;
            }

            // Create parent directories if needed
            const dirPath = fileName.includes('/') ? fileName.substring(0, fileName.lastIndexOf('/')) : '';
            if (dirPath) {
                const dirUri = vscode.Uri.joinPath(folder.uri, dirPath);
                try {
                    await vscode.workspace.fs.createDirectory(dirUri);
                } catch (e) {
                    this.output.appendLine(`Ollama: failed to create directory ${dirPath}: ${e instanceof Error ? e.message : String(e)}`);
                }
            }

            // Write the new file
            await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode(newContent));
            this.output.appendLine(`Ollama: created new file ${fileName} (${newContent.length} bytes).`);

            // Open the new file in the editor
            const doc = await vscode.workspace.openTextDocument(fileUri);
            await vscode.window.showTextDocument(doc);
            vscode.window.showInformationMessage(`Ollama: Created ${fileName}.`);
        } else {
            // Modify an existing file - find matching attached file
            const attachedFile = files.find(f => {
                const fp = f.path || f.name;
                if (fp === fileName || fp.endsWith(fileName) || fileName.endsWith(fp)) return true;
                const fileBase = fp.split('/').pop() || fp;
                const nameBase = fileName.split('/').pop() || fileName;
                return fileBase === nameBase;
            });

            const cleanPath = attachedFile?.path || fileName;

            // Find file URI
            let fileUri: vscode.Uri | undefined;
            for (const folder of wsFolders) {
                const uri = vscode.Uri.joinPath(folder.uri, cleanPath);
                try { await vscode.workspace.fs.stat(uri); fileUri = uri; break; } catch { /* not found */ }
            }
            if (!fileUri) {
                const basename = cleanPath.split('/').pop() || cleanPath;
                for (const folder of wsFolders) {
                    fileUri = await this.findFileByName(folder.uri, basename);
                    if (fileUri) break;
                }
            }
            if (!fileUri) {
                vscode.window.showWarningMessage(`Ollama: Could not find file "${cleanPath}" in the workspace.`);
                return;
            }

            // Build modified content
            let modifiedContent: string;
            if (attachedFile && attachedFile.selectionStart !== undefined && attachedFile.selectionEnd !== undefined && attachedFile.fullFileContent !== undefined) {
                const fileLines = attachedFile.fullFileContent.split('\n');
                const newLines = newContent.split('\n');
                fileLines.splice(attachedFile.selectionStart, attachedFile.selectionEnd - attachedFile.selectionStart + 1, ...newLines);
                modifiedContent = fileLines.join('\n');
            } else {
                modifiedContent = newContent;
            }

            // Show diff view
            const modifiedUri = fileUri.with({ scheme: 'ollama-modified', query: encodeURIComponent(modifiedContent) });
            if (!this.contentProviderRegistered) {
                this.contentProviderRegistered = true;
                this.disposables.push(
                    vscode.workspace.registerTextDocumentContentProvider('ollama-modified', {
                        provideTextDocumentContent: (uri: vscode.Uri) => decodeURIComponent(uri.query),
                    }),
                );
            }
            await vscode.commands.executeCommand('vscode.diff', fileUri, modifiedUri, `Ollama: ${cleanPath} (Review Changes)`);
        }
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
  #newChatBtn {
    background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff);
    border: none; padding: 4px 10px; border-radius: 2px; cursor: pointer; font-size: 12px;
  }
  #sessionSelect {
    background: var(--vscode-input-background, inherit); color: var(--vscode-input-foreground, inherit);
    border: 1px solid var(--vscode-input-border, #3c3c3c); border-radius: 2px; padding: 3px 6px;
    font-size: 12px; max-width: 180px;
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
    <button id="newChatBtn" title="Start a new chat session">[+] New</button>
    <select id="sessionSelect" title="Load a previous chat session"><option value="">No saved sessions</option></select>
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
    <button id="cancelBtn" style="display:none;background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#fff);border:none;padding:8px 12px;border-radius:4px;cursor:pointer;font-size:13px;">Cancel</button>
  </div>
<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById('messages');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const cancelBtn = document.getElementById('cancelBtn');
  const modelBtn = document.getElementById('modelBtn');
  const clearBtn = document.getElementById('clearBtn');
  const newChatBtn = document.getElementById('newChatBtn');
  const sessionSelect = document.getElementById('sessionSelect');
  let currentAssistantEl = null;
  let currentRawText = '';
  let streaming = false;
  let attachedFiles = [];

  function setStreaming(on) {
    streaming = on;
    sendBtn.disabled = on;
    sendBtn.style.display = on ? 'none' : '';
    cancelBtn.style.display = on ? '' : 'none';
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
        // Add per-code-block "Apply" buttons
        if (msg.canApply && msg.codeBlocks && msg.codeBlocks.length > 0) {
          // Find all <pre> blocks with data-file attributes in the rendered HTML
          var preBlocks = currentAssistantEl.querySelectorAll('.body pre[data-file]');
          msg.codeBlocks.forEach(function(cb, i) {
            // Match by data-file attribute (the fileName from the code block)
            var targetPre = null;
            for (var j = 0; j < preBlocks.length; j++) {
              if (preBlocks[j].getAttribute('data-file') === cb.fileName) {
                targetPre = preBlocks[j];
                break;
              }
            }
            // Fallback: match by index if data-file matching failed
            if (!targetPre && preBlocks[i]) {
              targetPre = preBlocks[i];
            }
            if (targetPre) {
              var btnContainer = document.createElement('div');
              btnContainer.style.cssText = 'margin-top:4px;margin-bottom:8px;';
              var btn = document.createElement('button');
              var btnLabel = cb.isNew ? '[Create New File: ' + cb.fileName + ']' : '[Apply to ' + cb.fileName + ']';
              btn.textContent = btnLabel;
              btn.style.cssText = 'background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border:none;padding:3px 10px;border-radius:3px;cursor:pointer;font-size:11px;';
              btn.addEventListener('click', function() {
                vscode.postMessage({ type: 'applySingleChange', codeBlock: cb, files: msg.files });
              });
              btnContainer.appendChild(btn);
              targetPre.parentNode.insertBefore(btnContainer, targetPre.nextSibling);
            }
          });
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
    } else if (msg.type === 'sessionList') {
      // Update the session dropdown
      sessionSelect.innerHTML = '';
      if (msg.sessions && msg.sessions.length > 0) {
        msg.sessions.forEach(function(s) {
          var opt = document.createElement('option');
          opt.value = s.id;
          var date = new Date(s.timestamp);
          var label = s.title + ' (' + date.toLocaleDateString() + ' ' + date.toLocaleTimeString().substring(0,5) + ')';
          opt.textContent = label;
          if (s.isActive) opt.selected = true;
          sessionSelect.appendChild(opt);
        });
      } else {
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = 'No saved sessions';
        sessionSelect.appendChild(empty);
      }
    } else if (msg.type === 'loadHistory') {
      // Load a saved chat history into the view
      messagesEl.innerHTML = '';
      attachedFiles = [];
      renderFileChips();
      if (msg.history && msg.history.length > 0) {
        msg.history.forEach(function(m) {
          if (m.role === 'user') {
            addMsg('user', m.content.split('\\n--- Attached file context ---')[0].trim());
          } else if (m.role === 'assistant') {
            var div = document.createElement('div');
            div.className = 'msg assistant';
            var body = document.createElement('span'); body.className = 'body';
            // Use pre-rendered HTML if provided, otherwise plain text
            if (m.html) {
              body.innerHTML = m.html;
            } else {
              body.textContent = m.content;
            }
            div.appendChild(body);
            messagesEl.appendChild(div);
          }
        });
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
      if (msg.model) {
        modelBtn.textContent = 'Model: ' + msg.model;
      }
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
  cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  inputEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send(); }
  });
  modelBtn.addEventListener('click', () => vscode.postMessage({ type: 'selectModel' }));
  clearBtn.addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
  newChatBtn.addEventListener('click', () => vscode.postMessage({ type: 'newSession' }));
  sessionSelect.addEventListener('change', function() {
    var sid = sessionSelect.value;
    if (sid) vscode.postMessage({ type: 'loadSession', sessionId: sid });
  });
  document.getElementById('attachFileBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachFile' }));
  document.getElementById('attachActiveBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachActiveEditor' }));
  document.getElementById('attachSelectionBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachSelection' }));
  inputEl.focus();
  // Notify the extension host that the webview is ready to receive messages
  vscode.postMessage({ type: 'ready' });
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
