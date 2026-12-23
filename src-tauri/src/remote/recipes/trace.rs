//! Turns a step's raw output into what's shown: its commands picked out of bash's
//! trace, and its secrets hidden.

/// Starts each line of bash's command trace (`PS4`), repeated once per nesting level.
pub const MARK: char = '\x1e';

const CMD: &str = "\x1b[1;36m$\x1b[0m\x1b[1m ";
const RESET: &str = "\x1b[0m";

/// Splits stderr into output and the `set -x` trace in it, as it arrives in chunks.
///
/// A trace line is held until it ends: a newline outside the `'…'` or `$'…'` quotes bash
/// puts around arguments. Only the step's own top-level commands are kept, cut to one line.
/// Everything else passes straight through, so progress bars still move.
#[derive(Default)]
pub struct Trace {
    held: Option<String>,
    quote: Quote,
    escaped: bool,
    mid_line: bool,
}

#[derive(Default, PartialEq, Clone, Copy)]
enum Quote {
    #[default]
    None,
    Plain,
    /// `$'…'`, where a backslash escapes
    Dollar,
}

impl Trace {
    pub fn push(&mut self, text: &str) -> String {
        let mut out = String::new();
        for c in text.chars() {
            if let Some(held) = &mut self.held {
                if self.escaped {
                    self.escaped = false;
                } else if c == '\\' && self.quote != Quote::Plain {
                    self.escaped = true;
                } else if self.quote != Quote::None {
                    if c == '\'' {
                        self.quote = Quote::None;
                    }
                } else if c == '\'' {
                    self.quote = if held.ends_with('$') { Quote::Dollar } else { Quote::Plain };
                } else if c == '\n' {
                    out.push_str(&command(held));
                    self.held = None;
                    continue;
                }
                held.push(c);
            } else if c == MARK {
                // a trace line can follow output that didn't end its own line
                if self.mid_line {
                    out.push('\n');
                    self.mid_line = false;
                }
                self.held = Some(MARK.into());
                self.quote = Quote::None;
                self.escaped = false;
            } else {
                out.push(c);
                self.mid_line = c != '\n';
            }
        }
        out
    }
}

/// A finished trace line as it's shown, or nothing when it isn't one of the step's own commands.
fn command(line: &str) -> String {
    let rest = line.trim_start_matches(MARK);
    let depth = line.chars().take_while(|c| *c == MARK).count();
    // nested in $(…), or (with an "f") inside a function
    let Some(cmd) = rest.strip_prefix("+ ").filter(|_| depth == 1) else { return String::new() };
    let mut lines = cmd.split('\n');
    let first = lines.next().unwrap_or_default();
    let word = first.split(' ').next().unwrap_or_default();
    // their trace only repeats their output
    if matches!(word, "echo" | "printf" | ":") {
        return String::new();
    }
    let more = match lines.count() {
        0 => String::new(),
        n => format!(" … (+{n} lines)"),
    };
    format!("{CMD}{}{more}{RESET}\n", hide_assignments(first))
}

/// `DB_PASSWORD='x'` → `DB_PASSWORD=••••`, for secrets that aren't among the form's values
/// (an app key read from .env, a generated password).
fn hide_assignments(cmd: &str) -> String {
    let mut out = String::new();
    let mut rest = cmd;
    while let Some(eq) = rest.find('=') {
        let (head, tail) = (&rest[..=eq], &rest[eq + 1..]);
        out.push_str(head);
        let name = head[..eq].rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).next().unwrap_or_default().to_lowercase();
        if ["pass", "pw", "key", "token", "secret"].iter().any(|w| name.contains(w)) && !tail.is_empty() && !tail.starts_with(char::is_whitespace) {
            out.push_str("••••");
            rest = &tail[word_len(tail)..];
        } else {
            rest = tail;
        }
    }
    out + rest
}

/// How long the shell word at the start is, quotes included.
fn word_len(s: &str) -> usize {
    let (mut quoted, mut escaped) = (false, false);
    for (i, c) in s.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\'' {
            quoted = !quoted;
        } else if c == '\\' && !quoted {
            escaped = true;
        } else if c.is_whitespace() && !quoted {
            return i;
        }
    }
    s.len()
}

/// Hides secrets in streamed text, also when one arrives split between two chunks.
pub struct Mask {
    secrets: Vec<String>,
    held: String,
}

impl Mask {
    pub fn new(secrets: impl IntoIterator<Item = String>) -> Self {
        let mut all = vec![];
        for s in secrets.into_iter().filter(|s| s.chars().count() >= 3) {
            // as bash's trace and the scripts' SQL write a quote inside quotes
            if s.contains('\'') {
                all.push(s.replace('\'', r"'\''"));
                all.push(s.replace('\'', "''"));
            }
            // a multi-line secret is shown line by line
            if s.contains('\n') {
                all.extend(s.lines().filter(|l| l.len() >= 8).map(str::to_string));
            }
            all.push(s);
        }
        all.sort_by_key(|s| std::cmp::Reverse(s.len()));
        all.dedup();
        Mask { secrets: all, held: String::new() }
    }

    pub fn push(&mut self, text: &str) -> String {
        self.held.push_str(text);
        self.scan(false)
    }

    /// The end of the output: whatever was kept back.
    pub fn flush(&mut self) -> String {
        self.scan(true)
    }

    fn scan(&mut self, end: bool) -> String {
        let text = std::mem::take(&mut self.held);
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(c) = rest.chars().next() {
            // the start of a (longer) secret whose end hasn't arrived
            if !end && self.secrets.iter().any(|s| s.len() > rest.len() && s.starts_with(rest)) {
                self.held = rest.to_string();
                break;
            }
            // longest first
            match self.secrets.iter().find(|s| rest.starts_with(s.as_str())) {
                Some(s) => {
                    out.push_str("••••");
                    rest = &rest[s.len()..];
                }
                None => {
                    out.push(c);
                    rest = &rest[c.len_utf8()..];
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(s: &str) -> String {
        s.replace(CMD, "$ ").replace(RESET, "")
    }

    #[test]
    fn keeps_top_level_commands_only() {
        let mut t = Trace::default();
        let raw = "\x1e+ apt-get update\nHit:1\n\x1e\x1e+ cat x\n\x1ef+ inner\n\x1e+ echo hi\nhi\n50%\x1e+ cat 'a\nb'\n";
        assert_eq!(plain(&t.push(raw)), "$ apt-get update\nHit:1\nhi\n50%\n$ cat 'a … (+1 lines)\n");
    }

    #[test]
    fn trace_survives_any_split() {
        let raw = "out\n\x1e+ x $'it\\'s\\nfine' 'two\nlines'\nend\n";
        let whole = Trace::default().push(raw);
        for i in (0..raw.len()).filter(|i| raw.is_char_boundary(*i)) {
            let mut t = Trace::default();
            assert_eq!(t.push(&raw[..i]) + &t.push(&raw[i..]), whole);
        }
    }

    #[test]
    fn hides_secret_assignments() {
        assert_eq!(hide_assignments("env DB_PASSWORD='a b' X=1 APP_KEY=base64:zz== run"), "env DB_PASSWORD=•••• X=1 APP_KEY=•••• run");
        assert_eq!(hide_assignments(r"MYSQL_PWD='a'\''b c' mysql"), "MYSQL_PWD=•••• mysql");
    }

    #[test]
    fn masks_a_secret_split_between_chunks() {
        let raw = "user hunter22 and it'\\''s ok, hunter";
        for i in 0..raw.len() {
            let mut m = Mask::new(["hunter22".to_string(), "it's".into(), "ab".into()]);
            let got = m.push(&raw[..i]) + &m.push(&raw[i..]) + &m.flush();
            assert_eq!(got, "user •••• and •••• ok, hunter", "split at {i}");
        }
    }

    #[test]
    fn a_secret_that_starts_another_is_not_cut_short() {
        let mut m = Mask::new(["abc".to_string(), "abcdef".into(), "xyx".into()]);
        assert_eq!(m.push("abc") + &m.push("def xyx") + &m.push("abc") + &m.flush(), "•••• ••••••••");
    }

    #[test]
    fn masking_doesnt_hold_ordinary_output() {
        let mut m = Mask::new(["hunter22".to_string()]);
        assert_eq!(m.push("progress 40%"), "progress 40%");
        assert_eq!(m.push(" hun"), " ");
        assert_eq!(m.push("gry"), "hungry");
    }
}
