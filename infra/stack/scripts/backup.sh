#!/usr/bin/env bash
# Backup MongoDB định kỳ. Chạy làm entrypoint của service mongo-backup (image mongo, nên có
# sẵn mongodump/mongorestore/mongosh/mongod). Mỗi lượt:
#   1. mongodump --archive --gzip ra file .partial rồi đổi tên khi xong (không bao giờ để lại
#      một file trông như backup hợp lệ mà thực ra dở dang).
#   2. gzip -t: file nén không hỏng.
#   3. KHÔI PHỤC THỬ vào một mongod tạm trong chính container này và đếm document của db todo.
#      Backup chưa từng khôi phục thử thì chưa phải là backup.
#   4. Giữ BACKUP_KEEP_DAILY bản mới nhất + BACKUP_KEEP_WEEKLY bản Chủ nhật mới nhất.
#   5. Ghi metric cho node-exporter (textfile) -> Prometheus cảnh báo khi backup cũ hoặc lỗi.
# Chạy một lượt ngay khi khởi động nếu chưa có backup trong 24 giờ qua, sau đó mỗi ngày lúc
# BACKUP_HOUR_UTC giờ UTC (19 UTC = 02:00 giờ Việt Nam).
set -euo pipefail

BACKUP_DIR=/backups
TEXTFILE_DIR=/textfile
HOUR_UTC="${BACKUP_HOUR_UTC:-19}"
KEEP_DAILY="${BACKUP_KEEP_DAILY:-7}"
KEEP_WEEKLY="${BACKUP_KEEP_WEEKLY:-4}"
ROOT_USER="${MONGO_ROOT_USERNAME:?thieu MONGO_ROOT_USERNAME}"
ROOT_PW_FILE=/run/secrets/mongo_root

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [backup] $*"; }

# Mật khẩu KHÔNG đặt trên dòng lệnh (ps nhìn thấy): mongodump/mongorestore đọc từ file YAML
# --config với quyền 0600 trong /tmp của container.
write_tool_config() {
  local pw
  pw="$(tr -d '\r\n' < "$ROOT_PW_FILE")"
  # umask trong subshell để không ảnh hưởng file metric (node-exporter chạy bằng nobody phải đọc được).
  ( umask 077
    printf 'uri: "mongodb://%s:%s@mongo:27017/?authSource=admin"\n' "$ROOT_USER" "$pw" > /tmp/dump.yaml )
}

write_metrics() {
  # $1 = run_ok (0|1). Ghi ra file tạm rồi mv để node-exporter không bao giờ đọc file dở.
  local run_ok="$1" now tmp
  now="$(date +%s)"
  tmp="$TEXTFILE_DIR/.mongo_backup.prom.$$"
  {
    echo "# HELP mongo_backup_last_run_timestamp_seconds Lần chạy backup gần nhất."
    echo "# TYPE mongo_backup_last_run_timestamp_seconds gauge"
    echo "mongo_backup_last_run_timestamp_seconds $now"
    echo "# HELP mongo_backup_last_run_ok 1 nếu lần chạy gần nhất thành công (dump + kiểm + khôi phục thử)."
    echo "# TYPE mongo_backup_last_run_ok gauge"
    echo "mongo_backup_last_run_ok $run_ok"
    if [ -n "${LAST_SUCCESS_TS:-}" ]; then
      echo "# HELP mongo_backup_last_success_timestamp_seconds Thời điểm backup tốt gần nhất."
      echo "# TYPE mongo_backup_last_success_timestamp_seconds gauge"
      echo "mongo_backup_last_success_timestamp_seconds $LAST_SUCCESS_TS"
      echo "# HELP mongo_backup_last_size_bytes Kích thước backup tốt gần nhất."
      echo "# TYPE mongo_backup_last_size_bytes gauge"
      echo "mongo_backup_last_size_bytes ${LAST_SIZE:-0}"
    fi
    # Chỉ biết số document khi chính tiến trình này vừa khôi phục thử (sau khi container khởi
    # động lại mà bỏ qua lượt backup thì không có số, đừng ghi 0 gây hiểu nhầm).
    if [ -n "${LAST_DOCS:-}" ]; then
      echo "# HELP mongo_backup_last_restored_documents Số document của db todo khôi phục thử được."
      echo "# TYPE mongo_backup_last_restored_documents gauge"
      echo "mongo_backup_last_restored_documents $LAST_DOCS"
    fi
  } > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$TEXTFILE_DIR/mongo_backup.prom"
}

count_todo_docs() {
  # $1 = chuỗi kết nối. In tổng số document của mọi collection trong db todo.
  # URI (có mật khẩu) đi qua biến môi trường, không qua tham số dòng lệnh mà ps thấy được.
  MURI="$1" mongosh --quiet --nodb --eval '
    const d = connect(process.env.MURI).getSiblingDB("todo");
    let n = 0;
    d.getCollectionNames().forEach((c) => { n += d.getCollection(c).countDocuments({}); });
    print(n);'
}

verify_restore() {
  # Khôi phục vào mongod tạm (cổng 27018, chỉ nghe localhost, cache nhỏ) rồi đếm document.
  local archive="$1" dbpath=/tmp/verify-db docs
  rm -rf "$dbpath" && mkdir -p "$dbpath"
  mongod --dbpath "$dbpath" --port 27018 --bind_ip 127.0.0.1 --wiredTigerCacheSizeGB 0.25 \
    --fork --logpath /tmp/verify-mongod.log >/dev/null || return 1
  local rc=0
  mongorestore --host 127.0.0.1 --port 27018 --archive="$archive" --gzip --quiet || rc=$?
  if [ "$rc" -eq 0 ]; then
    docs="$(count_todo_docs "mongodb://127.0.0.1:27018/")" || rc=$?
  fi
  mongod --dbpath "$dbpath" --shutdown >/dev/null 2>&1 || true
  rm -rf "$dbpath"
  [ "$rc" -eq 0 ] || return "$rc"
  echo "$docs"
}

prune() {
  # Tên file có dạng mongo-YYYYmmdd-HHMMSS.archive.gz nên sắp theo tên = sắp theo thời gian.
  local keep=() f day
  mapfile -t all < <(ls -1 "$BACKUP_DIR"/mongo-*.archive.gz 2>/dev/null | sort -r)
  keep+=("${all[@]:0:$KEEP_DAILY}")
  local weekly=0
  for f in "${all[@]}"; do
    [ "$weekly" -ge "$KEEP_WEEKLY" ] && break
    day="$(basename "$f" | sed -E 's/^mongo-([0-9]{8}).*/\1/')"
    if [ "$(date -u -d "$day" +%u)" = "7" ]; then
      keep+=("$f"); weekly=$((weekly + 1))
    fi
  done
  for f in "${all[@]}"; do
    if ! printf '%s\n' "${keep[@]}" | grep -qxF "$f"; then
      log "xoá bản cũ: $(basename "$f")"
      rm -f "$f"
    fi
  done
}

# Lưu ý: run_once được gọi trong `if`, nơi bash TẮT set -e cho cả hàm — nên mọi bước quan
# trọng đều có `|| return 1` tường minh, nếu không một mongodump lỗi vẫn đi tiếp tới "xong".
run_once() {
  local ts out tmp size docs src_docs uri
  ts="$(date -u +%Y%m%d-%H%M%S)"
  out="$BACKUP_DIR/mongo-$ts.archive.gz"
  tmp="$out.partial"
  write_tool_config || return 1
  uri="$(sed -E 's/^uri: "(.*)"$/\1/' /tmp/dump.yaml)"
  log "bắt đầu -> $(basename "$out")"
  src_docs="$(count_todo_docs "$uri")" || return 1
  mongodump --config=/tmp/dump.yaml --archive="$tmp" --gzip --quiet || return 1
  gzip -t "$tmp" || return 1
  docs="$(verify_restore "$tmp")" || return 1
  # Dữ liệu có thể đổi giữa lúc đếm và lúc dump, nên chỉ coi là hỏng khi nguồn có dữ liệu mà
  # bản khôi phục thử rỗng — đó là dấu hiệu dump sai user/sai db chứ không phải chênh vài dòng.
  if [ "$src_docs" -gt 0 ] && [ "$docs" -eq 0 ]; then
    log "LỖI: nguồn có $src_docs document nhưng khôi phục thử ra 0"
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$out" || return 1
  size="$(stat -c %s "$out")"
  LAST_SUCCESS_TS="$(date +%s)"; LAST_SIZE="$size"; LAST_DOCS="$docs"
  log "xong: $(basename "$out") ${size} byte, khôi phục thử ${docs}/${src_docs} document"
  prune
}

attempt() {
  if run_once; then
    write_metrics 1
  else
    log "LỖI: lượt backup thất bại"
    rm -f "$BACKUP_DIR"/*.partial
    write_metrics 0
  fi
  rm -f /tmp/dump.yaml
}

mkdir -p "$BACKUP_DIR"
# Nhớ lại backup tốt gần nhất sau khi container khởi động lại, để metric không báo "chưa có".
latest="$(ls -1 "$BACKUP_DIR"/mongo-*.archive.gz 2>/dev/null | sort -r | head -1 || true)"
if [ -n "$latest" ]; then
  LAST_SUCCESS_TS="$(stat -c %Y "$latest")"; LAST_SIZE="$(stat -c %s "$latest")"
fi

# Chờ Mongo sẵn sàng (lúc cả stack vừa lên, mongo có thể chưa nhận kết nối).
write_tool_config
for _ in $(seq 1 60); do
  if count_todo_docs "$(sed -E 's/^uri: "(.*)"$/\1/' /tmp/dump.yaml)" >/dev/null 2>&1; then break; fi
  sleep 5
done

if [ -z "$latest" ] || [ $(( $(date +%s) - $(stat -c %Y "$latest") )) -gt 86400 ]; then
  attempt
else
  write_metrics 1
fi

while true; do
  now="$(date -u +%s)"
  next="$(date -u -d "today ${HOUR_UTC}:00" +%s)"
  [ "$next" -le "$now" ] && next="$(date -u -d "tomorrow ${HOUR_UTC}:00" +%s)"
  log "lượt kế tiếp: $(date -u -d "@$next" +%Y-%m-%dT%H:%M:%SZ)"
  sleep $(( next - now ))
  attempt
done
