//! The Database tab: a server's MariaDB or MySQL, reached through its SSH connection.

pub mod dump;
pub mod edit;
pub mod guard;
pub mod history;
pub mod login;
pub mod query;
pub mod session;
pub mod tunnel;

/// A driver error in the server's own words.
pub(crate) fn text(e: &mysql_async::Error) -> String {
    match e {
        mysql_async::Error::Server(s) => s.message.clone(),
        e => e.to_string(),
    }
}

#[cfg(test)]
mod live;
