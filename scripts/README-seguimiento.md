# Tixy seguimiento en el servidor con IP fija

Tixy conversación corre en Vercel y no toca la base. Esta parte corre aparte, en un servidor
con IP fija, y es la única que lee `production.abandoned_carts` (solo `find`).

## 1. Servidor (una vez)
```bash
# Ubuntu 24.04, como root
apt-get update && apt-get install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
git clone https://github.com/Ale-7-anza/Tixy-bot7.git /opt/tixy-bot
cd /opt/tixy-bot && npm ci --omit=dev
curl -s https://ifconfig.me   # esta es la IP fija que va en Atlas → Network Access
```

## 2. Atlas (lo hace quien administra la base)
- Rol personalizado `tixpays_recupero_read`: acción `find` sobre `production.abandoned_carts`.
  Opcional y recomendado: una vista sin DNI y solo con los carritos recientes, y dar `find` sobre la vista.
- Usuario nuevo con solo ese rol.
- Network Access: SOLO la IP del servidor. Nunca 0.0.0.0/0.

## 3. Variables
```bash
cp .env.example .env && nano .env
# Completar: FOLLOWUP_MONGODB_URI, BOT_MONGODB_URI, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
# WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, FOLLOWUP_MODE=preview, FOLLOWUP_EXCLUDE
chmod 600 .env
```

## 4. Probar y programar
```bash
node --env-file=.env scripts/followup-worker.mjs        # una corrida a mano
( crontab -l 2>/dev/null; echo '*/15 * * * * cd /opt/tixy-bot && node --env-file=.env scripts/followup-worker.mjs >> /var/log/tixy-seguimiento.log 2>&1' ) | crontab -
tail -f /var/log/tixy-seguimiento.log
```

## Actualizar
```bash
cd /opt/tixy-bot && git pull && npm ci --omit=dev
```
