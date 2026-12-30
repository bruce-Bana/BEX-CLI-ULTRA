# BEX CLI ULTRA

A terminal AI coding agent. Tell it what you want in plain language; it reads the project, edits files, runs tests and asks before anything risky.

## What's in 2.0

- **Native tool calling** with streaming on Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Groq and local Ollama models, with fail-over in `auto` mode.
- **MCP client** (stdio and Streamable HTTP, current and earlier protocol versions) built on the official SDK.
- **Agent Skills** (`SKILL.md`), `AGENTS.md`, custom slash commands and lifecycle hooks.
- **Sub-agents** that research in parallel with their own context and cannot change anything.
- **Specialised tools:** search, edit, move and delete files; git inspection; test runs; web search, fetch and download; images; memory; optional browser and desktop control.
- **Safety:** approval modes, per-action undo, project trust, secret files and API keys kept away from the model's commands.
- **Sessions:** resume, compaction, and a scriptable `-p` mode for CI.

## Install

Needs [Node.js](https://nodejs.org/) 22 or newer and Git.

Windows: double-click `install.bat`, put a key in `.env`, then start it from your project folder with `path\to\run.bat`.

Any platform:

```sh
npm install
npm link            # gives you the `bex` command everywhere
cp .env.example .env
```

Keys are read from your environment, `~/.bex/.env`, or the `.env` in BEX's own folder. A `.env` in the project you are working on can only choose the provider and model, never supply a key. Set any one of `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, or use `bex --provider ollama`. Run `npm run doctor` to check.

## Use

```sh
bex                                  # interactive
bex -c                               # continue the last session
bex -p "explain this project" --json # one task, for scripts
git diff | bex -p "review this"
bex --provider anthropic --model claude-opus-5-6
```

Type `/help` for commands. Model ids change often; override one with `BEX_<PROVIDER>_MODEL`.

## Modes

| Mode | File edits in the project | Commands, network, desktop |
| --- | --- | --- |
| `auto` (default) | run, can be undone | ask |
| `ask` | ask | ask |
| `readonly` | blocked | commands blocked, network asks |
| `trusted` | run | run |

Reading secret files or anything outside the project asks first (blocked in `readonly`). Writes to secrets, `package.json`, `node_modules`, `.git`, `.bex`, CI workflows and editor task files always ask. Some destructive commands are refused in every mode.

In `-p` mode nobody can approve, so anything that would ask is refused. Allow specific commands in `~/.bex/config.json`.

## Configure

`~/.bex/config.json` (yours) and `.bex/config.json` (per project):

```json
{
  "provider": "auto",
  "allow": ["npm test", "git status"],
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest"] },
    "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${MY_TOKEN}" } }
  },
  "hooks": {
    "postToolUse": [{ "matcher": "edit_file|write_file", "command": "npm run lint" }]
  }
}
```

A project's `hooks`, `mcpServers`, `allow` and `permissions` (and `.mcp.json`) can run programs on your machine, so they are ignored until you read them and run `/trust`. Changing them revokes the trust.

Your own MCP servers start in `~/.bex`, not in the project, so a cloned repository cannot stand in for them. If a server needs the project folder, pass `"${workspace}"` in its `args` or set it as `cwd`.

A hook receives JSON on stdin. A `preToolUse` hook that exits non-zero blocks the call.

## Extend

| Add | Where |
| --- | --- |
| Project instructions | `AGENTS.md` |
| Skill | `.agents/skills/<name>/SKILL.md` (also `.bex/skills`, `.claude/skills`, `~/.bex/skills`) |
| Specialist agent | `.bex/agents/<name>.md` |
| Slash command | `.bex/commands/<name>.md`, with `$ARGUMENTS` |

## Optional tools

- **Browser:** `npm install puppeteer`, or connect the Playwright MCP server shown above.
- **Desktop control:** `/desktop setup` installs [Opensky](https://github.com/saadkamal/opensky) (third-party, MIT) at a pinned commit. Set `OPENROUTER_API_KEY`, or `BEX_OPENSKY_PROVIDER=ollama`.

## Upgrading from 1.x

- File commands such as `/ls`, `/read`, `/grep`, `/google` and `/visit` are gone: just ask, or use `!command`.
- `/checkpoint` is replaced by `/undo`, which covers every file change BEX makes.
- `/sandbox` (JavaScript evaluation) and the bundled HTTP "MCP" file server were removed. `/mcp_add` is replaced by `mcpServers` in the config.
- `.bex/logs` traces are replaced by saved sessions in `~/.bex/projects`.

## Develop

```sh
npm run check && npm test
```

See [SECURITY.md](SECURITY.md) for what the safety features do and do not protect.
