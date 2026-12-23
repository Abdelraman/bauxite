use std::fmt::Write;
use std::path::Path;

fn main() {
    recipe_files();
    tauri_build::build()
}

/// Embeds every file under `recipes/` as `(path, text)` pairs, so adding a recipe
/// or a step never needs a list of files kept by hand.
fn recipe_files() {
    fn walk(dir: &Path, found: &mut Vec<std::path::PathBuf>) {
        println!("cargo:rerun-if-changed={}", dir.display());
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, found);
            } else if p.extension().is_some_and(|x| x == "sh" || x == "json") {
                found.push(p);
            }
        }
    }
    let root = Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("recipes");
    let mut files = vec![];
    walk(&root, &mut files);
    files.sort();
    let mut out = String::from("&[\n");
    for f in &files {
        println!("cargo:rerun-if-changed={}", f.display());
        let name = f.strip_prefix(&root).unwrap().display().to_string();
        writeln!(out, "    ({name:?}, include_str!({:?})),", f.display().to_string()).unwrap();
    }
    out.push(']');
    std::fs::write(Path::new(&std::env::var("OUT_DIR").unwrap()).join("recipe_files.rs"), out).unwrap();
}
