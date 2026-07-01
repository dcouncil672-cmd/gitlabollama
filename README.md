# Ollama for the GitLab Web IDE

A port of the official [Ollama VS Code extension](https://marketplace.visualstudio.com/items?itemName=ollama.ollama) that runs **inside the GitLab Web IDE** (the in-browser VS Code fork at `git.wolkie.homes`).

It exposes models from your Ollama server (`https://ollama.wolkie.homes`) in the Web IDE chat model picker, so you can chat with your own models while editing code in the browser.

```
┌────────────────────────────────────────────────────────────┐
│  Browser  (git.wolkie.homes Web IDE)                        │
│   └─ Web extension host (WebWorker)                         │
│       └─ Ollama extension ──fetch──► https://ollama.wolkie.homes  │
│                                                             │
│  git.wolkie.homes  (GitLab CE, container)                   │
│   └─ admin: VS Code Extension Marketplace                  │
│       └─ registry URL ──► https://openvsx.wolkie.homes     │
│                                                             │
│  openvsx.wolkie.homes  (self-hosted Open VSX, container)   │
│   └─ serves this extension's .vsix to the Web IDE          │
└────────────────────────────────────────────────────────────┘
```

## What changed from the desktop extension

The official extension runs in VS Code desktop (Node.js runtime). The GitLab Web IDE runs extensions in a **browser WebWorker**, so this port:

- Adds a `browser` entry point (the Web IDE only loads `browser`, never `main`).
- Replaces the Node-only `ollama` npm package with a minimal, browser-native `fetch`-based client (`src/ollamaClient.ts`).
- Replaces Node `Buffer`/`crypto` with `btoa` + the Web Crypto API.
- Targets your remote Ollama URL (`https://ollama.wolkie.homes`) instead of `127.0.0.1`.
- Is published to a **self-hosted Open VSX registry** instead of the Microsoft Marketplace.

## Repository layout

```
extension/          # The web extension (TypeScript + esbuild)
  src/
    extension.ts    # activate() — registers the language model provider
    provider.ts     # OllamaLanguageModelProvider (browser fetch-based)
    ollamaClient.ts # Minimal browser Ollama HTTP client (no node deps)
    convert.ts      # VS Code chat messages ↔ Ollama API messages
  package.json      # Web extension manifest (has "browser", not "main")
  esbuild.js        # Bundler config
  tsconfig.json
registry/           # Self-hosted Open VSX registry (Docker Compose)
  docker-compose.yml
  config/application.yml
  publish.ps1       # Helper to publish the built VSIX
README.md           # This file
```

---

## Prerequisites

- A build host with **Node.js 20+** and npm. (Node is not installed on this Windows machine; build on another host, or install Node first: <https://nodejs.org/>)
- Docker + Docker Compose on the GitLab host (already running GitLab in a container)
- Ollama reachable from your browser at `https://ollama.wolkie.homes`
- DNS / reverse proxy entries for `openvsx.wolkie.homes` → your GitLab host (or wherever the registry container runs)
- GitLab CE admin access on `git.wolkie.homes`

---

## Step 1 — Build the extension

On a host with Node 20+:

```bash
cd extension
npm install
npm run package      # type-checks + bundles dist/web/extension.js + produces .vsix
```

The output file is `extension/ollama-gitlab-web-ide-0.0.1.vsix`.

> To change the default Ollama URL baked into the manifest, edit `ollama.endpoint` in `extension/package.json` (and the `contributes.languageModelChatProviders[0].configuration.properties.url.default`). Users can still override it per-session via Web IDE settings or the provider config UI.

---

## Step 2 — Stand up the private Open VSX registry

The Web IDE pulls extensions from a registry. By default it uses the public `open-vsx.org`, where this private extension is **not** published. So we run our own.

### 2a. Start the registry containers

```bash
cd registry
# Optional: set a stronger DB password
export POSTGRES_PASSWORD=change-me
docker compose up -d
docker compose logs -f server     # wait until "Started Application" / health UP
```

This starts:
- **PostgreSQL** (metadata)
- **openvsx-server** on `:8080` (registry API)
- **openvsx-webui** on `:3000` (marketplace UI + token management)

Put a reverse proxy in front so the browser can reach it at `https://openvsx.wolkie.homes` (TLS). The Web IDE requires HTTPS origins for extension downloads.

### 2b. Create your namespace and a publish token

1. Open `https://openvsx.wolkie.homes` (the webui).
2. Sign in — OAuth is disabled by default in `config/application.yml`, so use the admin/access-token flow:
   - In the web UI, create a namespace `wolkie` (matching the `publisher` in `extension/package.json`).
   - Generate a **personal access token** and copy it (it starts with `ovs_` or similar).

If OAuth is required by your build of the server, uncomment the `spring.security.oauth2` block in `registry/config/application.yml` and supply a GitHub OAuth app, then sign in with GitHub.

### 2c. Publish the VSIX

```powershell
# From the repo root, on a host with Node + ovsx CLI
npm install -g ovsx
$env:OVSX_REGISTRY_URL = "https://openvsx.wolkie.homes"
$env:OVSX_TOKEN = "<paste-token-from-step-2b>"
./registry/publish.ps1
```

Or, on Linux/mac:

```bash
npx ovsx publish extension/ollama-gitlab-web-ide-0.0.1.vsix \
  --registryUrl https://openvsx.wolkie.homes \
  --pat <token>
```

Verify it appears at `https://openvsx.wolkie.homes/extension/wolkie/ollama-gitlab-web-ide`.

---

## Step 3 — Point GitLab at your private registry

As a GitLab admin on `git.wolkie.homes`:

1. Admin Area → **Settings → General → VS Code Extension Marketplace**.
2. Turn on **Enable Extension Marketplace**.
3. Expand **Extension registry settings**, turn **off** "Use Open VSX extension registry", and enter your private registry URLs. The Open VSX API expects three URLs. For a registry at `https://openvsx.wolkie.homes`:

   | Field | Value |
   |---|---|
   | Service URL | `https://openvsx.wolkie.homes/vscode/gallery` |
   | Item URL | `https://openvsx.wolkie.homes/item` |
   | Resource URL Template | `https://openvsx.wolkie.homes/api/{publisher}/{name}/{version}/{path}` |

   > The exact path templates are the Open VSX "VS Code adapter" endpoints. See the [Open VSX Registry API wiki](https://github.com/eclipse-openvsx/openvsx/wiki/Registry-API) if your server version differs.
4. **Save changes**. Active Web IDE sessions must be refreshed to pick up the new registry.
5. Each user then goes to **Preferences → Integrate with the extension marketplace** and authorizes.

> If you'd rather keep the public `open-vsx.org` for community extensions and only host this one privately, leave "Use Open VSX" **on** and instead configure your private registry as an *upstream* in `registry/config/application.yml` (`ovsx.upstream.registry: https://open-vsx.org`). The Web IDE only points at one registry, so the common pattern is: private registry as primary, with `open-vsx.org` as upstream so community extensions still resolve.

---

## Step 4 — Configure the Web IDE extension host (offline / private)

Because your GitLab is self-hosted (not on GitLab.com), the default extension-host domain `*.cdn.web-ide.gitlab-static.net` may be unreachable from inside your network, which would block the Web IDE from loading *any* extension (including ours).

Admin Area → **Settings → General → Web IDE**:

- **Extension host domain**: set a wildcard domain you control that resolves to your GitLab host, e.g. `*.webide.wolkie.homes`, and configure your reverse proxy to route `*.webide.wolkie.homes/assets/` to GitLab Workhorse (see [Web IDE extension host domain](https://docs.gitlab.com/administration/settings/web_ide/)).
- Keep **Enable single origin fallback** on only while testing; turn it off once the custom host domain works (single-origin is less secure).

This is what lets the Web IDE actually execute the `browser` entry point of our extension.

---

## Step 5 — Allow the browser to call Ollama (CORS)

The Web IDE runs in your browser. When the extension calls `https://ollama.wolkie.homes/api/chat`, the browser enforces CORS. Ollama must return headers allowing the Web IDE's origin.

The Web IDE extension-host origin is dynamic (`https://<random>.webide.wolkie.homes` if you set a custom host domain, or `https://<random>.cdn.web-ide.gitlab-static.net` by default). The simplest working config is to allow all origins on Ollama.

Set on the Ollama host (the environment of the `ollama serve` process):

```bash
# Allow any browser origin to call Ollama.
export OLLAMA_ORIGINS="*"
```

If you'd rather be strict, list the exact origins (the custom host domain subdomain is predictable if you fix it, but the default random subdomain isn't, so `*` is the pragmatic choice for self-hosted):

```bash
export OLLAMA_ORIGINS="https://*.webide.wolkie.homes,https://git.wolkie.homes"
```

Restart Ollama. Verify with:

```bash
curl -i -X OPTIONS https://ollama.wolkie.homes/api/chat \
  -H "Origin: https://git.wolkie.homes" \
  -H "Access-Control-Request-Method: POST"
```

You should see `access-control-allow-origin` in the response.

Also make sure your Ollama reverse proxy:
- Terminates TLS for `ollama.wolkie.homes`.
- Does **not** strip the `Access-Control-Allow-*` headers Ollama emits.
- Forwards the `Origin` request header to Ollama.

---

## Step 6 — Use it

1. On `git.wolkie.homes`, open any project → **Code → Open in Web IDE**.
2. Wait for the extension host to load.
3. View → Extensions → search "Ollama" → **Install** (it comes from your private registry).
4. Reload the Web IDE.
5. Open Chat (the Web IDE chat panel). Open the model picker at the bottom of the chat input → choose a model under **Ollama**.
6. If no models appear: Command Palette → **Ollama: Diagnose Models**, and check the **Ollama** output channel. Common fixes:
   - Wrong endpoint → set `ollama.endpoint` in Web IDE Settings to `https://ollama.wolkie.homes`.
   - CORS blocked → recheck Step 5.
   - Models not pulled → `ollama pull qwen3:4b` on the Ollama host.
   - Stale model list → Command Palette → **Ollama: Refresh Models**.

---

## Configuration

### Web IDE user settings (Settings JSON)

```jsonc
{
  "ollama.endpoint": "https://ollama.wolkie.homes",
  "ollama.headers": {
    // optional, e.g. if you put a token in front of Ollama:
    // "Authorization": "Bearer <token>"
  }
}
```

### Provider configuration (per-session, via the model picker "Configure" UI)

The `contributes.languageModelChatProviders` block exposes a config object the Web IDE can show to users:

```jsonc
{
  "url": "https://ollama.wolkie.homes",
  "models": ["qwen3:4b"],          // optional allowlist; omit to expose all /api/tags
  "headers": {}
}
```

Provider configuration takes precedence over the `ollama.endpoint` setting.

---

## Commands

- **Ollama: Refresh Models** — re-query `/api/tags` and update the model picker.
- **Ollama: Diagnose Models** — prints discovery info to the `Ollama` output channel.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Extension not listed in Web IDE | Registry URL wrong in GitLab admin | Step 3; verify `https://openvsx.wolkie.homes/vscode/gallery` returns JSON |
| Extension listed but won't install | Extension host domain blocked | Step 4; set custom `*.webide.wolkie.homes` |
| Extension installed but no models | Ollama unreachable / CORS | Steps 5 & 6; run Diagnose Models |
| `Failed to fetch` in chat | CORS or TLS on Ollama | Confirm `OLLAMA_ORIGINS=*` and proxy passes `Origin` |
| `btoa is not defined` | Wrong build target | Rebuild with `esbuild` `platform: 'browser'` (already set in `esbuild.js`) |
| Build error: `npm` not found | No Node.js on build host | Install Node 20+ |

---

## Security notes

- Allowing `OLLAMA_ORIGINS=*` means any website your browser visits can reach your Ollama instance. For a home network this is usually acceptable; for a shared deployment, restrict `OLLAMA_ORIGINS` to your Web IDE origin and put an auth proxy in front of Ollama (pass the token via `ollama.headers`).
- The self-hosted Open VSX registry has OAuth **disabled** by default in the provided `application.yml` so you can publish without GitHub. Enable OAuth before exposing the registry beyond trusted users.
- The Web IDE "single origin fallback" is less secure; disable it once your custom extension host domain works.

---

## License

MIT — see `extension/LICENSE`. The original Ollama extension is also MIT.