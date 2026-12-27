#!/usr/bin/env bash
# Interactive installer for lark-connector. `bash install.sh --help` for usage.
#
# - Asks everything first and writes at the end. The new config is built in a temporary file and put in place
#   with one rename, so stopping or failing at any point leaves the previous state.
# - An existing .env is edited in place after a backup; settings this script does not ask about are kept.
# - The App Secret is never printed and never passed on a command line.
# - Written for bash 3.2 (the one macOS ships).
set -euo pipefail

# Bytes, not characters: the Chinese text in this file is then never taken for part of a variable name or of
# shell syntax, whatever locale the terminal uses (UTF-8, GBK, …). The text is passed through unchanged.
LC_ALL=C
export LC_ALL

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
AGENTS="claude codex agy"
MIN_NODE_MAJOR=22

ASSUME_YES=0
SKIP_DEPS=0
SKIP_DOCTOR=0
SKIP_APP=0
ADD_TO_PATH=0
HOME_ARG=""

say()  { printf '%s\n' "$*"; }
warn() { printf '注意：%s\n' "$*" >&2; }
die()  { printf '错误：%s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：bash install.sh [选项]

  （不带选项）     逐项询问关键配置，写入 <数据目录>/.env
  --home DIR       用 DIR 作数据目录，不再询问
  --yes, -y        不询问：从环境变量取 LARK_APP_ID、LARK_APP_SECRET、LARK_OWNER_OPEN_ID、
                   LARK_DEFAULT_AGENT、LARK_AGENT_SANDBOX；没给的沿用已有配置或默认值
  --skip-deps      不运行 npm install
  --skip-doctor    不运行最后的检查（npm run doctor）
  --skip-app       不在数据目录里安装运行副本和 lark-agent 命令（仍从源码目录用 npm start 启动）
  --add-to-path    和 --yes 一起用：把 lark-agent 所在目录写进 shell 的启动文件
  --help, -h       显示本说明

可以反复运行：已有配置会先备份再修改，没问到的配置项原样保留。
每次运行都会把源码目录当前的程序重新拷一份到 <数据目录>/app；正在运行的实例要 lark-agent restart 才会用上。
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1 ;;
    --skip-deps) SKIP_DEPS=1 ;;
    --skip-doctor) SKIP_DOCTOR=1 ;;
    --skip-app) SKIP_APP=1 ;;
    --add-to-path) ADD_TO_PATH=1 ;;
    --home) [ $# -ge 2 ] || die "--home 后面要跟一个目录"; HOME_ARG="$2"; shift ;;
    --home=*) HOME_ARG="${1#--home=}" ;;
    -h|--help) usage; exit 0 ;;
    *) die "不认识的参数：$1（--help 查看用法）" ;;
  esac
  shift
done

# Temporary files of the write stage; removed however the script ends. The terminal gets its echo back if the
# script is stopped while the secret is being typed.
TMP_ENV=""
TMP_ACCESS=""
# The copy of the program while it is being put together; removed if the script ends before it is in place.
APP_STAGING=""
cleanup() {
  # Each one, and the six-character-suffixed files made next to it while it was being edited.
  if [ -n "$TMP_ENV" ]; then rm -f "$TMP_ENV" "$TMP_ENV".??????; fi
  if [ -n "$TMP_ACCESS" ]; then rm -f "$TMP_ACCESS" "$TMP_ACCESS".??????; fi
  if [ -n "$APP_STAGING" ]; then rm -rf "$APP_STAGING"; fi
  if [ -t 0 ]; then stty echo 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---------- helpers ----------

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

upper() { printf '%s' "$1" | tr 'a-z' 'A-Z'; }
lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }

# ask <prompt> [default]  → ANSWER. Without prompts (--yes) the default is the answer.
ANSWER=""
ask() {
  local prompt="$1" default="${2-}" line=""
  if [ "$ASSUME_YES" = 1 ]; then ANSWER="$default"; return 0; fi
  if [ -n "$default" ]; then printf '%s [%s]: ' "$prompt" "$default"; else printf '%s: ' "$prompt"; fi
  IFS= read -r line || die "输入提前结束，安装中止，没有写入任何配置。"
  line="$(trim "$line")"
  ANSWER="${line:-$default}"
}

# ask_secret <prompt> → ANSWER (may be empty). Nothing typed is shown.
ask_secret() {
  local prompt="$1" line=""
  printf '%s: ' "$prompt"
  if [ -t 0 ]; then
    IFS= read -r -s line || die "输入提前结束，安装中止，没有写入任何配置。"
    printf '\n'
  else
    IFS= read -r line || die "输入提前结束，安装中止，没有写入任何配置。"
  fi
  ANSWER="$(trim "$line")"
}

# ask_yes_no <prompt> <default y|n> → returns 0 for yes
ask_yes_no() {
  local prompt="$1" default="$2" hint="[Y/n]"
  [ "$default" = n ] && hint="[y/N]"
  while :; do
    ask "$prompt $hint" ""
    case "$(lower "${ANSWER:-$default}")" in
      y|yes) return 0 ;;
      n|no) return 1 ;;
      *) say "  请回答 y 或 n。" ;;
    esac
  done
}

# An assignment of KEY as the connector's loader (dotenv) accepts it: optional indentation, optional `export`,
# optional spaces around `=`. The value is left in MATCHED_VALUE, still raw.
MATCHED_VALUE=""
is_assignment() {
  local line="$1" key="$2" re
  re="^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=(.*)\$"
  if [[ $line =~ $re ]]; then MATCHED_VALUE="${BASH_REMATCH[2]}"; return 0; fi
  return 1
}

# The value a raw right-hand side stands for: quotes removed; without quotes, a trailing `# comment` removed.
unquote() {
  local value
  value="$(trim "${1%$'\r'}")"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
    *) value="$(trim "${value%%#*}")" ;;
  esac
  printf '%s' "$value"
}

# current_value <file> <KEY> → the value of the last assignment (the one that counts), or nothing
current_value() {
  local file="$1" key="$2" line value=""
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    if is_assignment "$line" "$key"; then value="$(unquote "$MATCHED_VALUE")"; fi
  done < "$file"
  printf '%s' "$value"
}

# set_value <file> <KEY> <value>: the first assignment of KEY becomes `KEY=value` and any later one is dropped;
# without one, the commented example line is replaced; without that, the line is appended.
# Nothing is rewritten when the file already says so. Pure shell: the value never appears on a command line.
set_value() {
  local file="$1" key="$2" value="$3" line tmp has_active=0 written=0 example
  [ "$(current_value "$file" "$key")" = "$value" ] && return 0
  while IFS= read -r line || [ -n "$line" ]; do
    if is_assignment "$line" "$key"; then has_active=1; break; fi
  done < "$file"
  example="^#[[:space:]]*${key}="
  tmp="$(mktemp "${file}.XXXXXX")"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      if [ "$has_active" = 1 ]; then
        if is_assignment "$line" "$key"; then
          [ "$written" = 0 ] && printf '%s=%s\n' "$key" "$value"
          written=1
          continue
        fi
      elif [ "$written" = 0 ] && [[ $line =~ $example ]]; then
        printf '%s=%s\n' "$key" "$value"
        written=1
        continue
      fi
      printf '%s\n' "$line"
    done < "$file"
    [ "$written" = 1 ] || printf '%s=%s\n' "$key" "$value"
  } > "$tmp"
  mv "$tmp" "$file"
}

valid_app_id()  { case "$1" in cli_*) ;; *) return 1 ;; esac; case "${1#cli_}" in ""|*[!A-Za-z0-9]*) return 1 ;; esac; }
valid_open_id() { case "$1" in ou_*) ;; *) return 1 ;; esac; case "${1#ou_}" in ""|*[!A-Za-z0-9]*) return 1 ;; esac; }
valid_secret()  { case "$1" in ""|*[[:space:]\"\'\#=\\\`]*) return 1 ;; esac; }
valid_tier()    { case "$1" in read-only|workspace-write|full-access) ;; *) return 1 ;; esac; }
is_off()        { case "$(lower "$1")" in false|0|no|off) return 0 ;; esac; return 1; }

# ---------- 1. prerequisites ----------

say "lark-connector 安装向导"
say ""

command -v node >/dev/null 2>&1 || die "没有找到 node。需要 Node ${MIN_NODE_MAJOR} 或更高版本。"
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
case "$node_major" in
  ''|*[!0-9]*) die "读不出 Node 的版本。需要 Node ${MIN_NODE_MAJOR} 或更高版本。" ;;
esac
[ "$node_major" -ge "$MIN_NODE_MAJOR" ] || die "需要 Node ${MIN_NODE_MAJOR} 或更高版本，当前是 ${node_major}。"
say "Node ${node_major}：可以"

if [ "$SKIP_DEPS" = 0 ]; then
  command -v npm >/dev/null 2>&1 || die "没有找到 npm。"
  say "安装依赖（只装在本项目目录里，不装全局包）……"
  # Packages run their own scripts during installation; they have no business seeing the credentials.
  (cd "$ROOT" && env -u LARK_APP_SECRET -u LARK_APP_ID npm install --no-audit --no-fund) || die "npm install 失败，见上面的输出。"
fi

# What the installed copy is made of. Checked now, before anything is asked or written.
APP_ITEMS="src scripts package.json package-lock.json tsconfig.json node_modules"
if [ "$SKIP_APP" = 0 ]; then
  for item in $APP_ITEMS; do
    [ -e "$ROOT/$item" ] || die "源码目录里缺少 ${item}（${ROOT}）。node_modules 由 npm install 生成：去掉 --skip-deps 再运行一次。"
  done
  [ -f "$ROOT/scripts/lark-agent.sh" ] || die "源码目录里缺少 scripts/lark-agent.sh。"
fi

# ---------- 2. data directory ----------

DEFAULT_DATA_DIR="$HOME/.lark-agent"
# The default used to be this one. A person who has it is told, instead of quietly getting a second, empty setup.
OLD_DATA_DIR="$HOME/.lark-connector"
default_home="${LARK_CONNECTOR_HOME:-$DEFAULT_DATA_DIR}"
if [ -z "$HOME_ARG" ] && [ -z "${LARK_CONNECTOR_HOME:-}" ] && [ -f "$OLD_DATA_DIR/.env" ] && [ ! -e "$DEFAULT_DATA_DIR" ]; then
  say ""
  say "发现以前的数据目录 ${OLD_DATA_DIR}。默认的数据目录现在是 ${DEFAULT_DATA_DIR}，两种做法："
  say "  继续用原来的：重新运行 bash install.sh --home $(printf '%q' "$OLD_DATA_DIR")"
  say "  换到新的位置：先停掉 connector，再 mv $(printf '%q' "$OLD_DATA_DIR") $(printf '%q' "$DEFAULT_DATA_DIR")，然后重新运行 bash install.sh"
  say "                （换位置后各会话会从新的 agent 会话开始，之前的对话上下文接不上；配置、名单、记忆、定时任务都还在）"
  if [ "$ASSUME_YES" = 1 ]; then
    die "没有指定数据目录，而以前的数据目录还在。请按上面的一种做法处理，或者用 --home 明确指定。"
  fi
  say "直接往下走会在 ${DEFAULT_DATA_DIR} 建一份全新的配置。"
fi
if [ -n "$HOME_ARG" ]; then
  data_dir="$HOME_ARG"
else
  say ""
  say "数据目录放配置、会话记录、记忆和日志。一个数据目录对应一个飞书应用。"
  ask "数据目录" "$default_home"
  data_dir="$ANSWER"
fi
case "$data_dir" in
  "~") data_dir="$HOME" ;;
  "~/"*) data_dir="$HOME/${data_dir#"~/"}" ;;
esac
[ -n "$data_dir" ] || die "数据目录不能为空。"
case "$data_dir" in /*) ;; *) data_dir="$PWD/$data_dir" ;; esac

env_file="$data_dir/.env"
access_file="$data_dir/access-control.json"

# The file is replaced by a rename, which would turn a link into a separate copy and leave the real file behind.
[ -L "$env_file" ] && die "${env_file} 是一个符号链接。请把 --home 指向真正放配置的目录，或者先把链接换成普通文件。"
[ -e "$env_file" ] && [ ! -f "$env_file" ] && die "${env_file} 不是普通文件。"

# The copy of the program goes to <data directory>/app and replaces what is there. Only a copy this script put
# there is replaced: it carries a VERSION file. Anything else is somebody's files.
if [ "$SKIP_APP" = 0 ]; then
  if [ -L "$data_dir/app" ] || { [ -e "$data_dir/app" ] && [ ! -f "$data_dir/app/VERSION" ]; }; then
    die "${data_dir}/app 已经存在，而且不是 install.sh 放的程序副本，不能覆盖。请先把它挪走，或者换一个数据目录，或者加 --skip-app。"
  fi
fi

rerun=0
if [ -f "$env_file" ]; then
  rerun=1
  say "已有配置 ${env_file}：在它上面修改，改之前先备份；直接回车保留原值。"
elif [ -d "$data_dir" ] && [ -n "$(ls -A "$data_dir" 2>/dev/null)" ] && [ ! -e "$data_dir/sessions" ] && [ ! -e "$access_file" ]; then
  # Not a data directory yet, and not empty: its permissions are about to be tightened to the owner only.
  say "${data_dir} 已经存在，里面有别的文件。用作数据目录后，它的权限会改成只有你能访问。"
  if [ "$ASSUME_YES" = 0 ]; then
    ask_yes_no "确定用这个目录？" n || die "已取消。请换一个目录重新运行。"
  fi
fi

# Where a starting value comes from. With prompts: the existing file, then the environment; it is only a default
# the person can change. Without prompts the environment is the input, so it goes first.
existing() {
  local from_file from_env
  from_file="$(current_value "$env_file" "$1")"
  eval "from_env=\"\${$1-}\""
  if [ "$ASSUME_YES" = 1 ]; then printf '%s' "${from_env:-$from_file}"; else printf '%s' "${from_file:-$from_env}"; fi
}

# ---------- 3. Feishu app ----------

say ""
say "飞书应用的凭据在开放平台「凭证与基础信息」页。"
app_id="$(existing LARK_APP_ID)"
while :; do
  ask "App ID（cli_ 开头）" "$app_id"
  if valid_app_id "$ANSWER"; then app_id="$ANSWER"; break; fi
  [ "$ASSUME_YES" = 1 ] && die "LARK_APP_ID 没有设置或格式不对（应以 cli_ 开头）。"
  say "  App ID 以 cli_ 开头，后面是字母和数字。"
done

# The secret is only written when a new one was given: one that is kept stays exactly as it is in the file.
app_secret=""
if [ "$ASSUME_YES" = 1 ]; then
  if [ -n "${LARK_APP_SECRET-}" ]; then
    valid_secret "$LARK_APP_SECRET" || die "LARK_APP_SECRET 含有空白、引号等不能用的字符。"
    app_secret="$LARK_APP_SECRET"
  elif [ -z "$(current_value "$env_file" LARK_APP_SECRET)" ]; then
    die "LARK_APP_SECRET 没有设置。"
  fi
else
  have_secret="$(current_value "$env_file" LARK_APP_SECRET)"
  [ -n "$have_secret" ] || have_secret="${LARK_APP_SECRET-}"
  while :; do
    if [ -n "$have_secret" ]; then ask_secret "App Secret（输入不显示；直接回车保留现有的）"; else ask_secret "App Secret（输入不显示）"; fi
    if [ -z "$ANSWER" ] && [ -n "$have_secret" ]; then
      # Kept. If it only exists in the environment so far, it still has to reach the file.
      [ -z "$(current_value "$env_file" LARK_APP_SECRET)" ] && app_secret="$have_secret"
      break
    fi
    if valid_secret "$ANSWER"; then app_secret="$ANSWER"; break; fi
    say "  App Secret 不能为空，也不能含空白、引号、反引号、# 或 =。"
  done
  have_secret=""
fi

say ""
say "owner 是能用 /access 管理名单的人，填你自己在这个应用下的 open_id（ou_ 开头）。"
say "现在不知道可以留空：启动后给机器人发 /access，它会告诉你你的 open_id，再运行一次本脚本填上。"
owner_id="$(existing LARK_OWNER_OPEN_ID)"
while :; do
  ask "owner 的 open_id（可留空）" "$owner_id"
  if [ -z "$ANSWER" ] || valid_open_id "$ANSWER"; then owner_id="$ANSWER"; break; fi
  [ "$ASSUME_YES" = 1 ] && die "LARK_OWNER_OPEN_ID 格式不对（应以 ou_ 开头）。"
  say "  open_id 以 ou_ 开头，后面是字母和数字。不是邮箱，也不是手机号。"
done

# ---------- 4. agents ----------

say ""
say "检查本机的 agent 命令行工具："
enabled=""
for agent in $AGENTS; do
  key="LARK_AGENT_$(upper "$agent")"
  command_name="$(current_value "$env_file" "${key}_COMMAND")"
  [ -n "$command_name" ] || command_name="$agent"
  if command -v "$command_name" >/dev/null 2>&1; then
    say "  ${agent}：找到 $(command -v "$command_name")"
    default_answer=y
    is_off "$(current_value "$env_file" "${key}_ENABLED")" && default_answer=n
    if ask_yes_no "  启用 ${agent}？" "$default_answer"; then enabled="$enabled $agent"; fi
  else
    say "  ${agent}：没有找到，先关闭。装好后重新运行本脚本即可启用。"
  fi
done
enabled="$(trim "$enabled")"

default_agent=""
if [ -z "$enabled" ]; then
  warn "claude、codex、agy 一个都没有启用，机器人收到消息只会回错误。至少装好并登录其中一个。"
else
  wanted="$(existing LARK_DEFAULT_AGENT)"
  case " $enabled " in
    *" $wanted "*) default_agent="$wanted" ;;
    *)
      # claude first: it is the only one that can be kept from reading the connector's own files.
      case " $enabled " in *" claude "*) default_agent=claude ;; *) default_agent="${enabled%% *}" ;; esac
      if [ -n "$wanted" ]; then
        [ "$ASSUME_YES" = 1 ] && die "LARK_DEFAULT_AGENT=${wanted} 用不了：这个 agent 没有安装或没有启用（已启用：${enabled}）。"
        say "  原来的默认 agent ${wanted} 没有启用，默认改为 ${default_agent}。"
      fi
      ;;
  esac
  case "$enabled" in
    *" "*)
      while :; do
        ask "默认用哪个 agent（${enabled}）" "$default_agent"
        case " $enabled " in *" $ANSWER "*) default_agent="$ANSWER"; break ;; esac
        say "  请从这几个里选：${enabled}"
      done
      case " $enabled " in
        *" codex "*|*" agy "*)
          say "  提示：codex 和 agy 读得到本机上 connector 的配置和其他会话的文件。如果要把机器人开放给别人，建议只启用 claude。"
          ;;
      esac
      ;;
  esac
fi

say ""
say "权限档位决定 agent 在本机能做什么："
say "  1) read-only        只能读文件"
say "  2) workspace-write  可以跑命令，写入限于工作目录（默认）"
say "  3) full-access      不受限制"
tier="$(existing LARK_AGENT_SANDBOX)"
if [ -n "$tier" ] && ! valid_tier "$tier"; then
  [ "$ASSUME_YES" = 1 ] && die "LARK_AGENT_SANDBOX=${tier} 不是有效的档位，只能是 read-only、workspace-write 或 full-access。"
  say "  现有的档位「${tier}」无法识别，请重新选。"
  tier=""
fi
[ -n "$tier" ] || tier=workspace-write
while :; do
  ask "权限档位" "$tier"
  case "$ANSWER" in 1) ANSWER=read-only ;; 2) ANSWER=workspace-write ;; 3) ANSWER=full-access ;; esac
  if valid_tier "$ANSWER"; then tier="$ANSWER"; break; fi
  say "  请输入 1、2、3，或档位的名字。"
done

# ---------- 5. allow-list ----------

add_owner_to_list=0
if [ -n "$owner_id" ] && [ ! -e "$access_file" ]; then
  say ""
  say "允许名单为空时，任何能找到机器人的人都可以和它对话，而 agent 以你的身份在本机运行。"
  if ask_yes_no "把你自己加入允许名单（之后只有名单里的人和群能用）？" y; then add_owner_to_list=1; fi
fi

# ---------- 5b. the lark-agent command on PATH ----------
# Decided here, with the other questions; the shell's startup file is only touched in the write stage.

bin_dir="$data_dir/bin"
rc_known=1
case "${SHELL##*/}" in
  zsh) rc_file="${ZDOTDIR:-$HOME}/.zshrc" ;;
  bash)
    if [ "$(uname -s)" = Darwin ]; then
      # A login bash reads only the first of these that exists. Creating .bash_profile next to an existing
      # .profile would stop that one from being read, so the line goes into the file that is already in use.
      rc_file="$HOME/.profile"
      for candidate in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        if [ -e "$candidate" ]; then rc_file="$candidate"; break; fi
      done
    else
      rc_file="$HOME/.bashrc"
    fi
    ;;
  sh|dash|ksh) rc_file="$HOME/.profile" ;;
  # fish and others do not read ~/.profile and use another syntax: nothing is written for them.
  *) rc_file="$HOME/.profile"; rc_known=0 ;;
esac
# The directory as it is written into the startup file: under the home directory it is spelled with $HOME.
case "$bin_dir" in
  "$HOME"/*) path_entry="\$HOME/$(printf '%s' "${bin_dir#"$HOME"/}" | sed -e 's/[\\"$`]/\\&/g')" ;;
  *) path_entry="$(printf '%s' "$bin_dir" | sed -e 's/[\\"$`]/\\&/g')" ;;
esac
path_line="export PATH=\"${path_entry}:\$PATH\""
PATH_MARKER="# lark-connector: the lark-agent command"
on_path=0
case ":$PATH:" in *":$bin_dir:"*) on_path=1 ;; esac
if [ -f "$rc_file" ] && grep -qF "$path_line" "$rc_file"; then on_path=1; fi
# Another data directory's lark-agent that a new terminal would find first or instead: two on PATH would
# shadow each other, and a bare "lark-agent stop" would then act on whichever comes first.
other_agent=""
if [ "$on_path" = 0 ]; then
  found="$(command -v lark-agent 2>/dev/null || true)"
  if [ -n "$found" ] && [ "$found" != "$bin_dir/lark-agent" ]; then other_agent="$found"; fi
  if [ -z "$other_agent" ] && [ -f "$rc_file" ] && grep -qF "$PATH_MARKER" "$rc_file"; then other_agent="${rc_file} 里已有的一行"; fi
fi
write_path_line=0
if [ "$SKIP_APP" = 0 ] && [ "$on_path" = 0 ] && [ -n "$other_agent" ]; then
  say ""
  say "PATH 里已经有另一个数据目录的 lark-agent（${other_agent}），这里不再往 PATH 里加第二个。"
  say "这个数据目录的命令请用完整路径：${bin_dir}/lark-agent"
elif [ "$SKIP_APP" = 0 ] && [ "$on_path" = 0 ] && [ "$rc_known" = 0 ]; then
  say ""
  say "你用的 shell（${SHELL##*/}）不读 ~/.profile，这里不改它的启动文件。命令在 ${bin_dir}/lark-agent，请自己把这个目录加进 PATH。"
elif [ "$SKIP_APP" = 0 ] && [ "$on_path" = 0 ]; then
  if [ "$ASSUME_YES" = 1 ]; then
    write_path_line="$ADD_TO_PATH"
  else
    say ""
    say "安装后用 lark-agent start / stop / restart / status 管理 connector，命令在 ${bin_dir}。"
    if ask_yes_no "把这个目录加入 PATH（在 ${rc_file} 末尾加一行），这样在任何目录都能直接运行 lark-agent？" y; then write_path_line=1; fi
  fi
fi

# ---------- 6. write ----------
# Everything is prepared in temporary files next to the targets; the targets only change by the renames at the end.

umask 077
mkdir -p "$data_dir"
chmod 700 "$data_dir"

new_env="$(mktemp "$data_dir/.env.tmp.XXXXXX")"
TMP_ENV="$new_env"
if [ "$rerun" = 1 ]; then
  cat "$env_file" > "$new_env"
else
  # The example file says it is generated and not to be edited; this copy is the person's own.
  {
    printf '%s\n' "# lark-connector configuration, written by install.sh. Edit it freely; every setting is described in docs/configuration.md."
    printf '%s\n' "# Run install.sh again to change the key settings; a running connector has to be restarted to pick up changes."
    printf '\n'
    sed -e '1,/^$/d' "$ROOT/.env.example"
  } > "$new_env"
fi

set_value "$new_env" LARK_APP_ID "$app_id"
[ -n "$app_secret" ] && set_value "$new_env" LARK_APP_SECRET "$app_secret"
[ -n "$owner_id" ] && set_value "$new_env" LARK_OWNER_OPEN_ID "$owner_id"
[ -n "$default_agent" ] && set_value "$new_env" LARK_DEFAULT_AGENT "$default_agent"
set_value "$new_env" LARK_AGENT_SANDBOX "$tier"
# Each agent is spelled out, so the file shows what was chosen. A setting that already says the same in
# another accepted form (0, no, on, …) is left as it is.
for agent in $AGENTS; do
  key="LARK_AGENT_$(upper "$agent")_ENABLED"
  now="$(current_value "$new_env" "$key")"
  case " $enabled " in
    *" $agent "*) if [ -z "$now" ] || is_off "$now"; then set_value "$new_env" "$key" true; fi ;;
    *) if ! is_off "$now"; then set_value "$new_env" "$key" false; fi ;;
  esac
done
[ -n "$(current_value "$new_env" LARK_APP_SECRET)" ] || die "配置里没有 App Secret，没有写入任何内容。"
chmod 600 "$new_env"

new_access=""
if [ "$add_owner_to_list" = 1 ]; then
  new_access="$(mktemp "$data_dir/access-control.json.tmp.XXXXXX")"
  TMP_ACCESS="$new_access"
  printf '{"version":1,"revision":0,"allowed_user_ids":["%s"],"allowed_chat_ids":[],"group_no_mention_chat_ids":[]}\n' "$owner_id" > "$new_access"
  chmod 600 "$new_access"
fi

backup=""
if [ "$rerun" = 1 ]; then
  backup="$env_file.bak-$(date '+%Y%m%d-%H%M%S')-$$"
  cp "$env_file" "$backup"
  chmod 600 "$backup"
fi

# The allow-list goes first: if the second rename fails, the result is a list without a new config, never a
# new config that is open to everyone.
if [ -n "$new_access" ]; then
  mv "$new_access" "$access_file" || die "写入 ${access_file} 失败，配置没有改动。"
fi
if ! mv "$new_env" "$env_file"; then
  [ -n "$new_access" ] && rm -f "$access_file"
  [ -n "$backup" ] && rm -f "$backup"
  die "写入 ${env_file} 失败，原来的配置没有改动。"
fi

owner_shown="$owner_id"
[ -n "$owner_shown" ] || owner_shown="未设置"
agents_shown="$enabled"
[ -n "$agents_shown" ] || agents_shown="无"
[ -n "$default_agent" ] && agents_shown="${agents_shown}，默认 ${default_agent}"

say ""
[ -n "$backup" ] && say "已备份原配置：${backup}"
say "已写入 ${env_file}"
say "  App ID：${app_id}"
say "  App Secret：已设置（不显示）"
say "  owner：${owner_shown}"
say "  启用的 agent：${agents_shown}"
say "  权限档位：${tier}"
if [ "$add_owner_to_list" = 1 ]; then say "  允许名单：只有你"; fi
say "其余配置项见 docs/configuration.md，可以直接编辑这个文件。"

# Settings this script does not manage but that change what the lines above mean.
for agent in $AGENTS; do
  own_tier="$(current_value "$env_file" "LARK_AGENT_$(upper "$agent")_SANDBOX")"
  if [ -n "$own_tier" ] && [ "$own_tier" != "$tier" ]; then
    warn "${agent} 在配置里另有单独的档位 ${own_tier}，它不受上面的权限档位影响。"
  fi
done
memory_agent="$(current_value "$env_file" LARK_MEMORY_AGENT)"
if [ -n "$memory_agent" ]; then
  case " $enabled " in
    *" $memory_agent "*) ;;
    *) warn "记忆归档指定的 agent（LARK_MEMORY_AGENT=${memory_agent}）没有启用，归档会失败。" ;;
  esac
fi
if [ "$rerun" = 1 ]; then
  say ""
  say "如果 connector 正在运行，需要重启才会用上新的配置和名单。"
fi

# ---------- 6b. the installed copy and its command ----------
# The copy is put together next to its final place and swapped in, so an interrupted run leaves the old one working.

if [ "$SKIP_APP" = 0 ]; then
  say ""
  say "把程序拷一份到 ${data_dir}/app（之后启停不再需要源码目录）……"
  app_dir="$data_dir/app"
  # Left by a run that was killed outright.
  rm -rf "$data_dir"/app.new.*
  APP_STAGING="$data_dir/app.new.$$"
  mkdir -p "$APP_STAGING" || die "建不了目录 ${APP_STAGING}"
  for item in $APP_ITEMS LICENSE NOTICE; do
    [ -e "$ROOT/$item" ] || continue
    # -H: a top-level item that is a link is copied as what it points to, so the copy does not lead back to the source tree.
    cp -RH "$ROOT/$item" "$APP_STAGING/" || die "拷贝 ${item} 失败。"
  done
  app_version="$( (cd "$ROOT" && git describe --always --dirty) 2>/dev/null || true)"
  printf '%s %s\n' "${app_version:-unknown}" "$(date +%Y-%m-%d)" > "$APP_STAGING/VERSION"
  rm -rf "$app_dir.old" || die "删不掉上一次留下的 ${app_dir}.old"
  if [ -e "$app_dir" ]; then mv "$app_dir" "$app_dir.old" || die "挪不开旧的 ${app_dir}"; fi
  if ! mv "$APP_STAGING" "$app_dir"; then
    # Put the old copy back rather than leave the data directory without a program.
    if [ -e "$app_dir.old" ]; then mv "$app_dir.old" "$app_dir"; fi
    die "放不进 ${app_dir}，保留了原来的程序。"
  fi
  APP_STAGING=""
  # A connector that is running was started from the old copy and may still load files from it.
  # It is left in place until that instance is restarted: "lark-agent start" removes it.
  instance_pid=""
  if [ -f "$data_dir/.instance.lock" ]; then
    instance_pid="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$data_dir/.instance.lock" | head -n 1 || true)"
  fi
  if [ -n "$instance_pid" ] && kill -0 "$instance_pid" 2>/dev/null; then
    instance_running=1
  else
    instance_running=0
    rm -rf "$app_dir.old"
  fi

  mkdir -p "$bin_dir"
  cp "$ROOT/scripts/lark-agent.sh" "$bin_dir/lark-agent.tmp.$$" && chmod 700 "$bin_dir/lark-agent.tmp.$$" && mv -f "$bin_dir/lark-agent.tmp.$$" "$bin_dir/lark-agent" \
    || die "写不了 ${bin_dir}/lark-agent"
  # For shells whose PATH has no node when the command is run.
  command -v node > "$bin_dir/node-path"

  if [ "$write_path_line" = 1 ]; then
    { printf '\n%s\n' "$PATH_MARKER"; printf '%s\n' "$path_line"; } >> "$rc_file" \
      && say "已在 ${rc_file} 末尾加了一行。" \
      || warn "写不了 ${rc_file}，请自己把这一行加进去：${path_line}"
  fi
  if [ "$instance_running" = 1 ]; then
    say "程序已更新。connector 正在运行，用的还是原来的程序：lark-agent restart 之后才会用上新的。"
  elif [ "$rerun" = 1 ]; then
    say "程序已更新。"
  fi
fi

# ---------- 7. check ----------

doctor_failed=0
if [ "$SKIP_DOCTOR" = 0 ]; then
  say ""
  say "检查配置（npm run doctor）："
  if ! (cd "$ROOT" && LARK_CONNECTOR_HOME="$data_dir" npm run -s doctor); then
    doctor_failed=1
    warn "检查没有通过，见上面标 FAIL 的行。配置已经写入，改好后可以再运行 npm run doctor。"
  fi
fi

# ---------- 8. next steps ----------

if [ "$SKIP_APP" = 0 ]; then
  # In this terminal the directory is not on PATH yet, so the full path is what works right now.
  if [ "$on_path" = 1 ]; then start_command="lark-agent start"; else start_command="$(printf '%q' "$bin_dir/lark-agent") start"; fi
else
  start_command="cd $(printf '%q' "$ROOT") && "
  [ "$data_dir" = "$DEFAULT_DATA_DIR" ] || start_command="${start_command}LARK_CONNECTOR_HOME=$(printf '%q' "$data_dir") "
  start_command="${start_command}npm start"
fi
say ""
say "接下来："
say "  1. 飞书应用要开启机器人能力、申请权限、用「长连接」订阅事件并发布版本，清单见 README「从零安装」第 1 步。"
say "  2. 启动：${start_command}"
if [ "$SKIP_APP" = 0 ]; then
  say "     它在后台运行，提示「已启动」就可以在飞书里给机器人发消息了。"
  say "     同一个命令还有 stop、restart、status、logs、doctor；在任何目录都能运行，不需要源码目录。"
  if [ "$on_path" = 0 ] && [ "$write_path_line" = 1 ]; then
    # A script cannot change the PATH of the terminal that ran it: that terminal has to read the startup file itself.
    say "     想只写 lark-agent：新开的终端里直接可用；在当前这个终端里，先运行一次 source $(printf '%q' "$rc_file")"
  fi
  if [ "$on_path" = 0 ] && [ "$write_path_line" = 0 ] && [ -z "$other_agent" ] && [ "$rc_known" = 1 ]; then say "     想直接写 lark-agent，把这一行加进 shell 的启动文件：${path_line}"; fi
else
  say "     看到 connected to Feishu; waiting for messages 就可以在飞书里给机器人发消息了。"
fi
if [ -z "$owner_id" ]; then
  say "  3. 给机器人发 /access，它会回复你的 open_id；再运行一次 bash install.sh 把它填成 owner 并加入允许名单，然后重启 connector。"
elif [ ! -e "$access_file" ]; then
  say "  3. 允许名单还是空的：启动后给机器人发 /access add user ${owner_id}"
else
  say "  3. 要让别人或某个群也能用：给机器人发 /access add user <open_id>；群则是在那个群里 @ 机器人发 /access add chat current。"
fi

[ "$doctor_failed" = 0 ] || exit 2
