#!/usr/bin/env bash
# lark-agent: start, stop and inspect the connector installed in a data directory.
#
# install.sh puts this file at <data directory>/bin/lark-agent, next to a copy of the connector
# in <data directory>/app. It works from any directory and does not need the source tree: everything
# it uses is found relative to its own location.
#
# Written for the bash 3.2 that macOS ships. The script's own text is treated as bytes (LC_ALL=C), so
# the Chinese messages can never be read as part of a variable name.
LC_ALL=C
export LC_ALL
set -u

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }

# Follow links to this file, so it also works through a symlink placed somewhere on PATH.
self="$0"
while [ -L "$self" ]; do
  target="$(readlink "$self")"
  case "$target" in /*) self="$target" ;; *) self="$(dirname -- "$self")/$target" ;; esac
done
HOME_DIR="$(CDPATH='' cd -- "$(dirname -- "$self")/.." && pwd)" || die "找不到数据目录。"
APP_DIR="$HOME_DIR/app"
LOG_DIR="$HOME_DIR/logs"
OUT="$LOG_DIR/connector.out"
LOCK="$HOME_DIR/.instance.lock"
# The process this command already asked to stop. A second SIGTERM must not be sent while it is still shutting down.
STOPPING="$HOME_DIR/.lark-agent-stopping"
# The directory this was called from may be gone by now; nothing below depends on it.
cd / 2>/dev/null || true
# What the connector prints once it can receive messages.
READY_LINE='connected to Feishu'
START_WAIT="${LARK_CONNECTOR_START_WAIT:-30}"
STOP_WAIT="${LARK_CONNECTOR_STOP_WAIT:-30}"
ROTATE_BYTES=10485760
case "$START_WAIT" in ''|*[!0-9]*) die "LARK_CONNECTOR_START_WAIT 要是秒数（整数）。" ;; esac
case "$STOP_WAIT" in ''|*[!0-9]*) die "LARK_CONNECTOR_STOP_WAIT 要是秒数（整数）。" ;; esac
# How far the start time in the lock file and the one the system reports may differ and still be the same process.
START_TOLERANCE=5

usage() {
  cat <<EOF
用法：lark-agent <命令>

  start          在后台启动
  stop           停止（等正在进行的工作收尾）；加 --force 强制结束
  restart        先停止再启动
  status         是否在运行
  logs           看最近的输出；加 -f 持续跟随
  doctor         检查配置和各 agent 是否可用
  version        已安装的版本
  help           显示这段说明

数据目录：${HOME_DIR}
EOF
}

node_bin() {
  if [ -n "${LARK_CONNECTOR_NODE:-}" ]; then printf '%s' "$LARK_CONNECTOR_NODE"; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  # The path recorded when it was installed, for shells whose PATH has no node (cron, some launchers).
  if [ -f "$HOME_DIR/bin/node-path" ]; then
    recorded="$(head -n 1 "$HOME_DIR/bin/node-path")"
    if [ -n "$recorded" ] && [ -x "$recorded" ]; then printf '%s' "$recorded"; return 0; fi
  fi
  return 1
}

need_app() {
  [ -f "$APP_DIR/src/index.ts" ] || die "找不到已安装的程序（${APP_DIR}）。请在源码目录重新运行 bash install.sh。"
  NODE="$(node_bin)" || die "找不到 node。请把 node 加进 PATH，或设置 LARK_CONNECTOR_NODE 指向它。"
}

# Seconds in what ps prints as elapsed time: [[dd-]hh:]mm:ss.
elapsed_seconds() {
  t="$1"
  days=0
  case "$t" in *-*) days="${t%%-*}"; t="${t#*-}" ;; esac
  f3=""
  IFS=: read -r f1 f2 f3 <<FIELDS
$t
FIELDS
  if [ -n "$f3" ]; then h="$f1"; m="$f2"; sec="$f3"; else h=0; m="$f1"; sec="$f2"; fi
  case "$days$h$m$sec" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s' "$(( 10#$days * 86400 + 10#$h * 3600 + 10#$m * 60 + 10#$sec ))"
}

# The process recorded in the connector's own lock file, when it is alive and really is that connector.
# A lock left by a crash, or copied from another data directory, can name a process id that now belongs
# to something else — also to another connector. So the process must have a connector's command line
# and must have started when the lock says it did.
running_pid() {
  [ -f "$LOCK" ] || return 1
  pid="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LOCK" | head -n 1)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  command_line="$(ps -p "$pid" -o command= 2>/dev/null)" || return 1
  case "$command_line" in *src/index.ts*) ;; *) return 1 ;; esac
  recorded_ms="$(sed -n 's/.*"startedAt"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LOCK" | head -n 1)"
  if [ -n "$recorded_ms" ]; then
    elapsed="$(elapsed_seconds "$(ps -p "$pid" -o etime= 2>/dev/null | tr -d ' ')")" || return 1
    drift=$(( $(date +%s) - elapsed - recorded_ms / 1000 ))
    [ "$drift" -lt 0 ] && drift=$(( -drift ))
    [ "$drift" -le "$START_TOLERANCE" ] || return 1
  fi
  printf '%s' "$pid"
}

alive() { kill -0 "$1" 2>/dev/null; }

# Waits until `$1` (a function name) succeeds, checking twice a second for at most `$2` seconds.
wait_for() {
  tries=$(( $2 * 2 ))
  while [ "$tries" -gt 0 ]; do
    "$1" && return 0
    sleep 0.5
    tries=$(( tries - 1 ))
  done
  "$1"
}

new_output() { tail -c "+$(( out_mark + 1 ))" "$OUT" 2>/dev/null; }
is_ready() { new_output | grep -q "$READY_LINE"; }
ready_or_dead() { is_ready || ! alive "$started_pid"; }
is_gone() { ! alive "$stopping_pid"; }

do_start() {
  if pid="$(running_pid)"; then
    say "已经在运行（进程 ${pid}）。"
    return 0
  fi
  need_app
  mkdir -p "$LOG_DIR" && chmod 700 "$LOG_DIR" 2>/dev/null
  if [ -f "$OUT" ] && [ "$(wc -c < "$OUT" | tr -d ' ')" -gt "$ROTATE_BYTES" ]; then mv -f "$OUT" "$OUT.1"; fi
  : >> "$OUT"
  chmod 600 "$OUT" 2>/dev/null
  out_mark="$(wc -c < "$OUT" | tr -d ' ')"
  rm -f "$STOPPING"
  # The copy an upgrade replaced is kept while the instance that was running from it is alive; that is over now.
  rm -rf "$HOME_DIR/app.old"

  # Started through node so that it gets a session of its own: closing the terminal or pressing Ctrl-C
  # here must not reach it.
  # The settings are the ones in the data directory. LARK_* variables that happen to be set in the shell this
  # is called from (another instance's, or left over from installing) would silently override them, so they are
  # not passed on. Everything else, PATH above all, is: the agent commands are found through it.
  spawned="$(cd "$APP_DIR" && LARK_CONNECTOR_HOME="$HOME_DIR" "$NODE" -e '
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const out = fs.openSync(process.argv[1], "a");
    const dropped = Object.keys(process.env).filter((name) => name.startsWith("LARK_") && name !== "LARK_CONNECTOR_HOME");
    const env = { ...process.env };
    for (const name of dropped) delete env[name];
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { detached: true, stdio: ["ignore", out, out], env });
    child.unref();
    console.log(child.pid);
    console.log(dropped.join(" "));
  ' "$OUT")" || die "启动失败：没能运行 node。"
  started_pid="$(printf '%s\n' "$spawned" | sed -n 1p)"
  dropped_names="$(printf '%s\n' "$spawned" | sed -n 2p)"
  case "$started_pid" in ''|*[!0-9]*) die "启动失败：没能运行 node。" ;; esac
  if [ -n "$dropped_names" ]; then
    say "注意：当前 shell 里设置了这些变量，没有传给 connector，配置以 ${HOME_DIR}/.env 为准：${dropped_names}"
  fi

  wait_for ready_or_dead "$START_WAIT"
  if is_ready && alive "$started_pid"; then
    say "已启动（进程 ${started_pid}）。输出在 ${OUT}"
    # What the connector itself flagged while starting, such as an agent command it could not find on PATH.
    flagged="$(new_output | grep -E 'NOT available|WARNING' | head -n 10)"
    if [ -n "$flagged" ]; then
      say "启动时有这些提示："
      printf '%s\n' "$flagged"
    fi
    return 0
  fi
  # Another start may have won the race, or the instance was started some other way: that is not a failure.
  if ! alive "$started_pid" && pid="$(running_pid)"; then
    say "已经在运行（进程 ${pid}）。"
    return 0
  fi
  if ! alive "$started_pid"; then
    say "启动失败，最后的输出："
    new_output | tail -n 20
    return 1
  fi
  say "进程在运行（${started_pid}），但 ${START_WAIT} 秒内没有连上飞书。用 lark-agent logs 查看原因。"
  return 1
}

do_stop() {
  force=0
  [ "${1:-}" = "--force" ] && force=1
  if ! stopping_pid="$(running_pid)"; then
    say "没有在运行。"
    return 0
  fi
  # Asked once. A second SIGTERM while it is finishing its work would end it on the spot, without cleaning up.
  if [ -f "$STOPPING" ] && [ "$(head -n 1 "$STOPPING")" = "$stopping_pid" ]; then
    say "进程 ${stopping_pid} 已经在停止中，继续等待……"
  else
    printf '%s\n' "$stopping_pid" > "$STOPPING"
    kill -TERM "$stopping_pid" 2>/dev/null
  fi
  if wait_for is_gone "$STOP_WAIT"; then
    rm -f "$STOPPING"
    say "已停止。"
    return 0
  fi
  if [ "$force" = 1 ]; then
    kill -KILL "$stopping_pid" 2>/dev/null
    wait_for is_gone 5 || die "没能结束进程 ${stopping_pid}。"
    rm -f "$STOPPING"
    say "已强制结束。正在运行的 agent 进程可能还在，需要的话请自行检查。"
    return 0
  fi
  say "进程 ${stopping_pid} 在 ${STOP_WAIT} 秒内没有退出，可能在等正在进行的一轮结束。可以再等一会儿，或者用 lark-agent stop --force 强制结束。"
  return 1
}

do_status() {
  if pid="$(running_pid)"; then
    elapsed="$(ps -p "$pid" -o etime= 2>/dev/null | tr -d ' ')"
    say "运行中：进程 ${pid}，已运行 ${elapsed:-?}。"
    say "数据目录：${HOME_DIR}"
    return 0
  fi
  say "没有在运行。"
  say "数据目录：${HOME_DIR}"
  return 1
}

command_name="${1:-help}"
[ "$#" -gt 0 ] && shift
case "$command_name" in
  start) do_start ;;
  stop) do_stop "${1:-}" ;;
  restart)
    if ! do_stop "${1:-}"; then
      say "没有重启：旧的进程还没有退出。"
      exit 1
    fi
    do_start
    ;;
  status) do_status ;;
  logs)
    [ -f "$OUT" ] || die "还没有输出（${OUT} 不存在）。"
    if [ "${1:-}" = "-f" ]; then exec tail -n 50 -f "$OUT"; fi
    tail -n 50 "$OUT"
    ;;
  doctor)
    need_app
    cd "$APP_DIR" && LARK_CONNECTOR_HOME="$HOME_DIR" exec "$NODE" --import tsx scripts/doctor.ts
    ;;
  version)
    if [ -f "$APP_DIR/VERSION" ]; then cat "$APP_DIR/VERSION"; else say "未知（${APP_DIR}/VERSION 不存在）"; fi
    ;;
  help|-h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
