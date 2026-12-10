# Orca Neovim Bridge

An Orca `trusted-worker` plugin that adds two right-sidebar panels and workspace lifecycle automation so you can keep **Neovim / LazyVim** (with full LSP/IntelliSense) as your code & diff editor inside Orca while keeping Orca’s native AI commit/PR workflow intact.

## What It Does

1. **Auto-launches Neovim on new worktrees/workspaces (`workspace.created`)**
   - Opens a `Neovim` terminal pane in the new worktree’s cwd listening on a deterministic per-worktree socket (`/tmp/orca-nvim-<hash>.sock`).
   - Automatically opens `README.md` (or the first obvious project file such as `package.json`, `pyproject.toml`, `Gemfile`, etc.).
2. **Explorer (Nvim) right-sidebar panel**
   - Lazy-loading file tree + quick filename filter for the active worktree.
   - Clicking any file opens it in that worktree’s live Neovim session and focuses the Neovim pane (spawning Neovim automatically if you closed it).
3. **Source Control (Nvim) right-sidebar panel**
   - Lists Staged Changes, Changes, and Untracked files (`git status --porcelain`).
   - Clicking a modified/staged file opens it in Neovim and triggers `:Gitsigns diffthis` (or `:Gitsigns diffthis HEAD` for staged-only files), cleaning up any previous `gitsigns://` diff split first.
   - Supports inline **Open file**, **Stage / Stage all**, **Unstage / Unstage all**, and **Discard** against the same git index Orca uses.
   - Includes an **AI Commit / PR** button that jumps straight to Orca’s built-in Source Control tab so you keep all of Orca’s AI-generated commit messages, PR creation, and push automation.

## Install / Load in Orca

```bash
# 1. Validate & run tests
orca plugin validate .
orca plugin test .

# 2. Load into Orca (first run prints the approval fingerprint)
orca plugin dev load .

# 3. Approve with the printed fingerprint (or install permanently from GitHub)
orca plugin dev load . --approve <fingerprint>
# Or install directly from GitHub:
# orca plugin install pjfitzgibbons/orca-nvim-bridge --approve <fingerprint>
```

## Notes

- Requires `nvim` on `PATH` (automatically checks `/opt/homebrew/bin` and `/usr/local/bin` on macOS) and `gitsigns.nvim` (bundled in LazyVim).
- Orca places plugin panels alongside its built-in right-sidebar tabs; your native Orca Source Control tab stays intact for AI commit/PR actions.
