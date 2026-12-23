# @include laravel-vars
ensure_cron
write_cron "$SCHED_FILE" "* * * * * {{user}} cd {{path}} && /usr/bin/php{{php}} artisan schedule:run > /dev/null 2>&1"
