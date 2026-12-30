#!/bin/sh
# Instala a saída pelo Brasil da busca na SEF (ver saida.mjs) num servidor Ubuntu/Debian. Rodar como root,
# com o saida.mjs na mesma pasta. O programa roda como usuário sem privilégios e não abre porta nenhuma.
set -eu
AQUI=$(cd "$(dirname "$0")" && pwd)
PASTA=/opt/sef-saida
export DEBIAN_FRONTEND=noninteractive

if ! command -v node >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends nodejs ca-certificates >/dev/null
fi
V=$(node -p 'process.versions.node.split(".")[0]')
[ "$V" -ge 20 ] || { echo "Node $V é antigo, precisa do 20 ou mais novo"; exit 1; }

id sefsaida >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin sefsaida
install -d -o root -g sefsaida -m 750 "$PASTA"
install -o root -g sefsaida -m 640 "$AQUI/saida.mjs" "$PASTA/saida.mjs"

# O token nasce aqui. Este instalador não mostra o valor.
if [ ! -s "$PASTA/token.txt" ]; then
  (umask 077; od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$PASTA/token.txt")
fi
chown root:sefsaida "$PASTA/token.txt"
chmod 640 "$PASTA/token.txt"

cat > /etc/systemd/system/sef-saida.service <<EOF
[Unit]
Description=Saida pelo Brasil da busca na SEF
After=network-online.target
Wants=network-online.target

[Service]
User=sefsaida
Environment=SAIDA_LOG=
ExecStart=$(command -v node) $PASTA/saida.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable sef-saida >/dev/null 2>&1
systemctl restart sef-saida
sleep 3
systemctl is-active sef-saida
journalctl -u sef-saida -n 5 --no-pager -o cat
