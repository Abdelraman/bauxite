//! Live resource use of one machine: CPU, memory, disk, network and the busiest
//! processes, read from /proc and the machine's cgroup in a single `orb` call.
//!
//! An OrbStack machine is a container in OrbStack's Linux VM: /proc/stat,
//! /proc/meminfo and the load average describe the whole VM, while the cgroup
//! files and the process list belong to this machine alone. The script samples
//! twice, half a second apart, so rates come back ready to show.

use serde::Serialize;
use std::collections::HashMap;

pub const STATS_SCRIPT: &str = r#"
cg=/sys/fs/cgroup
procs() { cat /proc/[0-9]*/stat 2>/dev/null; }
snap() {
  head -1 /proc/stat
  echo "cg $(awk '/^usage_usec/{print $2}' $cg/cpu.stat 2>/dev/null)"
  awk 'NR>2 {l=$0; sub(/:/," ",l); split(l,f," "); if (f[1]!="lo") {rx+=f[2]; tx+=f[10]}} END {print "net", rx+0, tx+0}' /proc/net/dev
  echo "t $(date +%s%N)"
}
a=$(snap); pa=$(procs)
sleep 0.5
b=$(snap); pb=$(procs)
echo "$a" | sed 's/^/1 /'
echo "$b" | sed 's/^/2 /'
echo "ncpu $(nproc)"
echo "tck $(getconf CLK_TCK)"
echo "page $(getconf PAGESIZE)"
echo "load $(cut -d' ' -f1-3 /proc/loadavg)"
awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/{printf "%s %s\n", $1, $2}' /proc/meminfo
echo "cgmem $(cat $cg/memory.current 2>/dev/null || echo 0) $(cat $cg/memory.max 2>/dev/null || echo max) $(awk '/^inactive_file /{print $2}' $cg/memory.stat 2>/dev/null)"
echo "disk $(df -kP / | awk 'NR==2{print $2, $3, $4}')"
echo "uptime $(cut -d' ' -f1 /proc/uptime) $(cut -d')' -f2 /proc/1/stat | awk '{print $20}')"
echo "nprocs $(ls -d /proc/[0-9]* | wc -l)"
{ echo "$pa" | sed 's/^/A /'; echo "$pb" | sed 's/^/B /'; } | awk '
  { o=index($0,"("); c=0; for (i=length($0); i>0; i--) if (substr($0,i,1)==")") {c=i; break}
    if (!o || !c) next
    split(substr($0,c+2), f, " "); pid=$2; name=substr($0,o+1,c-o-1); t=f[12]+f[13]
    if ($1=="A") a[pid]=t; else { b[pid]=t; r[pid]=f[22]; n[pid]=name } }
  END { for (p in b) printf "proc %s %d %d %s\n", p, b[p]-((p in a)?a[p]:b[p]), r[p], n[p] }'
"#;

/// One process, by how much CPU it used during the sample.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Proc {
    pub pid: u32,
    pub name: String,
    /// Percent of one core.
    pub cpu: f64,
    pub memory: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    /// This machine's CPU use, as a percent of all cores.
    pub cpu: f64,
    /// The whole OrbStack VM's CPU use, as a percent of all cores.
    pub vm_cpu: f64,
    pub cores: u32,
    pub load: [f64; 3],
    /// Bytes this machine uses, page cache that can be dropped left out.
    pub memory_used: u64,
    /// Bytes the machine can use: its cgroup limit, else the VM's memory.
    pub memory_total: u64,
    /// Bytes of page cache in the machine.
    pub memory_cache: u64,
    /// Bytes the whole VM uses.
    pub vm_memory_used: u64,
    pub swap_used: u64,
    pub swap_total: u64,
    pub disk_used: u64,
    pub disk_total: u64,
    /// Bytes per second, over every interface but loopback.
    pub net_rx: f64,
    pub net_tx: f64,
    pub net_rx_total: u64,
    pub net_tx_total: u64,
    /// Seconds since the machine started.
    pub uptime: u64,
    pub processes: u32,
    /// Busiest processes first.
    pub top: Vec<Proc>,
}

fn nums(rest: &str) -> Vec<f64> {
    rest.split_whitespace().filter_map(|x| x.parse().ok()).collect()
}

/// (busy, total) jiffies from a `cpu …` line of /proc/stat.
fn cpu_ticks(v: &[f64]) -> (f64, f64) {
    let total: f64 = v.iter().take(8).sum();
    let idle = v.get(3).unwrap_or(&0.0) + v.get(4).unwrap_or(&0.0);
    (total - idle, total)
}

fn pct(part: f64, whole: f64) -> f64 {
    if whole > 0.0 { (part / whole * 100.0).clamp(0.0, 100.0) } else { 0.0 }
}

pub fn parse(out: &str) -> Stats {
    let mut s = Stats::default();
    let mut sample: [HashMap<&str, Vec<f64>>; 2] = [HashMap::new(), HashMap::new()];
    let mut kv: HashMap<&str, Vec<f64>> = HashMap::new();
    let mut tck = 100.0;
    let mut page = 4096.0;
    let mut cg_max: Option<f64> = None;
    let mut procs: Vec<(u32, f64, f64, String)> = vec![];

    for line in out.lines() {
        let line = line.trim();
        let (key, rest) = line.split_once(' ').unwrap_or((line, ""));
        match key {
            "1" | "2" => {
                let i = usize::from(key == "2");
                let (k, v) = rest.split_once(' ').unwrap_or((rest, ""));
                sample[i].insert(k, nums(v));
            }
            "cgmem" => {
                let p: Vec<&str> = rest.split_whitespace().collect();
                cg_max = p.get(1).and_then(|x| x.parse().ok());
                kv.insert("cgmem", vec![
                    p.first().and_then(|x| x.parse().ok()).unwrap_or(0.0),
                    p.get(2).and_then(|x| x.parse().ok()).unwrap_or(0.0),
                ]);
            }
            "tck" => tck = rest.trim().parse().unwrap_or(100.0),
            "page" => page = rest.trim().parse().unwrap_or(4096.0),
            "proc" => {
                let mut p = rest.splitn(4, ' ');
                let (Some(pid), Some(t), Some(rss)) = (p.next(), p.next(), p.next()) else { continue };
                let (Ok(pid), Ok(t), Ok(rss)) = (pid.parse(), t.parse::<f64>(), rss.parse::<f64>()) else { continue };
                procs.push((pid, t, rss, p.next().unwrap_or("").to_string()));
            }
            _ => {
                kv.insert(key.trim_end_matches(':'), nums(rest));
            }
        }
    }

    let get = |k: &str, i: usize| kv.get(k).and_then(|v| v.get(i)).copied().unwrap_or(0.0);
    let at = |n: usize, k: &str, i: usize| sample[n].get(k).and_then(|v| v.get(i)).copied().unwrap_or(0.0);
    s.cores = get("ncpu", 0).max(1.0) as u32;
    let secs = (at(1, "t", 0) - at(0, "t", 0)) / 1e9;

    if let (Some(a), Some(b)) = (sample[0].get("cpu"), sample[1].get("cpu")) {
        let ((ba, ta), (bb, tb)) = (cpu_ticks(a), cpu_ticks(b));
        s.vm_cpu = pct(bb - ba, tb - ta);
    }
    if secs > 0.0 {
        let used_us = at(1, "cg", 0) - at(0, "cg", 0);
        s.cpu = pct(used_us, secs * 1e6 * s.cores as f64);
        s.net_rx = ((at(1, "net", 0) - at(0, "net", 0)) / secs).max(0.0);
        s.net_tx = ((at(1, "net", 1) - at(0, "net", 1)) / secs).max(0.0);
    }
    s.net_rx_total = at(1, "net", 0) as u64;
    s.net_tx_total = at(1, "net", 1) as u64;
    s.load = [get("load", 0), get("load", 1), get("load", 2)];

    let vm_total = get("MemTotal", 0) * 1024.0;
    s.vm_memory_used = (vm_total - get("MemAvailable", 0) * 1024.0).max(0.0) as u64;
    s.memory_total = cg_max.filter(|m| *m < vm_total).unwrap_or(vm_total) as u64;
    let (current, inactive) = (get("cgmem", 0), get("cgmem", 1));
    s.memory_used = (current - inactive).max(0.0) as u64;
    s.memory_cache = inactive as u64;
    s.swap_total = (get("SwapTotal", 0) * 1024.0) as u64;
    s.swap_used = ((get("SwapTotal", 0) - get("SwapFree", 0)).max(0.0) * 1024.0) as u64;

    s.disk_total = (get("disk", 0) * 1024.0) as u64;
    s.disk_used = (get("disk", 1) * 1024.0) as u64;
    s.uptime = (get("uptime", 0) - get("uptime", 1) / tck).max(0.0) as u64;
    s.processes = get("nprocs", 0) as u32;

    let window = if secs > 0.0 { secs } else { 0.5 };
    procs.sort_by(|a, b| b.1.total_cmp(&a.1).then(b.2.total_cmp(&a.2)));
    s.top = procs
        .into_iter()
        .filter(|p| p.0 != 1 || p.1 > 0.0)
        .take(6)
        .map(|(pid, t, rss, name)| Proc {
            pid,
            name,
            cpu: (t / tck / window * 100.0).max(0.0),
            memory: (rss * page) as u64,
        })
        .collect();
    s
}

pub fn read(machine: &str) -> Result<Stats, String> {
    Ok(parse(&crate::orb::run_script(machine, STATS_SCRIPT, &[])?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = "1 cpu  1000 0 1000 8000 0 0 0 0 0 0
1 cg 1000000
1 net 1000 2000
1 t 1000000000000
2 cpu  1100 0 1100 8300 0 0 0 0 0 0
2 cg 1500000
2 net 51000 4000
2 t 1000500000000
ncpu 4
tck 100
page 4096
load 1.36 1.28 1.04
MemTotal: 8000000
MemAvailable: 6000000
SwapTotal: 1000
SwapFree: 400
cgmem 1073741824 max 73741824
disk 50000000 25000000 25000000
uptime 3600.5 50000
nprocs 57
proc 129232 25 42000 node
proc 1844 1 3000 redis-server
proc 1 0 3000 systemd
proc 77 0 9000 php-fpm: pool www
";

    #[test]
    fn parses_stats() {
        let s = parse(OUT);
        assert_eq!(s.cores, 4);
        assert!((s.vm_cpu - 40.0).abs() < 0.01, "{}", s.vm_cpu);
        // 0.5 s of cgroup time over 0.5 s × 4 cores.
        assert!((s.cpu - 25.0).abs() < 0.01, "{}", s.cpu);
        assert!((s.net_rx - 100_000.0).abs() < 0.01);
        assert!((s.net_tx - 4_000.0).abs() < 0.01);
        assert_eq!(s.load, [1.36, 1.28, 1.04]);
        assert_eq!(s.memory_used, 1_000_000_000);
        assert_eq!(s.memory_cache, 73_741_824);
        assert_eq!(s.memory_total, 8_192_000_000);
        assert_eq!(s.vm_memory_used, 2_048_000_000);
        assert_eq!(s.swap_used, 600 * 1024);
        assert_eq!(s.disk_used, 25_600_000_000);
        assert_eq!(s.uptime, 3100);
        assert_eq!(s.processes, 57);
        let names: Vec<_> = s.top.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["node", "redis-server", "php-fpm: pool www"]);
        assert!((s.top[0].cpu - 50.0).abs() < 0.01);
        assert_eq!(s.top[0].memory, 42000 * 4096);
    }

    #[test]
    fn cgroup_limit_wins_when_lower() {
        let s = parse(&OUT.replace("cgmem 1073741824 max", "cgmem 1073741824 2147483648"));
        assert_eq!(s.memory_total, 2_147_483_648);
    }

    #[test]
    fn empty_output() {
        let s = parse("");
        assert_eq!(s.cpu, 0.0);
        assert!(s.top.is_empty());
    }
}

/// Against the real machine: `cargo test stats::live -- --ignored --nocapture`.
#[cfg(test)]
mod live {
    #[test]
    #[ignore]
    fn reads_ubuntu() {
        println!("{:#?}", super::read("ubuntu").unwrap());
    }
}
