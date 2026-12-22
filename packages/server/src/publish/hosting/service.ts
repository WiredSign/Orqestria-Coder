/**
 * Orqestria servers in the Publish menu (plan step A1): this computer's confirmation, the licence's
 * VPS places and the project's own VPS, and reconnecting a project to a VPS.
 *
 * - A project finds its VPS by its marker's id in the licence's overview. A marker another local
 *   project also carries is a copy: it is reported and followed for neither folder until the person
 *   gives one its own id.
 * - Without a marker, the person chooses from the licence's own VPS list. A VPS that names a project
 *   no folder here carries gives its id to the folder once the person confirms; any other binding
 *   goes through the server, a takeover only with confirmation. Reconnecting never starts a release.
 */
import type { LocalizedString } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { hostingFailure, type DeviceRequest, type HostingClient } from './client.ts';
import type { CheckoutHandoff, HostingOverview, HostingTarget } from './contract.ts';
import type { DeviceStatus, HostingDevice } from './identity.ts';
import { newHostingProjectId, readMarker, writeMarker } from './projectMarker.ts';

export interface HostingProject {
  id: string;
  name: string;
  repoPath: string;
}

export interface HostingProjects {
  get(id: string): HostingProject;
  list(): HostingProject[];
}

export interface HostingView {
  device: DeviceStatus;
  licenceId: string | null;
  overview: HostingOverview | null;
  project: { projectId: string | null; copyOf: string | null; targets: HostingTarget[] };
  problem: { reason: string; message: LocalizedString } | null;
}

export interface HostingServiceDeps {
  device: HostingDevice;
  client: HostingClient;
  licenceId: () => string | null;
  /** The signed licence this Orqestria was activated with; a device request carries it. */
  licenceText: () => string | null;
  deviceName: () => string;
  projects: HostingProjects;
}

export class HostingService {
  private readonly d: HostingServiceDeps;

  constructor(d: HostingServiceDeps) {
    this.d = d;
  }

  async view(projectId: string): Promise<HostingView> {
    const project = this.d.projects.get(projectId);
    const marker = readMarker(project.repoPath);
    const copyOf = marker ? this.holders(marker.projectId, project.id)[0]?.name ?? null : null;
    const licenceId = this.d.licenceId();
    const licence = this.d.licenceText();
    let device = await this.d.device.status();
    let overview: HostingOverview | null = null;
    let problem: HostingView['problem'] = null;
    if (licenceId && ((device.state === 'registered' && device.licenceId === licenceId) || licence)) {
      try {
        overview = await this.d.client.overview(licenceId, licence);
        device = await this.d.device.status();
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        problem = { reason: (error.details as { reason?: string } | undefined)?.reason ?? 'unknown', message: error.message as unknown as LocalizedString };
        device = await this.d.device.status();
      }
    }
    const targets = marker && !copyOf && overview ? overview.targets.filter((target) => target.projectId === marker.projectId) : [];
    return { device, licenceId, overview, project: { projectId: marker?.projectId ?? null, copyOf, targets }, problem };
  }

  /**
   * Asks for this computer's confirmation with a new key. A confirmed key for this licence is kept
   * (already_registered); one confirmed for another licence is dropped first.
   */
  async connect(): Promise<DeviceRequest> {
    const licenceId = this.d.licenceId();
    const licence = this.d.licenceText();
    if (!licenceId || !licence) throw hostingFailure('no_licence');
    const status = await this.d.device.status();
    if (status.state === 'registered' && status.licenceId === licenceId) throw hostingFailure('already_registered');
    if (status.state === 'registered') await this.d.device.forget();
    return this.d.client.requestDevice(licenceId, licence, this.d.deviceName());
  }

  /** A link for the licence's owner to buy server places on orqestria.com, bound to this licence. */
  async checkout(): Promise<CheckoutHandoff> {
    const licenceId = this.d.licenceId() ?? (() => { throw hostingFailure('no_licence'); })();
    return this.d.client.checkoutHandoff(licenceId, this.d.licenceText());
  }

  async confirm(code: string): Promise<void> {
    await this.d.client.redeemDeviceChallenge(code);
  }

  async reconnect(projectId: string, targetId: string, confirm: boolean): Promise<HostingTarget> {
    const licenceId = this.d.licenceId() ?? (() => { throw hostingFailure('no_licence'); })();
    const project = this.d.projects.get(projectId);
    const found = readMarker(project.repoPath);
    const marker = found && this.holders(found.projectId, project.id).length === 0 ? found : null;
    const target = (await this.d.client.overview(licenceId)).targets.find((candidate) => candidate.targetId === targetId);
    if (!target) throw hostingFailure('target_not_found');

    if (marker) return this.d.client.reconnect(licenceId, targetId, marker.projectId, confirm);
    // A VPS that already names a project may be that project's on another computer: this folder takes
    // its id only when the person confirms, and then nothing changes on the server.
    if (target.projectId && this.holders(target.projectId, project.id).length === 0) {
      if (!confirm) throw hostingFailure('confirmation_required');
      writeMarker(project.repoPath, target.projectId);
      return target;
    }
    const fresh = newHostingProjectId();
    const bound = await this.d.client.reconnect(licenceId, targetId, fresh, confirm);
    writeMarker(project.repoPath, fresh);
    return bound;
  }

  /** Gives a copied folder its own hosting id, so it no longer follows the original's VPS. */
  separate(projectId: string): void {
    writeMarker(this.d.projects.get(projectId).repoPath, newHostingProjectId());
  }

  /** The other local projects whose marker carries this id. */
  private holders(hostingProjectId: string, exceptId: string): HostingProject[] {
    return this.d.projects.list().filter((other) => other.id !== exceptId && readMarker(other.repoPath)?.projectId === hostingProjectId);
  }
}
