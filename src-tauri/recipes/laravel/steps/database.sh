# @include laravel-vars
pw=$(sql_quote "$DB_PASSWORD")
bt='`'
sql="CREATE DATABASE IF NOT EXISTS $bt$DB$bt CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
# Laravel connects over 127.0.0.1, the mariadb client over the socket (localhost)
for h in localhost 127.0.0.1; do
  sql="$sql
CREATE USER IF NOT EXISTS '$DBU'@'$h' IDENTIFIED BY '$pw';
ALTER USER '$DBU'@'$h' IDENTIFIED BY '$pw';
GRANT ALL PRIVILEGES ON $bt$DB$bt.* TO '$DBU'@'$h';"
done
# through stdin, so the password doesn't show in the process list
printf '%s\nFLUSH PRIVILEGES;\n' "$sql" | root_mysql
echo "Database $DB is ready for $DBU"
