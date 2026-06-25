#!/usr/bin/env sh
# Nexus installer.
#
#   curl -fsSL https://raw.githubusercontent.com/jontiritilli/nexus/main/install.sh | sh
#
# Clones (or updates) nexus, builds it, and links the `nexus` command onto your
# PATH. Re-running is safe: an existing clone is fast-forwarded and an existing
# vault is left untouched.
#
# Overrides (env vars):
#   NEXUS_DIR     where to clone/install         (default: $HOME/nexus)
#   NEXUS_REPO    git remote to clone from       (default: github.com/jontiritilli/nexus)
#   NEXUS_BRANCH  branch to track                (default: main)
set -eu

REPO="${NEXUS_REPO:-https://github.com/jontiritilli/nexus.git}"
DIR="${NEXUS_DIR:-$HOME/nexus}"
BRANCH="${NEXUS_BRANCH:-main}"

say() { printf '\033[1;36m==>\033[0m %s\n' "$1"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$1" >&2; exit 1; }

command -v git  >/dev/null 2>&1 || die "git is required"
command -v node >/dev/null 2>&1 || die "node 20+ is required (https://nodejs.org)"

# pnpm: enable via corepack (ships with node) if it is not already on PATH.
if ! command -v pnpm >/dev/null 2>&1; then
  say "pnpm not found; enabling it via corepack"
  corepack enable >/dev/null 2>&1 || die "could not enable pnpm; install it manually: https://pnpm.io/installation"
fi

if [ -d "$DIR/.git" ]; then
  say "updating existing clone at $DIR"
  git -C "$DIR" fetch --quiet origin "$BRANCH"
  git -C "$DIR" checkout --quiet "$BRANCH"
  git -C "$DIR" merge --ff-only "origin/$BRANCH"
else
  say "cloning into $DIR"
  git clone --quiet --branch "$BRANCH" "$REPO" "$DIR"
fi

cd "$DIR"
ENTRY="$DIR/dist/index.js"

# pnpm skips dependencies' native build scripts by default and exits non-zero to
# report it. Those builds aren't needed at runtime, so we don't treat the exit
# code as fatal; instead we confirm the built entry point exists below.
say "installing dependencies"
pnpm install >/dev/null 2>&1 || true
say "building"
pnpm build >/dev/null 2>&1 || true
[ -f "$ENTRY" ] || die "build did not produce $ENTRY.
  Run 'pnpm install && pnpm build' in $DIR to see the underlying error."
chmod +x "$ENTRY" 2>/dev/null || true

# Put `nexus` on PATH with a symlink to the built entry point (it carries a
# `#!/usr/bin/env node` shebang). This avoids `pnpm link --global`, which on
# pnpm 10+/11 needs a TTY and rewrites package.json with a self-link.
say "linking the nexus command onto PATH"
case "$(uname -s)" in
  Darwin) PNPM_HOME="${PNPM_HOME:-$HOME/Library/pnpm}" ;;
  *)      PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}" ;;
esac
export PNPM_HOME
pnpm setup >/dev/null 2>&1 || true   # ensures the global bin dir is on PATH in future shells
GBIN="$(pnpm bin -g 2>/dev/null || true)"
[ -n "$GBIN" ] || GBIN="$PNPM_HOME/bin"
mkdir -p "$GBIN"
ln -sf "$ENTRY" "$GBIN/nexus"
case ":$PATH:" in *":$GBIN:"*) ;; *) PATH="$GBIN:$PATH"; export PATH ;; esac

# Prefer the PATH command; fall back to the absolute entry point if PATH isn't
# refreshed yet in this shell.
if command -v nexus >/dev/null 2>&1; then
  NEXUS_CMD="nexus"
else
  NEXUS_CMD="node $ENTRY"
fi

if [ ! -f "$HOME/.nexus/config.json" ]; then
  say "creating vault (default: ~/obsidian/nexus)"
  $NEXUS_CMD init
else
  say "existing vault found; leaving it as-is"
fi

INSTALLED_VERSION="$($NEXUS_CMD --version 2>/dev/null || echo '?')"
say "done. nexus $INSTALLED_VERSION is installed at $DIR"

if ! command -v nexus >/dev/null 2>&1; then
  say "open a new terminal so the 'nexus' command lands on PATH."
fi

cat <<EOF

Next — enable nexus in a project. Run this inside that project's directory:

    claude mcp add nexus --scope local -- nexus --mcp

\`/mcp\` will then list "nexus" in that project only. Use --scope user instead to
enable it in every project. Restart Claude Code afterward so it loads the server.
See the README for Claude Desktop setup.

If you are a coding agent that ran this for someone: nexus is installed but not
connected to any project. Ask the user whether to enable it in the current
project, and only run the command above if they say yes. See AGENTS.md.
EOF
