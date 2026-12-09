# SETUP — Portable gentlesmith

Cross-platform setup guide for **macOS / Linux / Windows**.

## Prerequisites

| Tool | macOS/Linux | Windows |
|------|-------------|---------|
| Bun 1.3.6+ | `curl -fsSL https://bun.sh/install | bash` | `powershell -c "irm bun.sh/install.ps1 | iex"` |
| Git | `brew install git` / apt/dnf | Download from git-scm.com |
| Node.js (optional) | `fnm install --lts` | `fnm install --lts` (via fnm-windows) |

---

## Step 1 — Install

Beta install:

```bash
bun add -g gentlesmith@beta
# or
pnpm add -g gentlesmith@beta
```

Development from a local checkout remains available with `bun link`, but the package install is the normal path.

## Step 2 — Scan and import a profile draft

Follow the canonical runnable sequence in the README Quickstart. `scan` is read-only. It finds importable agent instructions and capability hints before `import` writes an isolated Profile v1 draft. Import does not change an installed target or its destination.

## Step 3 — Review, preview, apply

The Quickstart initializes runtime state, lists actual target availability, and labels its target name as an example rather than a guarantee. Choose an installed, enabled `managed-block` or `prepend` target. Preview is read-only: it does not write the destination or rebind the installed target. Proceed only when JSON `conflicts` is empty and `previewHash` is present, then copy and run the fully populated command from `nextAction`. If any input changes, preview again.

Use the cockpit if you prefer guided navigation:

```bash
gentlesmith browse
```

Safety contract:

- no final agent config writes without `--apply` or TUI confirmation;
- Profile v1 preview does not write a preview artifact or alter the target binding;
- exports are written under `~/.gentlesmith/exports/`;

## Optional local env files


Use this only if you want agents to read local constants, aliases, or machine context. These files live in your home directory. **Never commit them.**

### macOS / Linux

```bash
touch ~/.secrets.agents   # agent-accessible constants + tokens
touch ~/.zshrc.agents     # agent-accessible aliases + functions
touch ~/.secrets          # your private creds (not for agents)
```

Add to `~/.zshrc` (or `~/.bashrc`):
```zsh
source ~/.secrets.agents
source ~/.zshrc.agents
# source ~/.secrets   # optional — only in your own terminals
```

### Windows (PowerShell)

```powershell
# Creates the files in your home dir
ni $HOME/.secrets.agents
ni $HOME/.zshrc.agents
ni $HOME/.secrets
```

Add to your PowerShell profile (`notepad $PROFILE`):
```powershell
# Load agent env
if (Test-Path "$HOME/.secrets.agents") {
  Get-Content "$HOME/.secrets.agents" | ForEach-Object {
    if ($_ -match '^export\s+(\w+)=(.*)$') {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2].Trim('"'), 'Process')
    }
  }
}

# Optional: your private creds
# if (Test-Path "$HOME/.secrets") { ... }
```

## Optional agent-readable constants

Edit `~/.secrets.agents` only for values your agents genuinely need:

```bash
# ~/.secrets.agents — examples, replace with your own values
export DEPLOY_URL="https://deploy.example.com"
export DEPLOY_TOKEN="your-token-here"
export SOME_SERVICE_API_KEY="..."

# SSH hosts as aliases (macOS/Linux)
# alias myserver='ssh user@my-ip'

# Or as env vars
export SSH_HOST_PROD="user@ip"
```

Windows users: same file, same syntax — agents can parse `export KEY=VALUE` lines cross-platform.

## Installed target requirement

Profile v1 preview and apply require one already-installed, enabled `managed-block` or `prepend` target. The beta happy path does not ask you to rebind it manually. If no suitable target exists, stop after import and inspect the portable draft; target installation is a separate lifecycle concern.

## Verify

Open the agent represented by your selected target and confirm its destination includes the reviewed Profile v1 content.

---

## Troubleshooting

- **Windows + Bun**: Ensure Bun is in your PATH (`$env:PATH` in PowerShell)
- **Permissions**: `distribute.ts` needs write access to the destination file
- **Secrets not loading**: Agents read `~/.secrets.agents` at runtime — ensure it exists and has valid `export KEY=VALUE` lines
