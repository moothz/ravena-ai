#!/bin/sh

# --- CONFIGURATION (from environment variables) ---
TELEGRAM_BOT_TOKEN="${HEALTH_CHECK_TELEGRAM_BOT_TOKEN}"
TELEGRAM_CHAT_ID="${HEALTH_CHECK_TELEGRAM_CHAT_ID}"

# DNS names used for internal network requests (docker network service names)
WHATSGOAPI_HOST="whatsgoapi"
RAVENA_HOST="ravena-ai"

# Discover actual container names for docker CLI commands (handles prefixes like dd821e43551f_)
WHATSGOAPI_CONTAINER=$(docker ps --filter "label=com.docker.compose.service=whatsgoapi" --format "{{.Names}}" | head -n 1)
RAVENA_CONTAINER=$(docker ps --filter "label=com.docker.compose.service=ravena-ai" --format "{{.Names}}" | head -n 1)

# Fallback to default if empty
WHATSGOAPI_CONTAINER="${WHATSGOAPI_CONTAINER:-whatsgoapi}"
RAVENA_CONTAINER="${RAVENA_CONTAINER:-ravena-ai}"

# whatsgoapi health endpoint and API key
TARGET_URL="http://${WHATSGOAPI_HOST}:${SERVER_PORT:-8080}/instance/all"
API_KEY="${GLOBAL_API_KEY}"

# ravena-ai health endpoint
RAVENA_URL="http://${RAVENA_HOST}:${API_PORT:-5000}/health"

# WhatsApp notification config (for disk alerts)
WHATSGOAPI_SEND_URL="http://${WHATSGOAPI_HOST}:${SERVER_PORT:-8080}/send/text"
WHATSAPP_BOT_INSTANCE="${HEALTH_CHECK_WA_BOT_INSTANCE:-}"
WHATSAPP_NOTIFY_GROUP="${HEALTH_CHECK_WA_GROUP:-}"

# How often to run the health check (seconds)
CHECK_INTERVAL="${HEALTH_CHECK_INTERVAL:-60}"

# Max retries before restarting
MAX_RETRIES=3
WHATSGO_FAIL_COUNT=0
RAVENA_FAIL_COUNT=0
RAVENA_INACTIVE_RESTARTS=0
RAVENA_ALERT_SENT=0

# RAM Alert state tracking
LAST_RAM_WARN_TIME=0
RAM_WARN_INTERVAL=900  # 15 minutes cooldown for >70% warning alerts

# DISK Alert state tracking
DISK_CRITICAL_NOTIFIED=0  # 1 = já notificou e desligou, aguardando recuperação
DISK_CRITICAL_THRESHOLD="${HEALTH_CHECK_DISK_CRITICAL:-95}"   # % para desligar tudo
DISK_RECOVER_THRESHOLD="${HEALTH_CHECK_DISK_RECOVER:-90}"     # % para reativar
DISK_MONITOR_MOUNT="${HEALTH_CHECK_DISK_MOUNT:-/}"            # partição a monitorar
DISK_MONITOR_INTERVAL="${HEALTH_CHECK_DISK_MONITOR_INTERVAL:-120}" # intervalo em modo recovery (segundos)

# SECONDARY DISK (ks500gb) Alert state tracking (apenas aviso, sem desligamento)
DISK_SEC_WARN_NOTIFIED=0
DISK_SEC_WARN_THRESHOLD="${HEALTH_CHECK_DISK_SEC_WARN:-85}"   # % para aviso
DISK_SEC_RECOVER_THRESHOLD="${HEALTH_CHECK_DISK_SEC_RECOVER:-80}" # % para limpar estado
DISK_SEC_MOUNT="${HEALTH_CHECK_DISK_SEC_MOUNT:-/mnt/secondary-disk}"
LAST_DISK_SEC_WARN_TIME=0
DISK_SEC_WARN_INTERVAL="${HEALTH_CHECK_DISK_SEC_WARN_INTERVAL:-7200}" # 2h cooldown para re-alertar


# --- HELPER FUNCTIONS ---

send_telegram() {
    message="$1"
    if [ -z "$TELEGRAM_BOT_TOKEN" ] || [ -z "$TELEGRAM_CHAT_ID" ]; then
        echo "[health-check] Telegram not configured, skipping notification."
        return
    fi
    # Use %0A for newlines in curl data for Telegram
    curl -s -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
        -d chat_id="${TELEGRAM_CHAT_ID}" \
        -d text="${message}" \
        -d parse_mode="HTML" > /dev/null
}

send_whatsapp() {
    wa_text="$1"
    if [ -z "$WHATSAPP_NOTIFY_GROUP" ] || [ -z "$API_KEY" ] || [ -z "$WHATSAPP_BOT_INSTANCE" ]; then
        echo "[health-check] WhatsApp not configured (HEALTH_CHECK_WA_GROUP, HEALTH_CHECK_WA_BOT_INSTANCE or API_KEY missing), skipping."
        return
    fi
    # Encode JSON manually (sh compatible)
    PAYLOAD="{\"number\":\"${WHATSAPP_NOTIFY_GROUP}\",\"text\":\"${wa_text}\",\"delay\":0}"
    curl -s -X POST "${WHATSGOAPI_SEND_URL}" \
        -H "Content-Type: application/json" \
        -H "apikey: ${API_KEY}" \
        -H "instance: ${WHATSAPP_BOT_INSTANCE}" \
        -d "${PAYLOAD}" > /dev/null 2>&1
    echo "[health-check] WhatsApp notification sent to ${WHATSAPP_NOTIFY_GROUP}"
}

restart_container() {
    container="$1"
    reason="$2"
    echo "[health-check] Restarting container: ${container} (Reason: ${reason})"
    if [ -d "/data" ] && [ -n "${reason}" ]; then
        echo "${reason}" > /data/status_motivo.txt
        chmod 666 /data/status_motivo.txt 2>/dev/null || true
    fi
    docker restart "${container}"
}

restart_stack() {
    reason="$1"
    echo "[health-check] Restarting full ravena-ai stack (Reason: ${reason})"
    if [ -d "/data" ] && [ -n "${reason}" ]; then
        echo "${reason}" > /data/status_motivo.txt
        chmod 666 /data/status_motivo.txt 2>/dev/null || true
    fi

    # Discover compose project name or fallback to ravena-ai
    PROJECT_NAME=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$HOSTNAME" 2>/dev/null)
    PROJECT_NAME="${PROJECT_NAME:-ravena-ai}"

    # Get all containers in the stack except health-check itself
    STACK_CONTAINERS=$(docker ps --filter "label=com.docker.compose.project=${PROJECT_NAME}" --format "{{.Names}}" | grep -v "^health-check$")

    if [ -n "${STACK_CONTAINERS}" ]; then
        echo "[health-check] Restarting stack containers: ${STACK_CONTAINERS}"
        docker restart ${STACK_CONTAINERS}
    else
        echo "[health-check] Fallback: Restarting main containers ${WHATSGOAPI_CONTAINER} and ${RAVENA_CONTAINER}"
        docker restart "${WHATSGOAPI_CONTAINER}" "${RAVENA_CONTAINER}"
    fi
}

get_ravena_logs() {
    # Get last 50 lines of ravena-ai container logs
    LOGS=$(docker logs --tail 50 "${RAVENA_CONTAINER}" 2>&1)
    if [ -n "$LOGS" ]; then
        LOGS_ESCAPED=$(printf "%s\n" "$LOGS" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g' | awk '{printf "%s%%0A", $0}')
        echo "%0A%0A<b>Last 50 logs of ${RAVENA_CONTAINER}:</b>%0A<pre><code>${LOGS_ESCAPED}</code></pre>"
    fi
}

get_top_ram_processes() {
    TOP_PROCS=""
    if command -v ps >/dev/null 2>&1; then
        TOP_PROCS=$(ps -eo rss,comm,args --sort=-rss 2>/dev/null | awk 'NR>1 && NR<=11 {
            rss=$1 / 1024;
            comm=$2;
            $1=""; $2="";
            sub(/^ +/, "");
            cmd=($0 != "") ? $0 : comm;
            gsub(/&/, "\&amp;", cmd);
            gsub(/</, "\&lt;", cmd);
            gsub(/>/, "\&gt;", cmd);
            if (length(cmd) > 60) cmd = substr(cmd, 1, 57) "...";
            printf "%d. <b>%.1f MB</b> - <code>%s</code>%%0A", NR-1, rss, cmd
        }')
    fi

    if [ -z "$TOP_PROCS" ]; then
        TOP_PROCS=$(docker stats --no-stream --format "{{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}" 2>/dev/null \
            | sed 's/%//' \
            | sort -k3 -n -r \
            | head -n 10 \
            | awk '{
                gsub(/&/, "\&amp;", $1);
                gsub(/</, "\&lt;", $1);
                gsub(/>/, "\&gt;", $1);
                printf "%d. <b>%s</b> - %s (<code>%s</code>)%%0A", NR, $2, $1, $3"%"
            }')
    fi

    if [ -n "$TOP_PROCS" ]; then
        echo "%0A%0A<b>Top 10 Processos por Uso de RAM:</b>%0A${TOP_PROCS}"
    else
        echo "%0A%0A<i>Não foi possível obter a lista de processos.</i>"
    fi
}

# --- MAIN LOOP ---

echo "[health-check] Starting health monitor (interval: ${CHECK_INTERVAL}s, max retries: ${MAX_RETRIES})"
echo "[health-check] Monitoring: whatsgoapi at ${TARGET_URL}"
echo "[health-check] Monitoring: ravena-ai at ${RAVENA_URL}"

while true; do

    # ── Check for SKIP_HEALTH_CHECK ─────────────────────────
    if [ -f "/app/SKIP_HEALTH_CHECK" ] || [ -f "/data/SKIP_HEALTH_CHECK" ] || [ -f "/SKIP_HEALTH_CHECK" ]; then
        echo "[health-check] Arquivo SKIP_HEALTH_CHECK detectado. Verificação de saúde pausada..."
        WHATSGO_FAIL_COUNT=0
        RAVENA_FAIL_COUNT=0
        sleep "${CHECK_INTERVAL}"
        continue
    fi

    # ── 0a. Check DISK Usage (Critical: stop all; Recovery: restart) ──────
    DISK_USAGE_PCT=$(df "${DISK_MONITOR_MOUNT}" | awk 'NR==2 {gsub(/%/,"",$5); print $5}' 2>/dev/null)
    DISK_AVAIL=$(df -h "${DISK_MONITOR_MOUNT}" | awk 'NR==2 {print $4}' 2>/dev/null)
    DISK_USED=$(df -h "${DISK_MONITOR_MOUNT}" | awk 'NR==2 {print $3}' 2>/dev/null)
    DISK_TOTAL=$(df -h "${DISK_MONITOR_MOUNT}" | awk 'NR==2 {print $2}' 2>/dev/null)

    if [ -n "$DISK_USAGE_PCT" ]; then

        # ── MODO RECOVERY: disco voltou ≤ threshold ─────────────
        if [ "$DISK_CRITICAL_NOTIFIED" -eq 1 ] && [ "$DISK_USAGE_PCT" -le "$DISK_RECOVER_THRESHOLD" ]; then
            echo "[health-check] DISK RECOVERED: ${DISK_USAGE_PCT}% (≤${DISK_RECOVER_THRESHOLD}%). Restarting stack..."
            DISK_CRITICAL_NOTIFIED=0

            # Reinicia a stack
            restart_stack "Espaço em disco recuperado (${DISK_USAGE_PCT}% ≤ ${DISK_RECOVER_THRESHOLD}%). Reiniciando automaticamente."

            # Mensagem de recuperação
            WA_RECOVER="✅💾 *Servidor da Ravena — Disco Recuperado*
O espaço em disco voltou ao normal (${DISK_USAGE_PCT}% de ${DISK_TOTAL}).
Os bots foram reiniciados automaticamente. 🤖✨"

            TG_RECOVER="✅💾 <b>Espaço em Disco Recuperado</b>%0A"
            TG_RECOVER="${TG_RECOVER}Uso atual: <b>${DISK_USAGE_PCT}%</b> (${DISK_USED} de ${DISK_TOTAL} — Livre: ${DISK_AVAIL})%0A"
            TG_RECOVER="${TG_RECOVER}<i>Os containers foram reiniciados automaticamente.</i>"

            send_whatsapp "$WA_RECOVER"
            send_telegram "$TG_RECOVER"

            # Volta ao intervalo normal
            sleep "${CHECK_INTERVAL}"
            continue
        fi

        # ── MODO RECOVERY: disco ainda crítico — aguarda ────────
        if [ "$DISK_CRITICAL_NOTIFIED" -eq 1 ]; then
            echo "[health-check] DISK still critical (${DISK_USAGE_PCT}% > ${DISK_RECOVER_THRESHOLD}%). Waiting ${DISK_MONITOR_INTERVAL}s before next check..."
            sleep "${DISK_MONITOR_INTERVAL}"
            continue
        fi

        # ── CRITICO: disco acima do threshold ───────────────────
        if [ "$DISK_USAGE_PCT" -ge "$DISK_CRITICAL_THRESHOLD" ]; then
            echo "[health-check] CRITICAL DISK: ${DISK_USAGE_PCT}% (threshold: ${DISK_CRITICAL_THRESHOLD}%). Sending alerts and stopping containers in 60s..."

            WA_CRITICAL="🚨💾🚨 *Falha Crítica de Disco no Servidor da Ravena*

O disco principal atingiu ${DISK_USAGE_PCT}% de uso (${DISK_USED} de ${DISK_TOTAL}).

Os bots serão *desligados em 1 minuto* para evitar perda de dados.
⚠️ Intervenção manual necessária.

_(Os bots voltarão automaticamente quando o disco for liberado abaixo de ${DISK_RECOVER_THRESHOLD}%)_"

            TG_CRITICAL="🚨💾🚨 <b>FALHA CRÍTICA: Disco no Servidor da Ravena</b>%0A"
            TG_CRITICAL="${TG_CRITICAL}Uso do disco: <b>${DISK_USAGE_PCT}%</b> (${DISK_USED} de ${DISK_TOTAL} — Livre: ${DISK_AVAIL})%0A"
            TG_CRITICAL="${TG_CRITICAL}<i>Os containers serão desligados em 60 segundos para evitar perda de dados.</i>%0A"
            TG_CRITICAL="${TG_CRITICAL}<i>Intervenção manual necessária.</i>%0A"
            TG_CRITICAL="${TG_CRITICAL}<i>(Auto-restart quando disco voltar a ≤${DISK_RECOVER_THRESHOLD}%)</i>"

            send_whatsapp "$WA_CRITICAL"
            send_telegram "$TG_CRITICAL"

            # Aguarda 60 segundos para o humano poder intervir antes do desligamento
            echo "[health-check] Waiting 60 seconds before stopping containers..."
            sleep 60

            # Para toda a stack (exceto o próprio health-check)
            DISK_CRITICAL_NOTIFIED=1
            PROJECT_NAME=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$HOSTNAME" 2>/dev/null)
            PROJECT_NAME="${PROJECT_NAME:-ravena-ai}"
            STACK_CONTAINERS=$(docker ps --filter "label=com.docker.compose.project=${PROJECT_NAME}" --format "{{.Names}}" | grep -v "^health-check$")
            if [ -n "$STACK_CONTAINERS" ]; then
                echo "[health-check] Stopping stack containers: ${STACK_CONTAINERS}"
                docker stop ${STACK_CONTAINERS}
            fi

            echo "[health-check] All containers stopped. Entering recovery monitor mode (interval: ${DISK_MONITOR_INTERVAL}s)."
            sleep "${DISK_MONITOR_INTERVAL}"
            continue
        fi
    fi

    # ── 0b. Check SECONDARY DISK Usage (Warning only at ≥85%, no container shutdown) ──
    if [ -d "${DISK_SEC_MOUNT}" ]; then
        SEC_DEV=$(df "${DISK_SEC_MOUNT}" 2>/dev/null | awk 'NR==2 {print $1}')
        ROOT_DEV=$(df / 2>/dev/null | awk 'NR==2 {print $1}')

        # Only monitor if it's on a different device than root /
        if [ -n "$SEC_DEV" ] && [ "$SEC_DEV" != "$ROOT_DEV" ]; then
            DISK_SEC_USAGE_PCT=$(df "${DISK_SEC_MOUNT}" | awk 'NR==2 {gsub(/%/,"",$5); print $5}' 2>/dev/null)
            DISK_SEC_AVAIL=$(df -h "${DISK_SEC_MOUNT}" | awk 'NR==2 {print $4}' 2>/dev/null)
            DISK_SEC_USED=$(df -h "${DISK_SEC_MOUNT}" | awk 'NR==2 {print $3}' 2>/dev/null)
            DISK_SEC_TOTAL=$(df -h "${DISK_SEC_MOUNT}" | awk 'NR==2 {print $2}' 2>/dev/null)
            CURRENT_SEC_TIME=$(date +%s)

            if [ -n "$DISK_SEC_USAGE_PCT" ]; then
                # Recovery notification (disco secundário voltou a ≤ threshold)
                if [ "$DISK_SEC_WARN_NOTIFIED" -eq 1 ] && [ "$DISK_SEC_USAGE_PCT" -le "$DISK_SEC_RECOVER_THRESHOLD" ]; then
                    echo "[health-check] SECONDARY DISK RECOVERED: ${DISK_SEC_USAGE_PCT}% (≤${DISK_SEC_RECOVER_THRESHOLD}%)."
                    DISK_SEC_WARN_NOTIFIED=0

                    WA_SEC_RECOVER="✅💾 *Servidor da Ravena — Disco Secundário Normalizado*
O espaço no disco secundário voltou ao normal (${DISK_SEC_USAGE_PCT}% de ${DISK_SEC_TOTAL} — Livre: ${DISK_SEC_AVAIL}). 🤖✨"

                    TG_SEC_RECOVER="✅💾 <b>Disco Secundário Normalizado</b>%0A"
                    TG_SEC_RECOVER="${TG_SEC_RECOVER}Uso atual: <b>${DISK_SEC_USAGE_PCT}%</b> (${DISK_SEC_USED} de ${DISK_SEC_TOTAL} — Livre: ${DISK_SEC_AVAIL})"

                    send_whatsapp "$WA_SEC_RECOVER"
                    send_telegram "$TG_SEC_RECOVER"
                fi

                # Warning notification (disco secundário ≥ threshold de aviso)
                if [ "$DISK_SEC_USAGE_PCT" -ge "$DISK_SEC_WARN_THRESHOLD" ]; then
                    if [ "$DISK_SEC_WARN_NOTIFIED" -eq 0 ] || [ $((CURRENT_SEC_TIME - LAST_DISK_SEC_WARN_TIME)) -ge "$DISK_SEC_WARN_INTERVAL" ]; then
                        echo "[health-check] WARNING: Secondary disk usage at ${DISK_SEC_USAGE_PCT}% (threshold: ${DISK_SEC_WARN_THRESHOLD}%). Sending alerts..."
                        DISK_SEC_WARN_NOTIFIED=1
                        LAST_DISK_SEC_WARN_TIME="$CURRENT_SEC_TIME"

                        WA_SEC_WARN="⚠️💾 *Aviso de Espaço: Disco Secundário (ks500gb)*

O disco secundário atingiu ${DISK_SEC_USAGE_PCT}% de uso (${DISK_SEC_USED} de ${DISK_SEC_TOTAL} — Livre: ${DISK_SEC_AVAIL}).
⚠️ Limpeza recomendada para evitar acúmulo de downloads.
_(Os containers continuam funcionando normalmente)_"

                        TG_SEC_WARN="⚠️💾 <b>ALERTA: Disco Secundário (ks500gb)</b>%0A"
                        TG_SEC_WARN="${TG_SEC_WARN}Uso do disco secundário: <b>${DISK_SEC_USAGE_PCT}%</b> (${DISK_SEC_USED} de ${DISK_SEC_TOTAL} — Livre: ${DISK_SEC_AVAIL})%0A"
                        TG_SEC_WARN="${TG_SEC_WARN}<i>Atenção: Limpeza recomendada para downloads e cache.</i>%0A"
                        TG_SEC_WARN="${TG_SEC_WARN}<i>(Os containers continuam funcionando normalmente)</i>"

                        send_whatsapp "$WA_SEC_WARN"
                        send_telegram "$TG_SEC_WARN"
                    fi
                fi
            fi
        fi
    fi

    # ── 0. Check RAM Usage ────────────────────────────────────
    if [ -f "/proc/meminfo" ]; then
        MEM_TOTAL_KB=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null)
        MEM_AVAIL_KB=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo 2>/dev/null)

        if [ -n "$MEM_TOTAL_KB" ] && [ -n "$MEM_AVAIL_KB" ] && [ "$MEM_TOTAL_KB" -gt 0 ]; then
            MEM_USED_KB=$((MEM_TOTAL_KB - MEM_AVAIL_KB))
            RAM_USAGE_PCT=$(( (MEM_USED_KB * 100) / MEM_TOTAL_KB ))

            MEM_TOTAL_GB=$(awk -v t="$MEM_TOTAL_KB" 'BEGIN {printf "%.2f", t/1048576}')
            MEM_USED_GB=$(awk -v u="$MEM_USED_KB" 'BEGIN {printf "%.2f", u/1048576}')

            CURRENT_TIME=$(date +%s)

            if [ "$RAM_USAGE_PCT" -ge 75 ]; then
                echo "[health-check] CRITICAL: RAM usage at ${RAM_USAGE_PCT}% (${MEM_USED_GB}GB / ${MEM_TOTAL_GB}GB). Restarting bot stack..."

                TOP_PROCS=$(get_top_ram_processes)
                MSG="🚨 <b>ALERTA CRÍTICO: RAM em ${RAM_USAGE_PCT}%</b>%0A<i>Uso de memória: ${MEM_USED_GB} GB / ${MEM_TOTAL_GB} GB</i>%0A<i>Reiniciando a stack inteira do bot ravena-ai...</i>${TOP_PROCS}"

                send_telegram "$MSG"
                restart_stack "Uso excessivo de RAM (${RAM_USAGE_PCT}% ocupado - limite de 75% atingido)."

                LAST_RAM_WARN_TIME=$CURRENT_TIME
                sleep 30
                continue
            elif [ "$RAM_USAGE_PCT" -ge 70 ]; then
                TIME_DIFF=$((CURRENT_TIME - LAST_RAM_WARN_TIME))
                if [ "$LAST_RAM_WARN_TIME" -eq 0 ] || [ "$TIME_DIFF" -ge "$RAM_WARN_INTERVAL" ]; then
                    echo "[health-check] WARNING: RAM usage at ${RAM_USAGE_PCT}% (${MEM_USED_GB}GB / ${MEM_TOTAL_GB}GB). Sending Telegram alert..."

                    TOP_PROCS=$(get_top_ram_processes)
                    MSG="⚠️ <b>ALERTA: Alto uso de Memória RAM (${RAM_USAGE_PCT}%)</b>%0A<i>Uso de memória: ${MEM_USED_GB} GB / ${MEM_TOTAL_GB} GB</i>${TOP_PROCS}"

                    send_telegram "$MSG"
                    LAST_RAM_WARN_TIME=$CURRENT_TIME
                fi
            else
                LAST_RAM_WARN_TIME=0
            fi
        fi
    fi

    # ── 1. Check whatsgoapi ──────────────────────────────────
    HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 15 \
        -H "apikey: ${API_KEY}" "${TARGET_URL}")

    if [ "$HTTP_STATUS" != "200" ]; then
        WHATSGO_FAIL_COUNT=$((WHATSGO_FAIL_COUNT + 1))
        echo "[health-check] whatsgoapi failure (${WHATSGO_FAIL_COUNT}/${MAX_RETRIES}) - status: ${HTTP_STATUS}"

        if [ "$WHATSGO_FAIL_COUNT" -ge "$MAX_RETRIES" ]; then
            echo "[health-check] whatsgoapi DOWN. Restarting..."
            
            MSG="🚨 <b>SERVICE DOWN: ${WHATSGOAPI_CONTAINER}</b>%0A<i>Health check returned: ${HTTP_STATUS} (or connection failed).</i>%0A<i>Initiating Docker restart...</i>"
            MSG="${MSG}$(get_ravena_logs)"

            send_telegram "$MSG"
            restart_container "${WHATSGOAPI_CONTAINER}" "O serviço principal do WhatsApp (whatsgoapi) travou ou ficou inacessível."
            WHATSGO_FAIL_COUNT=0
            sleep 30
        fi
    else
        WHATSGO_FAIL_COUNT=0
        
        # ── 2. Check ravena-ai bot activity ─────────────────
        RAVENA_JSON=$(curl -s --max-time 15 "${RAVENA_URL}")

        if [ -n "$RAVENA_JSON" ]; then
            # Determine inactivity threshold based on time of day
            CURRENT_HOUR=$(date +%H)
            # Remove leading zero for comparison
            CURRENT_HOUR=$(echo $CURRENT_HOUR | sed 's/^0//')
            [ -z "$CURRENT_HOUR" ] || [ "$CURRENT_HOUR" = " " ] && CURRENT_HOUR=0
            
            if [ "$CURRENT_HOUR" -ge 0 ] && [ "$CURRENT_HOUR" -lt 7 ]; then
                LIMIT_MIN=90
                MAX_INACTIVE=4
            elif [ "$CURRENT_HOUR" -ge 7 ] && [ "$CURRENT_HOUR" -lt 8 ]; then
                LIMIT_MIN=45
                MAX_INACTIVE=3
            else
                LIMIT_MIN=15
                MAX_INACTIVE=2
            fi

            LIMIT_MS=$((LIMIT_MIN * 60 * 1000))

            INACTIVE_COUNT=$(echo "$RAVENA_JSON" | jq --argjson threshold "$LIMIT_MS" '
                (.payload.bots // .bots)
                | [ .[] | select(.connected == true and .lastMessageReceived != null and ((now * 1000) - .lastMessageReceived) > $threshold) ]
                | length' 2>/dev/null)

            INACTIVE_COUNT=${INACTIVE_COUNT:-0}

            if [ "$INACTIVE_COUNT" -gt "$MAX_INACTIVE" ]; then
                RAVENA_FAIL_COUNT=$((RAVENA_FAIL_COUNT + 1))
                echo "[health-check] ravena-ai unhealthy (${RAVENA_FAIL_COUNT}/${MAX_RETRIES}): ${INACTIVE_COUNT} bots inactive for >${LIMIT_MIN}min."
                
                if [ "$RAVENA_FAIL_COUNT" -ge "$MAX_RETRIES" ]; then
                    RAVENA_INACTIVE_RESTARTS=$((RAVENA_INACTIVE_RESTARTS + 1))
                    RAVENA_ALERT_SENT=1

                    if [ "$RAVENA_INACTIVE_RESTARTS" -ge 2 ]; then
                        echo "[health-check] ravena-ai UNHEALTHY persistente (${RAVENA_INACTIVE_RESTARTS}a tentativa). Reiniciando whatsgoapi e ravena-ai..."

                        MSG="🚨 <b>SERVICE UNHEALTHY (PERSISTENTE): ${RAVENA_CONTAINER} & ${WHATSGOAPI_CONTAINER}</b>%0A<i>${INACTIVE_COUNT} bots inativos por > ${LIMIT_MIN} mins mesmo após reinício prévio da Ravena.</i>%0A<i>Reiniciando whatsgoapi e ravena-ai para reestabelecer conexões do WhatsApp...</i>"
                        MSG="${MSG}$(get_ravena_logs)"

                        send_telegram "$MSG"
                        restart_container "${WHATSGOAPI_CONTAINER}" "O serviço whatsgoapi foi reiniciado automaticamente devido à inatividade persistente dos bots."
                        sleep 10
                        restart_container "${RAVENA_CONTAINER}" "O bot ravena-ai foi reiniciado automaticamente após o whatsgoapi por inatividade persistente."
                        RAVENA_INACTIVE_RESTARTS=0
                    else
                        echo "[health-check] ravena-ai UNHEALTHY. Restarting ${RAVENA_CONTAINER}..."

                        MSG="🚨 <b>SERVICE UNHEALTHY: ${RAVENA_CONTAINER}</b>%0A<i>${INACTIVE_COUNT} bots inativos por > ${LIMIT_MIN} mins.</i>%0A<i>Iniciando reinício automático do container...</i>"
                        MSG="${MSG}$(get_ravena_logs)"

                        send_telegram "$MSG"
                        restart_container "${RAVENA_CONTAINER}" "O bot foi reiniciado automaticamente pelo monitor de saúde devido à inatividade prolongada dos bots."
                    fi

                    RAVENA_FAIL_COUNT=0
                    sleep 30
                fi
            else
                if [ "$RAVENA_ALERT_SENT" -eq 1 ]; then
                    echo "[health-check] ravena-ai normalizado. Enviando confirmação de recuperação..."
                    send_telegram "✅ <b>SERVICE RECOVERED: ${RAVENA_CONTAINER}</b>%0A<i>Os bots voltaram a responder normalmente (bots inativos: ${INACTIVE_COUNT}).</i>"
                    RAVENA_ALERT_SENT=0
                fi
                RAVENA_FAIL_COUNT=0
                RAVENA_INACTIVE_RESTARTS=0
                echo "[health-check] OK (whatsgoapi: ${HTTP_STATUS}, inactive bots: ${INACTIVE_COUNT})"
            fi
        else
            RAVENA_FAIL_COUNT=$((RAVENA_FAIL_COUNT + 1))
            echo "[health-check] ravena-ai failure (${RAVENA_FAIL_COUNT}/${MAX_RETRIES}): no response."

            if [ "$RAVENA_FAIL_COUNT" -ge "$MAX_RETRIES" ]; then
                echo "[health-check] ravena-ai DOWN. Restarting..."
                RAVENA_ALERT_SENT=1

                MSG="🚨 <b>SERVICE DOWN: ${RAVENA_CONTAINER}</b>%0A<i>Health check failed to get data from ${RAVENA_URL}.</i>%0A<i>Initiating Docker restart...</i>"
                MSG="${MSG}$(get_ravena_logs)"

                send_telegram "$MSG"
                restart_container "${RAVENA_CONTAINER}" "O bot foi reiniciado automaticamente pelo monitor de saúde por não responder ao teste de conectividade."
                RAVENA_FAIL_COUNT=0
                sleep 30
            fi
        fi
    fi

    sleep "${CHECK_INTERVAL}"
done
