//! A tiny DNS server for `.test`: every name under it is 127.0.0.1, where
//! OrbStack forwards the machine's ports 80 and 443. macOS asks it through
//! `/etc/resolver/test` (`nameserver 127.0.0.1`, `port 5399`), so nothing else
//! (dnsmasq, Homebrew) is needed.
//!
//! It runs as `bauxite --dns` from a LaunchAgent (see `sites.rs`), so sites keep
//! resolving while the app is closed.

use std::net::{Ipv4Addr, UdpSocket};
use std::time::Duration;

pub const PORT: u16 = 5399;
pub const TLD: &str = "test";
const ANSWER_IP: Ipv4Addr = Ipv4Addr::LOCALHOST;
const TTL: u32 = 60;

const TYPE_A: u16 = 1;
const CLASS_IN: u16 = 1;
const RCODE_NXDOMAIN: u8 = 3;
const RCODE_NOTIMP: u8 = 4;

/// The question of a query: its name (lowercase, no trailing dot), type and
/// class, and where the question section ends.
#[derive(Debug, PartialEq)]
struct Question {
    name: String,
    qtype: u16,
    qclass: u16,
    end: usize,
}

fn parse_question(packet: &[u8]) -> Option<Question> {
    if packet.len() < 12 || u16::from_be_bytes([packet[4], packet[5]]) != 1 {
        return None;
    }
    let mut labels: Vec<String> = vec![];
    let mut i = 12;
    loop {
        let len = *packet.get(i)? as usize;
        i += 1;
        if len == 0 {
            break;
        }
        // Compression pointers never appear in a query's only question.
        if len > 63 {
            return None;
        }
        let label = packet.get(i..i + len)?;
        labels.push(String::from_utf8_lossy(label).to_ascii_lowercase());
        i += len;
    }
    let qtype = u16::from_be_bytes([*packet.get(i)?, *packet.get(i + 1)?]);
    let qclass = u16::from_be_bytes([*packet.get(i + 2)?, *packet.get(i + 3)?]);
    Some(Question { name: labels.join("."), qtype, qclass, end: i + 4 })
}

fn is_ours(name: &str) -> bool {
    name == TLD || name.ends_with(&format!(".{TLD}"))
}

/// The reply to one query packet, or None to ignore it (not a query, or garbage).
pub fn answer(query: &[u8]) -> Option<Vec<u8>> {
    // QR=0 (a query) and opcode 0 (standard).
    if query.len() < 12 || query[2] & 0xF8 != 0 {
        return None;
    }
    let q = parse_question(query)?;
    let mut out = Vec::with_capacity(q.end + 16);
    out.extend_from_slice(&query[0..2]); // id
    // QR=1, AA=1, keep RD; RA=0.
    let mut flags = [0x84 | (query[2] & 0x01), 0u8];
    let ours = is_ours(&q.name) && q.qclass == CLASS_IN;
    let give_a = ours && q.qtype == TYPE_A;
    if !ours {
        flags[1] = if is_ours(&q.name) { RCODE_NOTIMP } else { RCODE_NXDOMAIN };
    }
    out.extend_from_slice(&flags);
    out.extend_from_slice(&1u16.to_be_bytes()); // qdcount
    out.extend_from_slice(&(give_a as u16).to_be_bytes()); // ancount
    out.extend_from_slice(&[0, 0, 0, 0]); // nscount, arcount
    out.extend_from_slice(&query[12..q.end]);
    // Other types for a .test name (AAAA, MX…): NOERROR with no answers, so
    // clients fall back to the A record instead of failing.
    if give_a {
        out.extend_from_slice(&[0xC0, 0x0C]); // name: pointer to the question
        out.extend_from_slice(&TYPE_A.to_be_bytes());
        out.extend_from_slice(&CLASS_IN.to_be_bytes());
        out.extend_from_slice(&TTL.to_be_bytes());
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&ANSWER_IP.octets());
    }
    Some(out)
}

/// Serves forever on 127.0.0.1:`PORT`. Only returns when the port can't be bound.
pub fn serve() -> std::io::Error {
    let socket = match UdpSocket::bind(("127.0.0.1", PORT)) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let mut buf = [0u8; 512];
    loop {
        let Ok((n, from)) = socket.recv_from(&mut buf) else { continue };
        if let Some(reply) = answer(&buf[..n]) {
            let _ = socket.send_to(&reply, from);
        }
    }
}

/// A query for `name`'s A record.
fn query_packet(id: u16, name: &str) -> Vec<u8> {
    let mut p = id.to_be_bytes().to_vec();
    p.extend_from_slice(&[0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
    for label in name.split('.') {
        p.push(label.len() as u8);
        p.extend_from_slice(label.as_bytes());
    }
    p.push(0);
    p.extend_from_slice(&TYPE_A.to_be_bytes());
    p.extend_from_slice(&CLASS_IN.to_be_bytes());
    p
}

/// Asks the server directly (not through the system resolver): the A record for `name`.
pub fn ask(name: &str) -> Result<Ipv4Addr, String> {
    let socket = UdpSocket::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    socket.set_read_timeout(Some(Duration::from_millis(800))).map_err(|e| e.to_string())?;
    let id = (std::process::id() & 0xFFFF) as u16;
    socket.send_to(&query_packet(id, name), ("127.0.0.1", PORT)).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 512];
    let n = socket.recv(&mut buf).map_err(|_| format!("Nothing answers on 127.0.0.1:{PORT}"))?;
    let r = &buf[..n];
    if n < 12 || r[0..2] != id.to_be_bytes() || u16::from_be_bytes([r[6], r[7]]) == 0 {
        return Err(format!("No answer for {name}"));
    }
    Ok(Ipv4Addr::new(r[n - 4], r[n - 3], r[n - 2], r[n - 1]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_test_names() {
        let r = answer(&query_packet(0xBEEF, "Dine.Test")).unwrap();
        assert_eq!(&r[0..2], &[0xBE, 0xEF]);
        assert_eq!(r[2] & 0x80, 0x80, "a response");
        assert_eq!(r[3] & 0x0F, 0, "NOERROR");
        assert_eq!(u16::from_be_bytes([r[6], r[7]]), 1);
        assert_eq!(&r[r.len() - 4..], &[127, 0, 0, 1]);
        // subdomains too
        let r = answer(&query_packet(1, "api.dine.test")).unwrap();
        assert_eq!(u16::from_be_bytes([r[6], r[7]]), 1);
    }

    #[test]
    fn other_names_and_types() {
        let r = answer(&query_packet(1, "example.com")).unwrap();
        assert_eq!(r[3] & 0x0F, RCODE_NXDOMAIN);
        assert_eq!(u16::from_be_bytes([r[6], r[7]]), 0);
        let r = answer(&query_packet(1, "nottest")).unwrap();
        assert_eq!(r[3] & 0x0F, RCODE_NXDOMAIN);
        // AAAA for a .test name: NOERROR, no answer.
        let mut q = query_packet(1, "dine.test");
        let n = q.len();
        q[n - 3] = 28;
        let r = answer(&q).unwrap();
        assert_eq!(r[3] & 0x0F, 0);
        assert_eq!(u16::from_be_bytes([r[6], r[7]]), 0);
    }

    #[test]
    fn ignores_garbage() {
        assert!(answer(&[1, 2, 3]).is_none());
        let mut resp = query_packet(1, "dine.test");
        resp[2] |= 0x80; // a response, not a query
        assert!(answer(&resp).is_none());
        let mut cut = query_packet(1, "dine.test");
        cut.truncate(20);
        assert!(answer(&cut).is_none());
    }

    #[test]
    fn serves_over_udp() {
        // Port may be taken by a running Bauxite; then the real server answers, which is fine too.
        std::thread::spawn(|| serve());
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(ask("dine.test").unwrap(), Ipv4Addr::LOCALHOST);
    }
}
