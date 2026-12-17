# Installs Bauxite's Laravel-for-Rust daemon (rust-apps.py) as the systemd unit
# bauxite-rust, and retires orb-dev's orb-rust (same job, same port 2399).
# Args: daemon source, projects folder in the machine.
# Prints OK (nothing changed), CHANGED, NO_SUDO or NO_PYTHON.
PY_TEXT="$1"; ROOT="$2"
sudo -n true 2>/dev/null || { echo NO_SUDO; exit 0; }
command -v python3 >/dev/null 2>&1 || { echo NO_PYTHON; exit 0; }

LIB=/usr/local/lib/bauxite
PY="$LIB/rust-apps.py"
UNIT=/etc/systemd/system/bauxite-rust.service
MAP=/etc/nginx/conf.d/bauxite-rust.conf
STATE=/var/lib/bauxite/rust-ports.json
OLD_STATE=/var/lib/orb-dev/rust-ports.json
# Apps run as the machine's own user: as root (the service), /mnt/mac shows every file as root's.
RUN_AS="$(id -un)"
changed=0

# orb-dev's daemon listens on the same port and starts the same apps.
if [ -f /etc/systemd/system/orb-rust.service ] || systemctl is-active --quiet orb-rust 2>/dev/null; then
    sudo systemctl disable --now orb-rust >/dev/null 2>&1 || true
    sudo rm -f /etc/systemd/system/orb-rust.service
    changed=1
fi

sudo mkdir -p "$LIB" /var/lib/bauxite /var/log/bauxite/rust
# Keep the ports orb-dev gave each app (APP_URL, Vite and bookmarks stay valid),
# under the new map's paths.
if [ ! -f "$STATE" ] && [ -f "$OLD_STATE" ]; then
    sudo cp "$OLD_STATE" "$STATE"
fi

# $(…) drops trailing newlines on both sides, so the comparison ignores them.
if [ "$(cat "$PY" 2>/dev/null)" != "$(printf '%s' "$PY_TEXT")" ]; then
    printf '%s\n' "$PY_TEXT" | sudo tee "$PY" >/dev/null
    changed=1
fi

unit="# Managed by Bauxite: starts Laravel-for-Rust apps on their first visit.
[Unit]
Description=Bauxite on-demand Laravel-for-Rust apps
After=network.target nginx.service

[Service]
Environment=\"BX_ROOT=$ROOT\"
Environment=BX_USER=$RUN_AS
Environment=BX_RUST_IDLE=300
ExecStart=/usr/bin/python3 -u $PY
Restart=always
RestartSec=2
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target"
if [ "$(cat "$UNIT" 2>/dev/null)" != "$unit" ]; then
    printf '%s\n' "$unit" | sudo tee "$UNIT" >/dev/null
    sudo systemctl daemon-reload
    changed=1
fi

# The catch-all needs $bx_rust_port before the daemon has written its map.
if [ ! -f "$MAP" ]; then
    printf 'map $site_dir $bx_rust_port {\n    default "";\n}\n' | sudo tee "$MAP" >/dev/null
    changed=1
fi

sudo systemctl enable bauxite-rust >/dev/null 2>&1
if [ $changed = 1 ]; then
    sudo systemctl restart bauxite-rust
elif ! systemctl is-active --quiet bauxite-rust; then
    sudo systemctl start bauxite-rust
fi
[ $changed = 1 ] && echo CHANGED || echo OK
