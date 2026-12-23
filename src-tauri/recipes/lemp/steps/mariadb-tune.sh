mem_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
# keep the data in memory: a quarter of the RAM (the default is only 128 MB)
pool_mb=$((mem_mb / 4))
[ "$pool_mb" -ge 256 ] || pool_mb=256
# redo log: a quarter of the buffer pool, between 128 MB and 1 GB
log_mb=$((pool_mb / 4))
[ "$log_mb" -le 1024 ] || log_mb=1024
[ "$log_mb" -ge 128 ] || log_mb=128
conf=/etc/mysql/mariadb.conf.d/99-termy.cnf
slow=/var/log/mysql/mariadb-slow.log
new=$(mktemp)
cat > "$new" <<CNF
# written by Termy's PHP + Nginx + MariaDB recipe; re-running it overwrites this file
# sized for $mem_mb MB of RAM
[mysqld]
innodb_buffer_pool_size = ${pool_mb}M
innodb_log_file_size = ${log_mb}M
# keep more temporary tables in memory instead of on disk
tmp_table_size = 64M
max_heap_table_size = 64M
# reload the hot data into the buffer pool after a restart
innodb_buffer_pool_dump_at_shutdown = 1
innodb_buffer_pool_load_at_startup = 1
# queries slower than 1 second, with their query plan
slow_query_log = 1
slow_query_log_file = $slow
long_query_time = 1
log_slow_verbosity = query_plan,explain
CNF
mkdir -p /var/log/mysql
chown mysql:adm /var/log/mysql
if cmp -s "$new" "$conf"; then
  rm -f "$new"
  echo "$conf is up to date, MariaDB isn't restarted"
else
  mv "$new" "$conf"
  chmod 644 "$conf"
  echo "Wrote $conf (buffer pool ${pool_mb}M for $mem_mb MB of RAM); restarting MariaDB, open connections drop for a few seconds"
  systemctl restart mariadb
fi
# rotate the slow log weekly, unless the MariaDB package already does
if ! grep -qs "$slow" /etc/logrotate.d/mariadb /etc/logrotate.d/mysql-server; then
  cat > /etc/logrotate.d/termy-mariadb-slow <<ROTATE
$slow {
    weekly
    rotate 4
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
ROTATE
fi
sql="SELECT @@innodb_buffer_pool_size DIV 1048576 AS buffer_pool_mb, @@innodb_log_file_size DIV 1048576 AS redo_log_mb, @@tmp_table_size DIV 1048576 AS tmp_table_mb, @@slow_query_log AS slow_log, @@long_query_time AS slow_after_s, @@slow_query_log_file AS slow_log_file;"
if mysql -e 'SELECT 1' >/dev/null 2>&1; then
  mysql -e "$sql"
else
  MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -uroot -e "$sql"
fi
