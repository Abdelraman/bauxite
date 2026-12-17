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
  if (kind === "laravel" || kind === "php") groups.push({ title: "Composer", items: COMPOSER });
  if (kind === "laravel-rust" || kind === "rust") groups.push({ title: "Cargo", items: CARGO });
  if (p.hasPackageJson) groups.push({ title: "npm", items: NPM });
  groups.push({ title: "Git", items: GIT });
  return groups;
}
