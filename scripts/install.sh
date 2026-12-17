#!/bin/sh
# Installs the artifact CLI and skill on this machine.
#   scripts/install.sh                       CLI -> ~/.local/bin/artifact, skill -> agent skill folders
#   scripts/install.sh --archiver <dir>      also install the launchd job that copies artifacts to <dir> (macOS)
# Everything is a symlink back to this checkout, so `git pull` updates it.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)

mkdir -p "$HOME/.local/bin"
ln -sfn "$repo/cli/artifact.mjs" "$HOME/.local/bin/artifact"
echo "cli:   $HOME/.local/bin/artifact"

for skills in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
	[ -d "$skills" ] || continue
	ln -sfn "$repo/skills/artifact" "$skills/artifact"
	echo "skill: $skills/artifact"
done

if [ "${1:-}" = "--archiver" ]; then
	dir=${2:?usage: install.sh --archiver <archive dir>}
	plist="$HOME/Library/LaunchAgents/nyc.juliet.artifact-archive.plist"
	mkdir -p "$HOME/Library/LaunchAgents"
	sed -e "s|__NODE__|$(command -v node)|" -e "s|__REPO__|$repo|" \
		-e "s|__ARCHIVE_DIR__|$dir|" -e "s|__HOME__|$HOME|g" \
		"$repo/scripts/nyc.juliet.artifact-archive.plist" > "$plist"
	launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
	launchctl bootstrap "gui/$(id -u)" "$plist"
	echo "archiver: every 30 min -> $dir (log: ~/Library/Logs/artifact-archive.log)"
fi

[ -f "$HOME/.config/artifact/config.json" ] || [ -n "${ARTIFACT_TOKEN:-}" ] ||
	echo 'next: put {"token":"<PUBLISH_TOKEN>"} in ~/.config/artifact/config.json (chmod 600)'
