if ! command -v supervisorctl >/dev/null; then
  echo "Supervisor isn't installed, nothing to restart"
  exit 0
fi
if [ -z "$(supervisorctl avail 2>/dev/null)" ]; then
  echo "No Supervisor programs, nothing to restart"
  exit 0
fi
supervisorctl restart all
supervisorctl status || true
