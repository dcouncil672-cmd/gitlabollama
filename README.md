# Ollama / OpenAI Chat for GitLab Web IDE

Chat with **Ollama**, **llama.cpp**, **OpenAI**, or any OpenAI-compatible LLM server — right from the GitLab Web IDE. Includes file context support, code apply/create, markdown rendering, and chat session persistence.

```
+-----------------------------------------------+
|  GitLab Web IDE (browser)                    |
|    Web extension host (WebWorker)             |
|      Chat panel  <--fetch-->  LLM server     |
|                                               |
|  Supports: Ollama, llama.cpp, OpenAI, vLLM   |
+-----------------------------------------------+
```

## Features

- **Chat panel** with streaming responses and markdown rendering
- **Multi-backend support** — switch between Ollama and OpenAI backends without restarting
- **File context** — attach workspace files, include the active editor, or include selected text
- **Code apply** — review and apply LLM-suggested changes via diff views
- **Code creation** — create new files from LLM suggestions (scaffolding)
- **Chat persistence** — sessions saved per-project, survive across Web IDE restarts
- **Cancel** — abort long-running requests
- **API key** — stored securely per-backend (not visible in settings)

## Installation

Publish to your Open VSX registry (self-hosted or public):

```bash
npx ovsx publish extension/ollama-gitlab-web-ide-<version>.vsix \
  --registryUrl https://your-registry.example.com --pat <token>
```

## Configuration

### Basic settings

| Setting | Default | Description |
|---------|---------|-------------|
| `ollama.endpoint` | `http://localhost:11434` | Base URL for your LLM server |
| `ollama.apiFormat` | `"ollama"` | API format: `"ollama"` or `"openai"` |
| `ollama.headers` | `{}` | Custom HTTP headers |
| `ollama.backends` | `{}` | Named backends for quick switching |

### Examples

**Ollama (default):**
```json
{
  "ollama.endpoint": "http://localhost:11434",
  "ollama.apiFormat": "ollama"
}
```

**OpenAI API:**
```json
{
  "ollama.endpoint": "https://api.openai.com/v1",
  "ollama.apiFormat": "openai"
}
```
Then run **Ollama: Set API Key** and enter your `sk-...` key.

**llama.cpp:**
```json
{
  "ollama.endpoint": "http://localhost:8080/v1",
  "ollama.apiFormat": "openai"
}
```

### Multi-backend (switch on the fly)

Configure multiple backends and switch between them instantly:

```json
{
  "ollama.backends": {
    "Ollama Local": {
      "endpoint": "http://localhost:11434",
      "apiFormat": "ollama"
    },
    "OpenAI API": {
      "endpoint": "https://api.openai.com/v1",
      "apiFormat": "openai"
    },
    "llama.cpp": {
      "endpoint": "http://localhost:8080/v1",
      "apiFormat": "openai"
    }
  }
}
```

Run **Ollama: Switch Backend** to pick from a QuickPick list. Each backend has its own API key (set via **Ollama: Set API Key** while the backend is active).

## Commands

| Command | Description |
|---------|-------------|
| **Ollama: Open Chat** | Open the chat panel |
| **Ollama: Select Model** | Choose which model to use |
| **Ollama: Refresh Models** | Re-query the model list |
| **Ollama: Switch Backend** | Switch between configured backends |
| **Ollama: Set API Key** | Set API key for the current backend (masked input) |
| **Ollama: Diagnose Models** | Print diagnostics to the output channel |

## Chat Panel Features

### File Context

Three toolbar buttons for including file content:

- **[+] Attach File** — pick any file from the workspace
- **[F] Active Editor** — include the currently open file
- **[S] Selection** — include only the highlighted text

Attached files appear as chips. File contents are sent to the LLM as context.

### Apply Changes

When the LLM suggests code changes with `// File: <path>` headers, each code block gets its own button:

- **[Apply to path]** — opens a diff view to review and apply changes to an existing file
- **[Create New File: path]** — creates a new file (with auto-mkdir) from LLM output

For **Selection** attachments, the LLM's replacement is spliced into the full file at the selected line range (not a full-file replacement).

### Session Persistence

- Chats are saved per-project (each workspace has its own history)
- Up to 50 sessions per project
- Use the session dropdown to switch between saved chats
- **[+] New** button starts a fresh session
- Auto-saves after each exchange

## CORS Configuration

### Ollama

Set `OLLAMA_ORIGINS` on the Ollama server, or use a reverse proxy:

```nginx
add_header 'Access-Control-Allow-Origin' '*' always;
proxy_buffering off;
proxy_read_timeout 300s;
```

Do NOT use `if ($request_method = 'OPTIONS')` blocks in Nginx (breaks `proxy_pass`).

### OpenAI / llama.cpp

OpenAI API supports CORS natively. For llama.cpp, start with `--cors '*'` or use a reverse proxy.

## API Format Reference

| Feature | Ollama | OpenAI |
|---------|--------|--------|
| Models list | `GET /api/tags` | `GET /models` |
| Chat | `POST /api/chat` (NDJSON) | `POST /chat/completions` (SSE) |
| Content-Type | `text/plain` (no preflight) | `application/json` |
| Auth | Optional | `Authorization: Bearer <key>` |

## Repository Layout

```
extension/
  src/
    extension.ts    # activate(), commands, chat participant, backend switching
    chatPanel.ts    # Webview chat UI, file attachment, apply changes, sessions
    ollamaClient.ts # HTTP client (Ollama + OpenAI format support)
    convert.ts     # Message format conversion
    markdown.ts     # Markdown-to-HTML renderer (host-side)
  package.json      # Web extension manifest
  esbuild.js        # Bundler config
README.md
```

## Build

```bash
cd extension
npm install
npm run package
```

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| No models found | Run **Ollama: Diagnose Models**, check output channel |
| 401 with OpenAI | Run **Ollama: Set API Key** and enter your API key |
| "Failed to fetch" | CORS issue — configure server or reverse proxy |
| Buttons don't work | Reload Web IDE after updating extension |
| Local models timeout | `OLLAMA_ORIGINS=*` may break streaming — use reverse proxy |

## License

MIT