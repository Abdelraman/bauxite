if [ -n "$(swapon --show --noheadings)" ]; then
  echo "Swap is already on, leaving it as is"
  swapon --show
  exit 0
fi
if [ -e /swapfile ]; then
  echo "/swapfile exists but isn't used as swap; remove it or turn it on (swapon /swapfile), then run this again" >&2
  exit 1
fi
mem_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
# the size of the RAM, between 1 and 4 GB
size_mb=$mem_mb
[ "$size_mb" -le 4096 ] || size_mb=4096
[ "$size_mb" -ge 1024 ] || size_mb=1024
free_mb=$(df -Pm / | awk 'NR == 2 { print $4 }')
if [ "$free_mb" -lt $((size_mb + 2048)) ]; then
  echo "Only $free_mb MB free on /, not enough for $size_mb MB of swap; skipping" >&2
  exit 0
fi
fallocate -l "${size_mb}M" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count="$size_mb" status=none
chmod 600 /swapfile
mkswap /swapfile
if ! swapon /swapfile; then
  rm -f /swapfile
  echo "This server doesn't allow swap (e.g. a container); skipping" >&2
  exit 0
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
# use swap only as a last resort
echo 'vm.swappiness=10' > /etc/sysctl.d/99-termy-swap.conf
sysctl -p /etc/sysctl.d/99-termy-swap.conf
swapon --show
free -h
