#!/bin/bash
# mac-autostart.sh — Deja el bot siempre encendido en una Mac (launchd).
#
#   bash scripts/mac-autostart.sh install     instala y arranca (se abre al iniciar sesión,
#                                             se vuelve a abrir si se cierra, evita que la Mac se duerma)
#   bash scripts/mac-autostart.sh status      dice si está corriendo
#   bash scripts/mac-autostart.sh restart     lo reinicia (después de cambiar el .env o actualizar el código)
#   bash scripts/mac-autostart.sh logs        muestra las últimas líneas del registro
#   bash scripts/mac-autostart.sh uninstall   lo quita (vuelve al arranque manual con npm start)
#
# El túnel hacia Meta lo abre el propio servidor (WA_TUNNEL=cloudflared en el .env).
set -euo pipefail

LABEL="com.srburger.bot"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$REPO/data/server.log"
DOMAIN="gui/$(id -u)"

find_node() {
  local n
  n="$(command -v node 2>/dev/null || true)"
  if [ -z "$n" ]; then
    for p in /opt/homebrew/bin/node /usr/local/bin/node; do
      [ -x "$p" ] && n="$p" && break
    done
  fi
  [ -n "$n" ] || { echo "No se encontró node. Instálelo primero." >&2; exit 1; }
  echo "$n"
}

is_loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

case "${1:-}" in
  install)
    [ "$(uname)" = "Darwin" ] || { echo "Este script es solo para macOS." >&2; exit 1; }
    [ -f "$REPO/.env" ] || { echo "Falta el archivo .env en $REPO" >&2; exit 1; }
    NODE="$(find_node)"
    mkdir -p "$HOME/Library/LaunchAgents" "$REPO/data"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>$NODE</string>
    <string>server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    if is_loaded; then launchctl bootout "$DOMAIN/$LABEL" || true; sleep 2; fi
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "Instalado. El bot arranca solo al iniciar sesión y se vuelve a abrir si se cierra."
    echo "Registro: $LOG"
    ;;
  uninstall)
    if is_loaded; then launchctl bootout "$DOMAIN/$LABEL" || true; fi
    rm -f "$PLIST"
    echo "Quitado. Para arrancarlo a mano: npm start"
    ;;
  restart)
    is_loaded || { echo "No está instalado. Use: bash scripts/mac-autostart.sh install" >&2; exit 1; }
    launchctl kickstart -k "$DOMAIN/$LABEL"
    echo "Reiniciado."
    ;;
  status)
    if is_loaded; then
      launchctl print "$DOMAIN/$LABEL" | grep -E "state =|pid =|last exit code" || true
    else
      echo "No está instalado."
    fi
    ;;
  logs)
    tail -n "${2:-60}" "$LOG"
    ;;
  *)
    echo "Uso: bash scripts/mac-autostart.sh install|status|restart|logs|uninstall" >&2
    exit 1
    ;;
esac
