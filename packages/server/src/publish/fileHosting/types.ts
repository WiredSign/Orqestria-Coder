/** File-hosting contracts. Views contain public facts only; credentials are passed only to transports. */
export type FileProtocol = 'sftp' | 'ftps' | 'ftp';
export type FilePermission = 'allow' | 'ask' | 'deny';
export interface FilePolicy { version: number; publish: FilePermission; overwrite: FilePermission; rollback: FilePermission }
export interface FileConnection {
  protocol: FileProtocol; host: string; port: number; username: string; root: string; publicUrl: string;
  auth: 'password' | 'key'; credentialRef: string; passphraseRef?: string; fingerprint: string; allowPlainFtp: boolean;
}
export interface FileCredentials { password?: string; privateKey?: string; passphrase?: string }
export interface FileEntry { name: string; type: 'file' | 'directory' | 'link'; size: number }
/** Filesystem containing the configured root; explicitly not a hosting-account quota. */
export interface FileSystemCapacity { totalBytes: number; usedBytes: number; availableBytes: number; totalInodes?: number; usedInodes?: number }
/** All paths are relative to the connection's root. No recursive deletion or command execution. */
export interface FileSession {
  /** Read root filesystem capacity only when advertised by SFTP. Null means unsupported. */
  statvfs?(): Promise<FileSystemCapacity | null>;
  list(path: string): Promise<FileEntry[]>;
  stat(path: string): Promise<Omit<FileEntry, 'name'> | null>;
  read(path: string, maxBytes: number): Promise<Buffer>;
  mkdir(path: string): Promise<void>;
  /** Writes a new temporary file; callers supply unique paths, then rename after read-back verification. */
  write(path: string, contents: Buffer): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** For an exact owned temporary/probe file only; never recursive. */
  remove(path: string): Promise<void>;
}
export interface FileTransport {
  probeFingerprint(connection: FileConnection, signal?: AbortSignal): Promise<string>;
  withSession<T>(connection: FileConnection, credentials: FileCredentials, work: (session: FileSession) => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export type FileCheckState = 'unchecked' | 'needs_trust' | 'host_changed' | 'authentication_failed' | 'unreachable' | 'tls_failed' | 'folder_missing' | 'permission_denied' | 'address_mismatch' | 'connected' | 'ready';
export interface FileSettings {
  connection?: FileConnection; publicKey?: string; keyFingerprint?: string; observedFingerprint?: string;
  policy: FilePolicy; policyConfirmed?: boolean; ready?: boolean; folderVerified?: boolean; folders?: string[];
  check?: { state: FileCheckState; checkedAt: string | null };
}
export interface FileSetupView {
  targetId: string; stage: 'server' | 'access' | 'folder' | 'permissions' | 'ready';
  connection: Omit<FileConnection, 'credentialRef' | 'passphraseRef' | 'fingerprint'> | null;
  credentialSet: boolean; key: { publicKey: string; fingerprint: string; filename: string } | null;
  hostKey: { fingerprint: string; trusted: boolean; changed: boolean } | null;
  check: { state: FileCheckState; checkedAt: string | null; message?: string };
  folders: string[]; policy: FilePolicy;
  guide: { steps: Array<{ id: string; title: string; body: string; command?: string }>; browserAvailable: false };
  reloadRequired?: boolean; ownerSessionPath?: string;
}
export type FileSetupAction =
  | { action: 'configure'; protocol: FileProtocol; host: string; port: number; username: string; auth: 'password' | 'key'; allowPlainFtp: boolean }
  | { action: 'credential'; value: string; passphrase?: string }
  | { action: 'generate_key' | 'check' }
  | { action: 'trust'; fingerprint: string }
  | { action: 'folder'; root: string; publicUrl: string }
  | { action: 'policy'; policy: FilePolicy };
