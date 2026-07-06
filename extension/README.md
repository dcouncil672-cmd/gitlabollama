# Ollama for the GitLab Web IDE

A port of the official [Ollama VS Code extension](https://marketplace.visualstudio.com/items?itemName=ollama.ollama) that runs **inside the GitLab Web IDE** (the in-browser VS Code editor).

It connects to your Ollama server and provides a chat panel where you can talk to your models while editing code in the browser — with full file context support (attach files, active editor, or selections).

```
┌────────────────────────────────────────────────────────────┐
│  Browser  (GitLab Web IDE)                                  │
│   └─ Web extension host (WebWorker)                         │
│       └─ Ollama extension ──fetch──► your Ollama server     │
│                                                             │
│  GitLab CE  (self-hosted or gitlab.com)                     │
│   └─ Extension Marketplace                                 │
│       └─ registry URL ──► Open VSX (self-hosted or public)  │
└────────────────────────────────────────────────────────────┘
```

## Features

- **Chat panel** with streaming responses (and non-streaming fallback)
- **File context**: Attach workspace files, include the active editor, or include selected text
- **Model selection**: Pick from any model on your Ollama server
- **Works in the browser**: Uses only stable VS Code APIs (no proposed APIs needed)
- **CORS-friendly**: Uses `Content-Type: text/plain` to avoid CORS preflight issues in WebWorkers

## What changed from the desktop extension

The official extension runs in VS Code desktop (Node.js runtime). The GitLab Web IDE runs extensions in a **browser WebWorker**, so this port:

- Adds a `browser` entry point (the Web IDE only loads `browser`, never `main`).
- Replaces the Node-only `ollama` npm package with a minimal, browser-native `fetch`-based client (`src/ollamaClient.ts`).
- Replaces Node `Buffer`/`crypto` with `btoa` + the Web Crypto API.
- Defaults to `http://localhost:11434` (standard Ollama), configurable via `ollama.endpoint` setting.
- Can be published to **any Open VSX registry** (self-hosted or public).

## Repository layout

```
extension/          # The web extension (TypeScript + esbuild)
  src/
    extension.ts    # activate() — registers chat participant, commands, and chat panel
    chatPanel.ts    # Webview-based chat UI with file attachment support
    ollamaClient.ts # Minimal browser Ollama HTTP client (no node deps)
    convert.ts      # Message format conversion for Ollama API
  package.json      # Web extension manifest (has "browser", not "main")
  esbuild.js        # Bundler config
  tsconfig.json
README.md           # This file
```

---

## Prerequisites

- A build host with **Node.js 20+** and npm
- Ollama running and reachable from your browser (default: `http://localhost:11434`)
- A GitLab Web IDE instance (self-hosted GitLab CE or gitlab.com)
- An Open VSX registry to publish the extension (self-hosted or public open-vsx.org)

---

## Configuration

The extension reads its Ollama server URL from the `ollama.endpoint` VS Code setting:

| Setting | Default | Description |
|---------|---------|-------------|
| `ollama.endpoint` | `http://localhost:11434` | Base URL for the Ollama server |
| `ollama.headers` | `{}` | Additional HTTP headers to include with Ollama requests |

Users can override these via Web IDE Settings.

### Web IDE user settings (Settings JSON)

```jsonc
{
  "ollama.endpoint": "http://my-ollama-server:11434",
  "ollama.headers": {
    // optional, e.g. if you put a token in front of Ollama:
    // "Authorization": "Bearer <token>"
  }
}
```

---

## Build

```bash
cd extension
npm install
npm run package      # type-checks + bundles dist/web/extension.js + produces .vsix
```

The output file is `extension/ollama-gitlab-web-ide-<version>.vsix`.

---

## Publish

The extension can be published to any Open VSX registry (self-hosted or public [open-vsx.org](https://open-vsx.org)):

```bash
# Publish to the public Open VSX registry
npx ovsx publish extension/ollama-gitlab-web-ide-<version>.vsix

# Or publish to a self-hosted registry
npx ovsx publish extension/ollama-gitlab-web-ide-<version>.vsix \
  --registryUrl https://your-registry.example.com \
  --pat <your-token>
```

For self-hosted GitLab, point the Web IDE's extension marketplace at your registry in **Admin Area → Settings → General → VS Code Extension Marketplace**.

---

## Usage

1. Open a project in the GitLab Web IDE.
2. Command Palette (Ctrl+Shift+P) → **Ollama: Open Chat**.
3. A chat panel opens — type a message and press **Ctrl+Enter** (or click **Send**).
4. **Select a model:** click the **Model: …** button, or Command Palette → **Ollama: Select Model**.
5. **Include file context:** Use the toolbar buttons below the messages:
   - 📎 **Attach File** — pick any file from the workspace
   - 📄 **Active Editor** — include the currently open file
   - ✂️ **Selection** — include only the highlighted text
6. Attached files appear as chips — remove them with the ✕ button. File contents are sent to Ollama as context with your message.

> **Why a webview chat panel?** The official Ollama VS Code extension uses the `LanguageModelChatProvider` API to add models to the chat model picker. That API was **proposed** (not stable) until VS Code 1.120, and third-party extensions cannot use proposed APIs. The GitLab Web IDE is VS Code 1.94, which predates the stabilized API. This extension registers an `@ollama` chat participant (stable API since 1.90) for forks where the chat view works, but the **Ollama: Open Chat** webview panel is the reliable primary UI.

---

## Commands

| Command | Description |
|---------|-------------|
| **Ollama: Open Chat** | Opens the chat panel (primary UI) |
| **Ollama: Select Model** | Choose which Ollama model to use |
| **Ollama: Refresh Models** | Re-query `/api/tags` for newly-pulled models |
| **Ollama: Diagnose Models** | Print endpoint, version, and model list to the Ollama output channel |

---

## CORS Configuration

If your Ollama server is on a different origin than the Web IDE, you need CORS configured. Two options:

### Option 1: Ollama environment variable
```bash
export OLLAMA_ORIGINS="*"
```
> ⚠️ Note: `OLLAMA_ORIGINS=*` has been reported to break streaming for some local models. If you experience timeouts, use Option 2 instead.

### Option 2: Reverse proxy (recommended)
Put a reverse proxy (Nginx, Caddy, etc.) in front of Ollama and add CORS headers there:

```nginx
add_header 'Access-Control-Allow-Origin' '*' always;
proxy_buffering off;
proxy_read_timeout 300s;
```

> ⚠️ Do **not** use `if ($request_method = 'OPTIONS')` blocks in Nginx — the `if` directive breaks `proxy_pass` for non-matching requests. The extension uses `Content-Type: text/plain` to avoid CORS preflight entirely, so OPTIONS handling isn't needed.

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| No models found | Set `ollama.endpoint` in Settings to your Ollama URL |
| "Failed to fetch" in chat | CORS issue — configure `OLLAMA_ORIGINS` or reverse proxy |
| Local models timeout | `OLLAMA_ORIGINS=*` may break streaming — use reverse proxy CORS instead |
| Extension not activated | Ensure v0.2.0+ installed; run **Ollama: Diagnose Models** |
| "No active editor" | Open a file first, then click the Active Editor button |

---

## Security notes

- Allowing `OLLAMA_ORIGINS=*` means any website your browser visits can reach your Ollama instance. For a shared deployment, restrict origins or put an auth proxy in front of Ollama (pass the token via `ollama.headers`).

---

## License

MIT — see `extension/LICENSE`. The original Ollama extension is also MIT.
