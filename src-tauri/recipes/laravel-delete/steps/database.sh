# @include delete-vars
[ -n "$DB_NAME" ] || { echo "No database to delete"; exit 0; }
if [ -f "$APP_DIR/.env" ]; then
  why=$(db_keep "$APP_DIR")
  [ -z "$why" ] || fail "The database has to stay: $why"
fi
case "$DB_NAME" in mysql|sys|information_schema|performance_schema) fail "$DB_NAME is a system database" ;; esac
bt='`'
root_mysql -e "DROP DATABASE IF EXISTS $bt$DB_NAME$bt"
echo "Dropped the database $DB_NAME"
case "$DB_USER" in ''|root|mysql|mariadb.sys|debian-sys-maint) echo "The database user ${DB_USER:-(none)} stays"; exit 0 ;; esac
for d in $(other_apps "$APP_DIR"); do
  if [ "$(env_val "$d/.env" DB_USERNAME)" = "$DB_USER" ]; then
    echo "The database user $DB_USER stays: $d uses it too"
    exit 0
  fi
done
# rights on other databases, or on all of them
more=$(root_mysql -NBe "SELECT COUNT(*) FROM mysql.db WHERE User = '$DB_USER' AND REPLACE(Db, '\\\\_', '_') <> '$DB_NAME'")
super=$(root_mysql -NBe "SELECT COUNT(*) FROM mysql.user WHERE User = '$DB_USER' AND (Super_priv = 'Y' OR Select_priv = 'Y')")
if [ "$more" != 0 ] || [ "$super" != 0 ]; then
  echo "The database user $DB_USER stays: it has rights on other databases"
  exit 0
fi
root_mysql -NBe "SELECT CONCAT('DROP USER ', QUOTE(User), '@', QUOTE(Host), ';') FROM mysql.user WHERE User = '$DB_USER'" | root_mysql
echo "Dropped the database user $DB_USER"
