#!/usr/bin/env bash
set -euo pipefail

SOURCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_ROOT="${HOME}/.local/share/cms-print-agent"
NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"

read_required() {
  local prompt="$1" default="${2:-}" value
  if [[ -n "$default" ]]; then read -r -p "$prompt [$default]: " value; value="${value:-$default}"
  else read -r -p "$prompt: " value; fi
  value="$(printf '%s' "$value" | xargs)"
  if [[ -z "$value" ]]; then echo 'A value is required.' >&2; read_required "$prompt" "$default"; return; fi
  printf '%s' "$value"
}

echo
echo 'CMS Print Agent setup'
echo 'This runs once. The agent will start automatically when your user signs in.'
echo
if [[ -z "$NODE_BIN" || -z "$NPM_BIN" ]]; then
  echo 'Node.js 18 or newer is required. Install it from https://nodejs.org, then run setup again.' >&2
  exit 1
fi
if [[ ! -f "$SOURCE_ROOT/package.json" || ! -d "$SOURCE_ROOT/dist" ]]; then
  echo 'Agent package files are incomplete. Re-download and extract the release package.' >&2
  exit 1
fi

api_url="$(read_required 'CMS backend API URL ending in /api (example: https://cms.example.com/api)')"
if [[ ! "$api_url" =~ ^https?://.+/api/?$ ]]; then echo 'The backend URL must end in /api.' >&2; exit 1; fi
read -r -s -p 'Agent token from CMS Settings > Print Agents: ' token
echo
if [[ -z "$token" ]]; then echo 'A token is required.' >&2; exit 1; fi
agent_name="$(read_required 'Name for this computer' "$(hostname)")"
station='kitchen'

if command -v lpstat >/dev/null 2>&1; then
  echo
  echo 'Installed printer queues:'
  lpstat -p || true
  read -r -p 'Enter the exact queue name for CMS (or press Enter to set it in CMS later): ' queue_name
else
  echo 'CUPS lpstat was not found. Install/configure CUPS and a printer queue, or continue and set up the queue later.'
  queue_name=''
fi

mkdir -p "$INSTALL_ROOT"
rm -rf "$INSTALL_ROOT/dist"
cp -R "$SOURCE_ROOT/dist" "$INSTALL_ROOT/"
cp "$SOURCE_ROOT/package.json" "$SOURCE_ROOT/package-lock.json" "$INSTALL_ROOT/"
cd "$INSTALL_ROOT"
npm ci --omit=dev
umask 077
cat > "$INSTALL_ROOT/.env" <<EOF
CMS_API_URL=$api_url
AGENT_TOKEN=$token
AGENT_NAME=$agent_name
STATION=$station
LOG_LEVEL=info
POLL_INTERVAL_MS=3000
HEARTBEAT_INTERVAL_MS=30000
RECONNECT_DELAY_MS=5000
MAX_RECONNECT_DELAY_MS=60000
EOF

node_bin="$(command -v node)"
if [[ "$(uname -s)" == 'Darwin' ]]; then
  launch_dir="$HOME/Library/LaunchAgents"
  mkdir -p "$launch_dir"
  plist="$launch_dir/com.cms.print-agent.plist"
  cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.cms.print-agent</string>
  <key>ProgramArguments</key><array><string>$node_bin</string><string>$INSTALL_ROOT/dist/index.js</string></array>
  <key>WorkingDirectory</key><string>$INSTALL_ROOT</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
else
  if ! command -v systemctl >/dev/null 2>&1; then
    echo 'Install completed, but this Linux system has no systemd user service manager.' >&2
    echo "Run manually with: cd '$INSTALL_ROOT' && npm start" >&2
    exit 2
  fi
  unit_dir="$HOME/.config/systemd/user"
  mkdir -p "$unit_dir"
  cat > "$unit_dir/cms-print-agent.service" <<EOF
[Unit]
Description=CMS Local Print Agent
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_ROOT
ExecStart=$node_bin $INSTALL_ROOT/dist/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now cms-print-agent.service
fi

echo
echo 'Setup complete. The agent is running and will start at user sign-in.'
echo "Installed at: $INSTALL_ROOT"
if [[ -n "$queue_name" ]]; then echo "Use this exact queue name in CMS Settings > Printers: $queue_name"; fi
