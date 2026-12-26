/**
 * Single batched, read-only probe command for server monitoring.
 *
 * POSIX `sh` compatible (Ubuntu/Debian/RHEL/CentOS/Alpine BusyBox):
 * one exec channel per sampling interval, never one per metric.
 */
export const MONITOR_INTERVAL_MS = 2000
export const MONITOR_RETRY_INTERVAL_MS = 4000
export const MONITOR_PROBE_TIMEOUT_MS = 8000
export const MONITOR_PROBE_MAX_OUTPUT_BYTES = 256 * 1024
export const MAX_HISTORY_POINTS = 60

export const MONITOR_SECTION_MARKERS = {
  uname: '===RM_UNAME===',
  stat: '===RM_STAT===',
  load: '===RM_LOAD===',
  uptime: '===RM_UPTIME===',
  mem: '===RM_MEM===',
  disk: '===RM_DISK===',
  net: '===RM_NET===',
  df: '===RM_DF===',
  ps: '===RM_PS==='
} as const

export const MONITOR_BUSYBOX_PS_MARKER = '__BUSYBOX_PS__'

export const MONITOR_PROBE_COMMAND = `sh -c '
LC_ALL=C; export LC_ALL
UNAME=$(uname -s 2>/dev/null || echo unknown)
printf "===RM_UNAME===\\n%s\\n" "$UNAME"
[ "$UNAME" = "Linux" ] || exit 0
printf "===RM_STAT===\\n"; grep "^cpu" /proc/stat 2>/dev/null || true
printf "===RM_LOAD===\\n"; cat /proc/loadavg 2>/dev/null || true
printf "===RM_UPTIME===\\n"; cat /proc/uptime 2>/dev/null || true
printf "===RM_MEM===\\n"; cat /proc/meminfo 2>/dev/null || true
printf "===RM_DISK===\\n"; cat /proc/diskstats 2>/dev/null || true
printf "===RM_NET===\\n"; cat /proc/net/dev 2>/dev/null || true
printf "===RM_DF===\\n"; df -Pk 2>/dev/null || true
printf "===RM_PS===\\n"
if ps -p $$ -o pid=,ppid=,user:32=,pcpu=,pmem=,comm=,args= --sort=-pcpu >/dev/null 2>&1; then
  ps -eo pid=,ppid=,user:32=,pcpu=,pmem=,comm=,args= --sort=-pcpu 2>/dev/null | head -n 30
elif ps -eo pid=,ppid=,user=,pcpu=,pmem=,comm=,args= >/dev/null 2>&1; then
  ps -eo pid=,ppid=,user=,pcpu=,pmem=,comm=,args= 2>/dev/null | head -n 200
else
  printf "__BUSYBOX_PS__\\n"
  ps -o pid,ppid,user,comm,args 2>/dev/null | tail -n +2 | head -n 200
fi
'`
