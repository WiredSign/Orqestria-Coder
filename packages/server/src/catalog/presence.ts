/** What the website's catalog card may show about this app: the project open in it and this computer's name. */
import type { ProjectRegistry } from '../projects.ts';

export class AppPresence {
  private projectId: string | null = null;
  private computer: string | null | undefined;

  private readonly projects: ProjectRegistry;
  private readonly computerName: () => string | null;

  constructor(projects: ProjectRegistry, computerName: () => string | null) {
    this.projects = projects;
    this.computerName = computerName;
  }

  /** The signed-in app shows this project now; the last window to open one wins. */
  opened(projectId: string): { ok: true } {
    this.projects.get(projectId);
    this.projectId = projectId;
    return { ok: true };
  }

  describe(): { project: string | null; computer: string | null } {
    let project: string | null = null;
    if (this.projectId) {
      try {
        const open = this.projects.get(this.projectId);
        if (open.status !== 'archived') project = open.name;
      } catch {
        this.projectId = null;
      }
    }
    if (this.computer === undefined) {
      try { this.computer = this.computerName()?.trim().slice(0, 120) || null; } catch { this.computer = null; }
    }
    return { project, computer: this.computer };
  }
}
