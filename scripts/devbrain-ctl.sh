#!/usr/bin/env bash
# DevBrain 一键启停与桌面启动器控制脚本
# 用法：
#   ./scripts/devbrain-ctl.sh start    # 后台启动 server + web + collector
#   ./scripts/devbrain-ctl.sh stop     # 停止全部后台托管进程
#   ./scripts/devbrain-ctl.sh restart  # 重启全部服务
#   ./scripts/devbrain-ctl.sh status   # 查看运行状态
#   ./scripts/devbrain-ctl.sh gui      # 供 macOS DevBrain.app 双击调用

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# macOS Finder / Dock 启动的应用默认 PATH 极简，显式补全 Homebrew 与常见 Node 路径
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:${HOME}/.volta/bin:${PATH}"

RUN_DIR="${HOME}/.devbrain/run"
LOG_DIR="${HOME}/.devbrain/logs"
mkdir -p "${RUN_DIR}" "${LOG_DIR}"

SERVER_PORT=3100
if [[ -f "${REPO_DIR}/.env" ]]; then
  ENV_PORT="$(grep -E '^PORT=' "${REPO_DIR}/.env" | tail -n 1 | cut -d '=' -f 2 | tr -d '[:space:]"'\''')" || true
  if [[ -n "${ENV_PORT:-}" ]]; then
    SERVER_PORT="${ENV_PORT}"
  fi
fi

WEB_PORT=5173
SERVER_URL="http://127.0.0.1:${SERVER_PORT}"
WEB_URL="http://localhost:${WEB_PORT}"

PNPM_BIN="$(command -v pnpm || true)"
NODE_BIN="$(command -v node || true)"

notify_mac() {
  local title="$1"
  local message="$2"
  osascript -e "display notification \"${message//\"/\\\"}\" with title \"${title//\"/\\\"}\"" >/dev/null 2>&1 || true
}

is_pid_alive() {
  local pid="$1"
  [[ -n "${pid}" ]] && kill -0 "${pid}" >/dev/null 2>&1
}

read_pid() {
  local name="$1"
  local pid_file="${RUN_DIR}/${name}.pid"
  if [[ -f "${pid_file}" ]]; then
    tr -d '[:space:]' < "${pid_file}"
  fi
}

is_port_listening() {
  local port="$1"
  lsof -iTCP:"${port}" -sTCP:LISTEN -t >/dev/null 2>&1
}

is_server_ready() {
  curl -sf --max-time 1 "${SERVER_URL}/api/health" >/dev/null 2>&1
}

is_web_ready() {
  curl -sf --max-time 1 "http://127.0.0.1:${WEB_PORT}" >/dev/null 2>&1
}

is_collector_running() {
  local pid
  pid="$(read_pid collector)"
  if is_pid_alive "${pid}"; then
    return 0
  fi
  pgrep -f "apps/collector/src/cli.ts start" >/dev/null 2>&1
}

kill_tree() {
  local pid="$1"
  if ! is_pid_alive "${pid}"; then
    return 0
  fi
  local children
  children="$(pgrep -P "${pid}" 2>/dev/null || true)"
  for child in ${children}; do
    kill_tree "${child}"
  done
  kill -TERM "${pid}" >/dev/null 2>&1 || true
}

force_kill_tree() {
  local pid="$1"
  if ! is_pid_alive "${pid}"; then
    return 0
  fi
  local children
  children="$(pgrep -P "${pid}" 2>/dev/null || true)"
  for child in ${children}; do
    force_kill_tree "${child}"
  done
  kill -KILL "${pid}" >/dev/null 2>&1 || true
}

start_service() {
  local name="$1"
  local cmd="$2"
  local log_file="${LOG_DIR}/${name}.log"
  local pid_file="${RUN_DIR}/${name}.pid"

  printf '\n===== [%s] starting %s =====\n' "$(date '+%Y-%m-%d %H:%M:%S')" "${name}" >> "${log_file}"
  (
    cd "${REPO_DIR}"
    nohup /bin/zsh -lc "export PATH=\"${PATH}\"; cd \"${REPO_DIR}\" && exec ${cmd}" </dev/null >> "${log_file}" 2>&1 &
    echo $! > "${pid_file}"
  )
}

wait_for_ready() {
  local max_ticks=60 # 60 * 0.25s = 15s
  local i=0
  while (( i < max_ticks )); do
    if is_server_ready && is_web_ready; then
      return 0
    fi
    sleep 0.25
    i=$((i + 1))
  done
  return 1
}

do_start() {
  if [[ -z "${PNPM_BIN}" || -z "${NODE_BIN}" ]]; then
    echo "Error: 未找到 node 或 pnpm（当前 PATH=${PATH}）" >&2
    return 1
  fi

  if ! is_server_ready && ! is_port_listening "${SERVER_PORT}"; then
    start_service "server" "pnpm --filter @devbrain/server dev"
  fi

  if ! is_web_ready && ! is_port_listening "${WEB_PORT}"; then
    start_service "web" "pnpm --filter @devbrain/web dev"
  fi

  if ! is_collector_running; then
    start_service "collector" "pnpm --filter @devbrain/collector dev"
  fi

  if wait_for_ready; then
    echo "DevBrain started: ${WEB_URL} (API: ${SERVER_URL})"
    return 0
  else
    echo "DevBrain startup timed out. Check logs in ${LOG_DIR}" >&2
    return 1
  fi
}

do_stop() {
  for name in collector web server; do
    local pid
    pid="$(read_pid "${name}")"
    if is_pid_alive "${pid}"; then
      kill_tree "${pid}"
    fi
  done

  sleep 0.6

  for name in collector web server; do
    local pid
    pid="$(read_pid "${name}")"
    if is_pid_alive "${pid}"; then
      force_kill_tree "${pid}"
    fi
    rm -f "${RUN_DIR}/${name}.pid"
  done

  # 兜底清理仍占用 devbrain 端口或采集器命令的遗留子进程（如 tsx/vite 派生的子进程）
  local port_pids
  port_pids="$(lsof -iTCP:"${SERVER_PORT}" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [[ -n "${port_pids}" ]]; then
    kill -TERM ${port_pids} >/dev/null 2>&1 || true
  fi
  port_pids="$(lsof -iTCP:"${WEB_PORT}" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [[ -n "${port_pids}" ]]; then
    kill -TERM ${port_pids} >/dev/null 2>&1 || true
  fi
  pkill -f "apps/collector/src/cli.ts start" >/dev/null 2>&1 || true

  echo "DevBrain stopped."
}

do_status() {
  local s_icon="⚪ 未运行"
  local w_icon="⚪ 未运行"
  local c_icon="⚪ 未运行"

  if is_server_ready; then s_icon="✅ 运行中 (${SERVER_URL})"; fi
  if is_web_ready; then w_icon="✅ 运行中 (${WEB_URL})"; fi
  if is_collector_running; then c_icon="✅ 运行中"; fi

  echo "Server:    ${s_icon}"
  echo "Web:       ${w_icon}"
  echo "Collector: ${c_icon}"
  echo "Logs:      ${LOG_DIR}"
}

do_gui() {
  if is_server_ready && is_web_ready; then
    local c_label="未运行"
    if is_collector_running; then
      c_label="运行中"
    fi

    local choice
    choice="$(osascript <<EOF 2>/dev/null || true
set dlg to display dialog "DevBrain 正在后台运行中：

• 后端服务：运行中 (:${SERVER_PORT})
• Web 界面：运行中 (:${WEB_PORT})
• 本地采集器：${c_label}

日志目录：~/.devbrain/logs" with title "DevBrain 控制台" buttons {"停止服务", "重启服务", "打开网页"} default button "打开网页"
return button returned of dlg
EOF
)"

    case "${choice}" in
      "打开网页")
        open "${WEB_URL}"
        ;;
      "重启服务")
        notify_mac "DevBrain" "正在重启服务…"
        do_stop
        if do_start; then
          notify_mac "DevBrain" "服务已重启，正在打开浏览器"
          open "${WEB_URL}"
        else
          osascript -e "display alert \"DevBrain 重启失败\" message \"请查看日志目录：${LOG_DIR}\" as warning" >/dev/null 2>&1 || true
          open "${LOG_DIR}"
        fi
        ;;
      "停止服务")
        do_stop
        notify_mac "DevBrain" "已停止全部后台服务（Server / Web / Collector）"
        ;;
      *)
        # 用户点 Esc 取消，安静退出
        ;;
    esac
    return 0
  fi

  notify_mac "DevBrain" "正在后台启动服务，请稍候…"
  if do_start; then
    notify_mac "DevBrain" "已启动（Server + Web + Collector），正在打开网页"
    open "${WEB_URL}"
  else
    local action
    action="$(osascript <<EOF 2>/dev/null || true
set dlg to display dialog "DevBrain 启动超时或失败，请检查 ~/.devbrain/logs 中的日志。" with title "DevBrain 启动失败" buttons {"关闭", "打开日志目录"} default button "打开日志目录" with icon caution
return button returned of dlg
EOF
)"
    if [[ "${action}" == "打开日志目录" ]]; then
      open "${LOG_DIR}"
    fi
    return 1
  fi
}

case "${1:-status}" in
  start)
    do_start
    ;;
  stop)
    do_stop
    ;;
  restart)
    do_stop
    do_start
    ;;
  status)
    do_status
    ;;
  gui)
    do_gui
    ;;
  logs)
    open "${LOG_DIR}"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|gui|logs}" >&2
    exit 1
    ;;
esac
