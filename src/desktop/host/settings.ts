/**
 * App settings and the recent-projects list, in one JSON file under Electron's userData folder.
 * Written atomically (temp file + rename). A missing or unreadable file gives the defaults.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Settings, type RecentProject, type SettingsPatch } from '../contract';

export const DEFAULT_SETTINGS: Settings = { theme: 'system', railCollapsed: false, saveFolder: null, reopenLast: true };
const MAX_RECENT = 10;

const RecentEntry = z.object({ path: z.string(), name: z.string(), openedAt: z.string() });
const FileShape = z.object({
  version: z.literal(1),
  settings: Settings.partial(),
  recent: z.array(RecentEntry),
  lastProject: z.string().nullable(),
});
type FileShape = z.infer<typeof FileShape>;

export class SettingsStore {
  private data: { settings: Settings; recent: z.infer<typeof RecentEntry>[]; lastProject: string | null };

  constructor(private readonly file: string, private readonly now: () => Date = () => new Date()) {
    this.data = { settings: { ...DEFAULT_SETTINGS }, recent: [], lastProject: null };
    try {
      const parsed = FileShape.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed.success) {
        this.data = {
          settings: { ...DEFAULT_SETTINGS, ...stripUndefined(parsed.data.settings) },
          recent: parsed.data.recent.slice(0, MAX_RECENT),
          lastProject: parsed.data.lastProject,
        };
      }
    } catch {
      // first run, or an unreadable file: defaults
    }
  }

  get settings(): Settings {
    return { ...this.data.settings };
  }

  update(patch: SettingsPatch): Settings {
    this.data.settings = { ...this.data.settings, ...stripUndefined(patch) };
    this.write();
    return this.settings;
  }

  recent(): RecentProject[] {
    return this.data.recent.map((r) => ({ ...r, exists: existsSync(r.path) }));
  }

  get lastProject(): string | null {
    return this.data.lastProject;
  }

  /** Record that a project was opened (moves it to the top of the list). */
  opened(file: string): void {
    const name = path.basename(file).replace(/\.ussp$/i, '');
    const key = normalize(file);
    this.data.recent = [{ path: file, name, openedAt: this.now().toISOString() }, ...this.data.recent.filter((r) => normalize(r.path) !== key)]
      .slice(0, MAX_RECENT);
    this.data.lastProject = file;
    this.write();
  }

  /** The player closed the project: don't reopen it on the next launch. */
  closed(): void {
    this.data.lastProject = null;
    this.write();
  }

  forget(file: string): void {
    const key = normalize(file);
    this.data.recent = this.data.recent.filter((r) => normalize(r.path) !== key);
    if (this.data.lastProject && normalize(this.data.lastProject) === key) this.data.lastProject = null;
    this.write();
  }

  private write(): void {
    const body: FileShape = { version: 1, settings: this.data.settings, recent: this.data.recent, lastProject: this.data.lastProject };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.file);
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function normalize(file: string): string {
  const abs = path.resolve(file);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}
