//! Carries a MySQL connection over a server's SSH connection.
//!
//! The driver only speaks to a socket or a TCP port, so each connection gets a listener of
//! its own on this Mac that takes one connection and passes it on. Reaching the database
//! from the server's side is either SSH forwarding, or (when sshd forbids it, or root logs
//! in to the database by being root) a few lines of Python or Perl run there as a pipe.

use super::super::config::shq;
use super::super::conn::Conn as Ssh;
use super::super::recipes::root::Root;
use mysql_async::{Conn, OptsBuilder};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{copy_bidirectional, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, UnixListener};

/// Where the database listens, as seen from the server.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Socket(String),
    Tcp(String, u16),
}

#[derive(Clone)]
pub enum Via {
    Forward,
    /// A pipe run on the server: as root, or as the login user.
    Pipe(Option<Root>),
}

const TIMEOUT: Duration = Duration::from_secs(20);

const PYTHON: &str = r#"import os,socket,sys,threading
k,a,p=sys.argv[1:4]
try:
    if k=="s":
        s=socket.socket(socket.AF_UNIX); s.connect(a)
    else:
        s=socket.create_connection((a,int(p)),15); s.settimeout(None)
except Exception as e:
    os.write(1,("-"+str(e)).encode()); sys.exit(1)
def w(b):
    while b: b=b[os.write(1,b):]
def up():
    while True:
        b=os.read(0,65536)
        if not b: break
        s.sendall(b)
    try: s.shutdown(socket.SHUT_WR)
    except OSError: pass
w(b"+")
threading.Thread(target=up,daemon=True).start()
while True:
    b=s.recv(65536)
    if not b: break
    w(b)
"#;

const PERL: &str = r#"use strict; use Socket; my($k,$a,$p)=@ARGV; my $s;
sub bad{ syswrite(STDOUT,"-$!"); exit 1 }
if($k eq "s"){ socket($s,PF_UNIX,SOCK_STREAM,0) or bad(); connect($s,sockaddr_un($a)) or bad(); }
else{ my $i=inet_aton($a) or bad(); socket($s,PF_INET,SOCK_STREAM,getprotobyname("tcp")||6) or bad(); connect($s,sockaddr_in($p,$i)) or bad(); }
sub w{ my($h,$b)=@_; my $o=0; while($o<length $b){ my $n=syswrite($h,$b,length($b)-$o,$o); exit 1 unless defined $n; $o+=$n } }
w(\*STDOUT,"+"); my $in=1;
while(1){ my $r=""; vec($r,fileno($s),1)=1; vec($r,0,1)=1 if $in; select($r,undef,undef,undef); my $b;
if($in && vec($r,0,1)){ if(sysread(STDIN,$b,65536)){ w($s,$b) } else { $in=0; shutdown($s,1) } }
if(vec($r,fileno($s),1)){ sysread($s,$b,65536) or exit 0; w(\*STDOUT,$b) } }
"#;

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

async fn far_end(ssh: &Ssh, via: &Via, target: &Target) -> Result<Box<dyn Stream>, String> {
    let root = match via {
        Via::Forward => {
            let ch = match target {
                Target::Socket(p) => ssh.handle.channel_open_direct_streamlocal(p.clone()).await,
                Target::Tcp(h, p) => ssh.handle.channel_open_direct_tcpip(h.clone(), *p as u32, "127.0.0.1", 0).await,
            };
            return Ok(Box::new(ch.map_err(|e| format!("Can't reach the database over SSH: {e}"))?.into_stream()));
        }
        Via::Pipe(root) => root,
    };
    let args = match target {
        Target::Socket(p) => format!("s {} 0", shq(p)),
        Target::Tcp(h, p) => format!("t {} {p}", shq(h)),
    };
    let cmd = format!(
        "if command -v python3 >/dev/null; then exec python3 -c {} {args}; elif command -v perl >/dev/null; then exec perl -e {} {args}; \
         else printf %s '-the server forbids SSH forwarding, and has no python3 or perl to do without it'; fi",
        shq(PYTHON),
        shq(PERL)
    );
    let cmd = root.as_ref().map(|r| r.wrap(&cmd)).unwrap_or_else(|| format!("sh -c {}", shq(&cmd)));
    let ch = ssh.handle.channel_open_session().await.map_err(|e| e.to_string())?;
    ch.exec(true, cmd).await.map_err(|e| e.to_string())?;
    let mut io = ch.into_stream();
    if let Some(r) = root {
        io.write_all(r.stdin().as_bytes()).await.map_err(|e| e.to_string())?;
    }
    let mut first = [0u8; 1];
    match io.read(&mut first).await {
        Ok(1) if first[0] == b'+' => Ok(Box::new(io)),
        Ok(1) => {
            let mut why = vec![];
            let _ = (&mut io).take(500).read_to_end(&mut why).await;
            Err(format!("Can't reach the database on the server: {}", String::from_utf8_lossy(&why).trim()))
        }
        _ => Err("Can't reach the database on the server: the connection closed".into()),
    }
}

#[derive(Debug)]
pub enum Fail {
    /// Nothing answered: another way there may work.
    Reach(String),
    /// The database answered and said no.
    Refused(String),
}

impl Fail {
    pub fn text(self) -> String {
        match self {
            Fail::Reach(e) | Fail::Refused(e) => e,
        }
    }
}

/// Logs in to the database behind `target`.
pub async fn connect(ssh: &Arc<Ssh>, via: &Via, target: &Target, opts: OptsBuilder) -> Result<Conn, Fail> {
    let work = async {
        let mut far = far_end(ssh, via, target).await.map_err(Fail::Reach)?;
        // The local side is the same kind as the far one: over TCP the driver encrypts a
        // MySQL 8 password, which that server insists on.
        let (opts, dir) = match target {
            Target::Socket(_) => {
                let dir = private_dir().map_err(Fail::Reach)?;
                let path = dir.0.join("s");
                let l = UnixListener::bind(&path).map_err(|e| Fail::Reach(format!("Can't open a local socket: {e}")))?;
                tauri::async_runtime::spawn(async move {
                    if let Ok(Ok((mut near, _))) = tokio::time::timeout(TIMEOUT, l.accept()).await {
                        drop(l);
                        let _ = copy_bidirectional(&mut near, &mut far).await;
                    }
                });
                (opts.socket(Some(path.to_string_lossy().into_owned())), Some(dir))
            }
            Target::Tcp(..) => {
                let l = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| Fail::Reach(format!("Can't open a local port: {e}")))?;
                let port = l.local_addr().map_err(|e| Fail::Reach(e.to_string()))?.port();
                tauri::async_runtime::spawn(async move {
                    if let Ok(Ok((mut near, _))) = tokio::time::timeout(TIMEOUT, l.accept()).await {
                        drop(l);
                        let _ = near.set_nodelay(true);
                        let _ = copy_bidirectional(&mut near, &mut far).await;
                    }
                });
                (opts.ip_or_hostname("127.0.0.1").tcp_port(port).prefer_socket(false), None)
            }
        };
        let c = Conn::new(opts).await.map_err(|e| match &e {
            mysql_async::Error::Server(_) => Fail::Refused(super::text(&e)),
            _ => Fail::Reach(super::text(&e)),
        });
        drop(dir);
        c
    };
    tokio::time::timeout(TIMEOUT, work).await.map_err(|_| Fail::Reach("The database took too long to answer".into()))?
}

/// A folder only this user can enter, removed when dropped.
struct PrivateDir(std::path::PathBuf);

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn private_dir() -> Result<PrivateDir, String> {
    use std::os::unix::fs::DirBuilderExt;
    let mut id = [0u8; 6];
    getrandom::fill(&mut id).map_err(|e| e.to_string())?;
    let name: String = id.iter().map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("bx-{name}"));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|e| format!("Can't make a temporary folder: {e}"))?;
    Ok(PrivateDir(dir))
}
