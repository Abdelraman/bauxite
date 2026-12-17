// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `bauxite --dns`: the .test DNS server, run by a LaunchAgent with no window.
    if std::env::args().nth(1).as_deref() == Some("--dns") {
        let err = bauxite_lib::dns::serve();
        eprintln!("bauxite --dns: can't listen on 127.0.0.1:{}: {err}", bauxite_lib::dns::PORT);
        std::process::exit(1);
    }
    bauxite_lib::run()
}
