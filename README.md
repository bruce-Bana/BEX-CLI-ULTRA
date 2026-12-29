# BEX CLI ULTRA

BEX CLI ULTRA is a Node.js terminal assistant with Gemini and DeepSeek providers, file/project utilities, Git inspection, browser automation, optional MCP connections, and a bounded experimental agent workflow.

## Windows quick install

1. Install **Node.js 20 or newer** from https://nodejs.org/.
2. Download this repository ZIP and extract it, or clone it with Git.
3. Double-click `install.bat`.
4. Add your API key to the local `.env` file when prompted.
5. Run `run.bat`.

Or from a terminal:

```bat
npm install
copy .env.example .env
notepad .env
npm run doctor
npm start
```

Do not commit or share `.env`. At least one key is needed for AI responses:
- `GOOGLE_API_KEY`
- `DEEPSEEK_API_KEY`

## Commands

Use `/help` in the app for the complete command list. Core commands include `/task <goal>`, `/provider [google|deepseek|auto]`, `/ls`, `/read`, `/grep`, `/glob`, `/project`, `/git status`, `/browser`, `/google <query>`, `/visit <url>`, `/mcp_list`, and `/status`.

## Agentic features

- `/plan <goal>` asks the model for a plan without executing it.
- `/permissions ask|readonly|trusted` controls approvals; `ask` is the default.
- `/checkpoint save <file>`, `/checkpoint list`, and `/checkpoint restore <id>` manage file backups.
- `/agents` lists specialist profiles; `/skills [name]` lists or reads reusable workflows.
- `/review`, `/test`, `/doctor`, and `/hooks` support review and verification.
- `AGENTS.md` supplies project instructions; profiles live in `.bex/agents/` and `.bex/skills/`.

Trusted mode bypasses confirmation and should only be used in a disposable, trusted environment. The denylist is not a complete sandbox.

## Agent harness

`/task <goal>` and `/agent <name> <goal>` run a bounded tool loop (`src/harness.js`). File tools stay inside the project and cannot read secrets or edit `.bex/`. Edits are checkpointed. Shell and network actions need approval unless in trusted mode; `/auto` approves file edits only. The result states whether changes passed tests. Traces are saved to `.bex/logs/`. Shell commands, once approved, are not sandboxed.

Optional settings: `BEX_GEMINI_MODEL`, `BEX_DEEPSEEK_MODEL`, `BEX_MAX_AGENT_STEPS`.

## Diagnostics and tests

```bat
npm run check
npm test
npm run doctor
```

The diagnostics command checks the Node version, project files, dependencies, and whether a key appears configured. It never prints key values.

## Safety notes

- AI output is untrusted input. Review commands before running them.
- Shell execution can modify files and access the network. Use least-privilege accounts.
- The JavaScript `vm` sandbox is **not** secure isolation for untrusted code. The `/sandbox` command is only a convenience for trusted snippets.
- Model-generated JSON plans are displayed for review instead of being executed automatically.
- Only connect MCP servers you trust. See [SECURITY.md](SECURITY.md).

## Project files

- `index.js` — CLI application
- `install.bat` — Windows dependency installer
- `run.bat` — syntax-check and launch helper
- `doctor.js` — local setup diagnostics
- `test/smoke.test.js` — Node built-in smoke tests
- `.env.example` — safe environment template
- `SECURITY.md` — security and execution guidance

## Current limitations

This project remains an evolving personal tool, not a hardened autonomous operating system. Browser/MCP features depend on the configured environment and server protocol. Validate changes and keep backups before allowing any agent to write or delete important files.

## Browser tools (optional)

Puppeteer is no longer installed by default. For `/browser`, run `npm install puppeteer` (add `-g` for a global install).

## Desktop control (Opensky)

`/desktop setup` installs [Opensky](https://github.com/saadkamal/opensky) (MIT, not an OpenAI product) at a pinned commit. Then `/desktop <request>`. Needs Node 22.13+, git and a graphical session. For AI requests set `OPENROUTER_API_KEY`, or `BEX_OPENSKY_PROVIDER=ollama` or `chatgpt`. On Windows, steps that need Opensky's terminal approval may be refused.

## Autonomous use

Type requests in plain language; no commands are needed. File edits run automatically and are checkpointed. Shell, network and desktop actions ask first. Start with `--trusted` to skip BEX's prompts, or `--readonly` to block changes.
