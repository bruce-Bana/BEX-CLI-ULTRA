# Security

## What BEX protects against

- Commands, network requests, MCP calls and desktop actions need approval outside `trusted` mode.
- File tools resolve symlinks before checking that a path is inside the project.
- Secret files (`.env`, keys, `.ssh`, `.git/config` and similar) need approval to read.
- Commands, hooks and default MCP servers do not inherit environment variables that look like keys or tokens.
- Project configuration that can run programs is ignored until you `/trust` it.
- A project `.env` can choose the provider and model only, never a key or an endpoint.
- The `git` tool asks first if the repository's own settings would run a program.
- Your own MCP servers start outside the project.

## What it does not protect against

- **There is no operating-system sandbox.** An approved command has your account's full access.
- The destructive-command list catches common mistakes. It is not a security boundary.
- In `auto` mode the model edits project files without asking. Review the diff, and remember that a command you approve later (such as `npm test`) runs that edited code.
- Trusting a project pins the text of its configuration, not the scripts that its hooks or MCP servers point to.
- Anything the model reads is sent to the provider you chose.
- MCP servers, hooks, skills and Opensky are third-party code or instructions. Use ones you trust.
- Web pages and files can contain prompt injection. Approval prompts are your defence: read them.

Run BEX as a normal user. For untrusted projects use `--readonly`, or a container or VM.

## Reporting

Report vulnerabilities privately to the repository owner. Do not post keys or exploit details in public issues.
