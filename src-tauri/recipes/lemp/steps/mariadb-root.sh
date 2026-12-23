sql="ALTER USER 'root'@'localhost' IDENTIFIED BY '$(sql_quote "$DB_ROOT_PASSWORD")'; FLUSH PRIVILEGES;"
# a re-run finds the password already set, so socket login no longer works
if mysql -e 'SELECT 1' >/dev/null 2>&1; then
  mysql -e "$sql"
else
  MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -uroot -e "$sql"
fi
echo "Root password set"
