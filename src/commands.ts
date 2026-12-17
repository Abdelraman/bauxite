import { Project, ProjectKind } from "./api";

export type Preset = { cmd: string; label: string };
export type PresetGroup = { title: string; items: Preset[] };

const ARTISAN: Preset[] = [
  { cmd: "php artisan migrate", label: "Run migrations" },
  { cmd: "php artisan migrate:fresh --seed", label: "Fresh database with seeders" },
  { cmd: "php artisan db:seed", label: "Run seeders" },
  { cmd: "php artisan migrate:rollback", label: "Roll back the last batch" },
  { cmd: "php artisan optimize:clear", label: "Clear every cache" },
  { cmd: "php artisan config:cache", label: "Cache the config" },
  { cmd: "php artisan config:clear", label: "Clear the config cache" },
  { cmd: "php artisan optimize", label: "Cache config, routes, events and views" },
  { cmd: "php artisan route:list", label: "List routes" },
  { cmd: "php artisan tinker", label: "Open Tinker" },
  { cmd: "php artisan test", label: "Run tests" },
  { cmd: "php artisan storage:link", label: "Link storage" },
  { cmd: "php artisan key:generate", label: "Generate the app key" },
];

/** Laravel for Rust: the `laravel` CLI runs the app's console commands. */
const LARAVEL_RUST: Preset[] = [
  { cmd: "laravel dev", label: "Start the dev processes" },
  { cmd: "laravel migrate", label: "Run migrations" },
  { cmd: "laravel migrate:fresh --seed", label: "Fresh database with seeders" },
  { cmd: "laravel db:seed", label: "Run seeders" },
  { cmd: "laravel migrate:status", label: "Migration status" },
  { cmd: "laravel cache:clear", label: "Clear the cache" },
  { cmd: "laravel route:list", label: "List routes" },
  { cmd: "laravel queue:work", label: "Process queued jobs" },
  { cmd: "laravel queue:failed", label: "List failed jobs" },
  { cmd: "laravel schedule:list", label: "List scheduled tasks" },
  { cmd: "laravel key:generate", label: "Generate the app key" },
  { cmd: "laravel list", label: "Every command" },
];

const COMPOSER: Preset[] = [
  { cmd: "composer install", label: "Install PHP packages" },
  { cmd: "composer update", label: "Update PHP packages" },
  { cmd: "composer dump-autoload", label: "Rebuild the autoloader" },
];

const NPM: Preset[] = [
  { cmd: "npm install", label: "Install packages" },
  { cmd: "npm run dev", label: "Start the dev server" },
  { cmd: "npm run build", label: "Build for production" },
];

const CARGO: Preset[] = [
  { cmd: "cargo build", label: "Build" },
  { cmd: "cargo run", label: "Run" },
  { cmd: "cargo test", label: "Run tests" },
  { cmd: "cargo check", label: "Check without building" },
];

const GIT: Preset[] = [
  { cmd: "git status", label: "Status" },
  { cmd: "git pull", label: "Pull" },
  { cmd: "git log --oneline -15", label: "Recent commits" },
];

/** Commands that fit a project, most specific first. */
export function presetsFor(p: Project): PresetGroup[] {
  const groups: PresetGroup[] = [];
  const kind: ProjectKind = p.kind;
  if (kind === "laravel") groups.push({ title: "Artisan", items: ARTISAN });
  if (kind === "laravel-rust") groups.push({ title: "Laravel", items: LARAVEL_RUST });
  if (kind === "laravel" || kind === "php") groups.push({ title: "Composer", items: COMPOSER });
  if (kind === "laravel-rust" || kind === "rust") groups.push({ title: "Cargo", items: CARGO });
  if (p.hasPackageJson) groups.push({ title: "npm", items: NPM });
  groups.push({ title: "Git", items: GIT });
  return groups;
}
