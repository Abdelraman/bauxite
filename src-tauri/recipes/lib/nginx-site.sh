fail() { echo "$*" >&2; exit 1; }
# www.$DOMAIN when it should redirect to $DOMAIN (the option is on and it has a DNS record), else empty
WWW_NAME=""
case "$DOMAIN" in
  www.*) ;;
  *)
    if [ -n "$WWW" ]; then
      if getent ahosts "www.$DOMAIN" >/dev/null 2>&1; then
        WWW_NAME="www.$DOMAIN"
      else
        echo "www.$DOMAIN has no DNS record, so only $DOMAIN is set up; add one (e.g. a CNAME to $DOMAIN) and run this again to redirect www too" >&2
      fi
    fi
    ;;
esac
# lay out $DOMAIN's servers in the site file $1: the site itself answers to $DOMAIN only, www.$DOMAIN
# redirects to it, and once the site has HTTPS so does http. $2=https moves the site to HTTPS with the
# certificate in /etc/letsencrypt/live/$DOMAIN; without it a site that has HTTPS keeps it.
# Earlier redirects for these names (certbot's, or added by hand) are replaced; the rest of the site and
# servers for other names stay. Puts the file back when Nginx rejects the result.
site_layout() {
  local conf=$1 new old err
  command -v perl >/dev/null || apt-get install -y perl
  new=$(mktemp)
  old=$(mktemp)
  cat "$conf" > "$old"
  if ! SITE_D="$DOMAIN" SITE_WWW="$WWW_NAME" SITE_HTTPS="${2:-}" perl -0777 - "$conf" > "$new" <<'PERL'
use strict;
use warnings;
my ($d, $www, $https) = @ENV{qw(SITE_D SITE_WWW SITE_HTTPS)};
my $t = <>;
# split the file into top-level servers and what's between them, skipping braces in comments and quotes
my (@parts, $depth, $from, $start);
($depth, $from) = (0, 0);
while ($t =~ /\G(?:(?<![^\s;{}])\#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|([{}])|(?<![^\s;{}])(server)(?=\s*\{)|.)/gs) {
  if (defined $2 && $depth == 0) { $start = $-[2]; }
  elsif (defined $1 && $1 eq '{') { $depth++; }
  elsif (defined $1) {
    $depth--;
    die "unbalanced braces\n" if $depth < 0;
    if ($depth == 0 && defined $start) {
      push @parts, [0, substr($t, $from, $start - $from)], [1, substr($t, $start, pos($t) - $start)];
      ($from, $start) = (pos($t), undef);
    }
  }
}
die "unbalanced braces\n" if $depth;
push @parts, [0, substr($t, $from)];

my $ours = sub { $_[0] eq $d || $_[0] eq "www.$d" };
my $names_re = qr/^([ \t]*)server_name\s+([^;]*);/m;
my (@site, @drop);
for my $i (grep { $parts[$_][0] } 0 .. $#parts) {
  my $b = $parts[$i][1];
  my @n = map { split ' ', $_->[1] } map { [/$names_re/] } $b =~ /(^[ \t]*server_name\s+[^;]*;)/mg;
  next unless grep { $ours->($_) } @n;
  my $content = $b =~ /^\s*(?:root|location|proxy_pass)\s/m;
  if ($content) { push @site, $i; }
  elsif (!grep { !$ours->($_) } @n) { push @drop, $i; }
  else { $parts[$i][1] =~ s/$names_re/"$1server_name " . join(' ', grep { !$ours->($_) } split ' ', $2) . ';'/ge; }
}
die "no server for $d\n" unless @site;
die "more than one server for $d with a site in it\n" if @site > 1;

for my $i (@drop) {
  $parts[$i][1] = '';
  # and the comment right above it
  $parts[$i - 1][1] =~ s/(?:^[ \t]*\#[^\n]*\n)+[ \t]*\z//m;
}
my $s = \$parts[$site[0]][1];
$$s =~ s/$names_re/"$1server_name " . join(' ', $d, grep { !$ours->($_) } split ' ', $2) . ';'/ge;
my $listen443 = qr/^[ \t]*listen\s+(?:\S*:)?443\b[^;]*;/m;
if ($https) {
  $$s =~ s/^[ \t]*listen\s+(?:\S*:)?80(?=[\s;])[^;]*;[^\n]*\n//mg;
  my $live = "/etc/letsencrypt/live/$d";
  my $l = '';
  $l .= "    listen 443 ssl;\n    listen [::]:443 ssl;\n" unless $$s =~ $listen443;
  # already on this certificate: its TLS lines stay as they are
  unless ($$s =~ /^[ \t]*ssl_certificate\s+\Q$live\E\/fullchain\.pem\s*;/m && $$s =~ /^[ \t]*ssl_certificate_key\s+\Q$live\E\/privkey\.pem\s*;/m) {
    $$s =~ s/^[ \t]*(?:ssl_certificate(?:_key)?|ssl_dhparam)\s[^;]*;[^\n]*\n//mg;
    $$s =~ s/^[ \t]*include\s+\/etc\/letsencrypt\/[^;]*;[^\n]*\n//mg;
    $l .= "    ssl_certificate $live/fullchain.pem;\n    ssl_certificate_key $live/privkey.pem;\n";
    $l .= "    include /etc/letsencrypt/options-ssl-nginx.conf;\n" if -e '/etc/letsencrypt/options-ssl-nginx.conf';
    $l .= "    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;\n" if -e '/etc/letsencrypt/ssl-dhparams.pem';
  }
  $$s =~ s/^(server\s*\{)[ \t]*\n?/$1\n$l/;
}

my $add = '';
my $server = sub { "\n# $_[0]\nserver {\n" . join('', map { "    $_\n" } @{$_[1]}) . "\n    return 301 $_[2]://$d\$request_uri;\n}\n" };
my @http = ('listen 80;', 'listen [::]:80;');
if ($$s =~ $listen443) {
  if ($www) {
    # the same certificate and TLS settings; socket options may only be given once per address
    my @l = $$s =~ /^[ \t]*((?:listen\s+(?:\S*:)?443\b|http2\s|ssl_\w+\s|include\s+\/etc\/letsencrypt\/)[^;]*;)/mg;
    for (@l) { s/\s+(?:default_server|reuseport|deferred|ipv6only=\w+|backlog=\d+)\b//g if /^listen/; }
    $add .= $server->("https://$www -> https://$d", [@l, "server_name $www;"], 'https');
  }
  $add .= $server->('http -> https', [@http, 'server_name ' . join(' ', $d, $www || ()) . ';'], 'https')
    unless $$s =~ /^[ \t]*listen\s+(?:\S*:)?80[\s;]/m;
} elsif ($www) {
  $add .= $server->("$www -> $d", [@http, "server_name $www;"], '$scheme');
}
my $out = join '', map { $_->[1] } @parts;
$out =~ s/\n{3,}/\n\n/g;
$out =~ s/\s*\z/\n/;
print $out, $add;
PERL
  then
    rm -f "$new" "$old"
    echo "Couldn't lay out $conf (see above): set up the redirects to $DOMAIN in it by hand" >&2
    return 1
  fi
  cat "$new" > "$conf"
  if ! err=$(nginx -t 2>&1); then
    cat "$old" > "$conf"
    rm -f "$new" "$old"
    echo "$err" >&2
    echo "Nginx rejects the new $conf, put the old one back" >&2
    return 1
  fi
  rm -f "$new" "$old"
}
# the certificate in /etc/letsencrypt/live/$DOMAIN covers the site's names and isn't close to expiring
cert_ok() {
  local n pem="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
  [ -s "$pem" ] && openssl x509 -in "$pem" -noout -checkend 2592000 >/dev/null || return 1
  for n in $DOMAIN $WWW_NAME; do
    openssl x509 -in "$pem" -noout -checkhost "$n" | grep -q 'does match' || return 1
  done
}
# get (or extend to www) the certificate; $@ goes to certbot. It only gets the certificate: site_layout
# writes the HTTPS servers. certbot reloads Nginx after renewals (--nginx is kept as the installer)
get_cert() {
  local n names=""
  if cert_ok; then
    echo "Using the existing certificate for $DOMAIN${WWW_NAME:+ and $WWW_NAME}"
    return 0
  fi
  echo "Getting a certificate for $DOMAIN${WWW_NAME:+ and $WWW_NAME}"
  for n in $DOMAIN $WWW_NAME; do names="$names -d $n"; done
  # shellcheck disable=SC2086
  certbot certonly --nginx --cert-name "$DOMAIN" $names --renew-with-new-domains --keep-until-expiring --non-interactive --agree-tos "$@"
}
