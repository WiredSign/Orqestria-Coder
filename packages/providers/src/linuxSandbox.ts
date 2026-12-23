/**
 * Linux seccomp user-notification sandbox launcher for WSL2 and Linux hosts (x64 & ARM64).
 * Enforces the same file, process, socket, loopback-port, and write-protection policy as macOS Seatbelt.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentWriteProtection } from './agentWriteProtection.ts';
import { runProcess } from './process.ts';

export interface LinuxSandboxPolicy {
  root: string;
  exceptions: string[];
  metadataParents: string[];
  dirs: string[];
  files: string[];
  socket: string | null;
  writablePaths: string[];
  writablePatterns: string[];
  writeProtection?: AgentWriteProtection;
  allowedLoopbackPorts: number[];
  /** A project-code run's folders where nested Git repositories may be made (isolation.ts). */
  nestedGitRoots?: string[];
  /** A project-code run's own servers: loopback is open... */
  loopbackOpen?: boolean;
  /** ...except the ports something listened on at launch. */
  deniedLoopbackPorts?: number[];
  /** A host-only file where the supervisor lists the paths it refused, for a failed run's report. */
  blockedLog?: string;
  /** An app's own X display: its socket (by path or abstract name) is reachable, no other local one. */
  displaySockets?: string[];
  /** No network address at all, loopback included. */
  offline?: boolean;
}

export function encodeLinuxSandboxPolicy(policy: LinuxSandboxPolicy): string {
  const parts: string[] = [];
  const push = (tag: string, value: string) => { parts.push(tag, '\0', value, '\0'); };
  push('R', policy.root);
  for (const path of policy.exceptions) push('E', path);
  for (const path of policy.metadataParents) push('M', path);
  for (const path of policy.dirs) push('D', path);
  for (const path of policy.files) push('F', path);
  if (policy.socket) push('S', policy.socket);
  for (const path of policy.writablePaths) push('W', path);
  for (const pattern of policy.writablePatterns) push('P', pattern);
  for (const path of policy.writeProtection?.paths ?? []) push('X', path);
  for (const path of policy.writeProtection?.ancestors ?? []) push('A', path);
  for (const port of policy.allowedLoopbackPorts) {
    if (Number.isInteger(port) && port > 0 && port <= 65535) push('L', String(port));
  }
  for (const path of policy.nestedGitRoots ?? []) push('G', path);
  for (const path of policy.displaySockets ?? []) push('Y', path);
  if (policy.loopbackOpen) push('H', '1');
  if (policy.offline) push('O', '1');
  for (const port of policy.deniedLoopbackPorts ?? []) {
    if (Number.isInteger(port) && port > 0 && port <= 65535) push('N', String(port));
  }
  if (policy.blockedLog) push('B', policy.blockedLog);
  return Buffer.from(parts.join(''), 'utf8').toString('base64');
}

const LINUX_SANDBOX_C_SOURCE = String.raw`
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <poll.h>
#include <regex.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef AT_EMPTY_PATH
#define AT_EMPTY_PATH 0x1000
#endif
#ifndef AT_SYMLINK_NOFOLLOW
#define AT_SYMLINK_NOFOLLOW 0x100
#endif
#ifndef O_PATH
#define O_PATH 010000000
#endif

typedef struct {
  char **items;
  size_t count;
  size_t cap;
} StrList;

typedef struct {
  char *root;
  StrList exceptions;
  StrList metadata_parents;
  StrList dirs;
  StrList files;
  char *socket_path;
  StrList writable_paths;
  StrList writable_patterns;
  regex_t *writable_regexes;
  StrList write_protect_paths;
  StrList write_protect_ancestors;
  int *allowed_ports;
  size_t allowed_ports_count;
  StrList nested_git_roots;
  StrList display_sockets;
  int loopback_open;
  int offline;
  int *denied_ports;
  size_t denied_ports_count;
  char *blocked_log;
} Policy;

enum {
  OP_META = 1,
  OP_READ = 2,
  OP_WRITE = 3,
  OP_UNLINK = 4,
  OP_EXEC = 5
};

static void str_list_push(StrList *list, const char *val) {
  if (list->count == list->cap) {
    size_t next = list->cap ? list->cap * 2 : 16;
    char **items = realloc(list->items, next * sizeof(char *));
    if (!items) _exit(111);
    list->items = items;
    list->cap = next;
  }
  list->items[list->count] = strdup(val);
  if (!list->items[list->count]) _exit(111);
  list->count++;
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static unsigned char *base64_decode(const char *in, size_t *out_len) {
  size_t len = strlen(in);
  unsigned char *out = malloc(len + 1);
  if (!out) _exit(111);
  size_t j = 0;
  uint32_t buf = 0;
  int bits = 0;
  for (size_t i = 0; i < len; i++) {
    int v = b64_val((unsigned char)in[i]);
    if (v < 0) continue;
    buf = (buf << 6) | (uint32_t)v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (unsigned char)((buf >> bits) & 0xff);
    }
  }
  out[j] = 0;
  *out_len = j;
  return out;
}

static void parse_policy(const char *b64, Policy *pol) {
  memset(pol, 0, sizeof(*pol));
  pol->root = strdup("/");
  pol->socket_path = strdup("");
  size_t len = 0;
  unsigned char *raw = base64_decode(b64, &len);
  size_t pos = 0;
  while (pos < len) {
    const char *tag = (const char *)(raw + pos);
    size_t tag_len = strnlen(tag, len - pos);
    pos += tag_len + 1;
    if (pos > len) break;
    const char *val = (const char *)(raw + pos);
    size_t val_len = strnlen(val, len - pos);
    pos += val_len + 1;
    if (tag_len != 1) continue;
    switch (tag[0]) {
      case 'R': free(pol->root); pol->root = strdup(val); break;
      case 'E': str_list_push(&pol->exceptions, val); break;
      case 'M': str_list_push(&pol->metadata_parents, val); break;
      case 'D': str_list_push(&pol->dirs, val); break;
      case 'F': str_list_push(&pol->files, val); break;
      case 'S': free(pol->socket_path); pol->socket_path = strdup(val); break;
      case 'W': str_list_push(&pol->writable_paths, val); break;
      case 'P': str_list_push(&pol->writable_patterns, val); break;
      case 'X': str_list_push(&pol->write_protect_paths, val); break;
      case 'A': str_list_push(&pol->write_protect_ancestors, val); break;
      case 'G': str_list_push(&pol->nested_git_roots, val); break;
      case 'Y': str_list_push(&pol->display_sockets, val); break;
      case 'N': {
        int port = atoi(val);
        if (port > 0 && port <= 65535) {
          pol->denied_ports = realloc(pol->denied_ports, (pol->denied_ports_count + 1) * sizeof(int));
          if (!pol->denied_ports) _exit(111);
          pol->denied_ports[pol->denied_ports_count++] = port;
        }
        break;
      }
      case 'B': free(pol->blocked_log); pol->blocked_log = strdup(val); break;
      case 'O': pol->offline = strcmp(val, "1") == 0; break;
      case 'H': pol->loopback_open = strcmp(val, "1") == 0; break;
      case 'L': {
        int port = atoi(val);
        if (port > 0 && port <= 65535) {
          pol->allowed_ports = realloc(pol->allowed_ports, (pol->allowed_ports_count + 1) * sizeof(int));
          if (!pol->allowed_ports) _exit(111);
          pol->allowed_ports[pol->allowed_ports_count++] = port;
        }
        break;
      }
      default: break;
    }
  }
  free(raw);
  if (pol->writable_patterns.count > 0) {
    pol->writable_regexes = calloc(pol->writable_patterns.count, sizeof(regex_t));
    if (!pol->writable_regexes) _exit(111);
    for (size_t i = 0; i < pol->writable_patterns.count; i++) {
      if (regcomp(&pol->writable_regexes[i], pol->writable_patterns.items[i], REG_EXTENDED | REG_NOSUB) != 0) {
        _exit(112);
      }
    }
  }
}

static int is_subpath(const char *target, const char *prefix) {
  if (!prefix || !prefix[0]) return 0;
  if (strcmp(prefix, "/") == 0) return target[0] == '/';
  size_t len = strlen(prefix);
  return strncmp(target, prefix, len) == 0 && (target[len] == '\0' || target[len] == '/');
}

static int list_has_exact(const StrList *list, const char *target) {
  for (size_t i = 0; i < list->count; i++) {
    if (strcmp(list->items[i], target) == 0) return 1;
  }
  return 0;
}

static int list_has_subpath(const StrList *list, const char *target) {
  for (size_t i = 0; i < list->count; i++) {
    if (is_subpath(target, list->items[i])) return 1;
  }
  return 0;
}

static int has_dot_git_component(const char *path) {
  for (size_t i = 0; path[i]; i++) {
    if (path[i] == '/' && path[i + 1] == '.' &&
        (path[i + 2] == 'g' || path[i + 2] == 'G') &&
        (path[i + 3] == 'i' || path[i + 3] == 'I') &&
        (path[i + 4] == 't' || path[i + 4] == 'T') &&
        (path[i + 5] == '/' || path[i + 5] == '\0')) {
      return 1;
    }
  }
  return 0;
}

static int has_windows_exec_suffix(const char *path) {
  size_t len = strlen(path);
  if (len < 4) return 0;
  const char *ext = path + len - 4;
  return strcasecmp(ext, ".exe") == 0 || strcasecmp(ext, ".cmd") == 0 ||
         strcasecmp(ext, ".bat") == 0 || strcasecmp(ext, ".ps1") == 0 ||
         strcasecmp(ext, ".com") == 0;
}

/* A seccomp notification names the calling thread. Its process is the thread group: /proc/<tid>/stat
 * of a worker thread gives the parent of the process, which for the agent itself is the launcher. */
static pid_t thread_group_of(pid_t tid) {
  char status_path[64];
  snprintf(status_path, sizeof(status_path), "/proc/%d/status", (int)tid);
  int fd = open(status_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return tid;
  char buf[1024];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return tid;
  buf[n] = '\0';
  char *line = strstr(buf, "\nTgid:");
  int tgid = 0;
  if (!line || sscanf(line + 6, "%d", &tgid) != 1 || tgid <= 0) return tid;
  return (pid_t)tgid;
}

static int is_in_sandbox_tree(pid_t pid, pid_t root_pid, pid_t supervisor_pid) {
  if (pid <= 0 || pid == supervisor_pid) return 0;
  if (pid == root_pid) return 1;
  pid_t cur = thread_group_of(pid);
  if (cur == supervisor_pid) return 0;
  for (int depth = 0; depth < 48 && cur > 1; depth++) {
    if (cur == root_pid) return 1;
    if (cur == supervisor_pid) return 0;
    char stat_path[64];
    snprintf(stat_path, sizeof(stat_path), "/proc/%d/stat", (int)cur);
    int fd = open(stat_path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    char buf[512];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = '\0';
    char *rparen = strrchr(buf, ')');
    if (!rparen || !rparen[1] || !rparen[2]) return 0;
    int ppid = 0;
    char state = 0;
    if (sscanf(rparen + 2, "%c %d", &state, &ppid) != 2) return 0;
    if ((pid_t)ppid == root_pid) return 1;
    cur = (pid_t)ppid;
  }
  return 0;
}

static void normalize_lexical(const char *input, char *out) {
  const char * segs[512];
  size_t seg_lens[512];
  size_t count = 0;
  const char *p = input;
  while (*p) {
    while (*p == '/') p++;
    if (!*p) break;
    const char *start = p;
    while (*p && *p != '/') p++;
    size_t len = (size_t)(p - start);
    if (len == 1 && start[0] == '.') continue;
    if (len == 2 && start[0] == '.' && start[1] == '.') {
      if (count > 0) count--;
      continue;
    }
    if (count < 512) {
      segs[count] = start;
      seg_lens[count] = len;
      count++;
    }
  }
  if (count == 0) {
    strcpy(out, "/");
    return;
  }
  size_t pos = 0;
  for (size_t i = 0; i < count; i++) {
    if (pos + 1 + seg_lens[i] >= PATH_MAX) break;
    out[pos++] = '/';
    memcpy(out + pos, segs[i], seg_lens[i]);
    pos += seg_lens[i];
  }
  out[pos] = '\0';
}

static void rewrite_proc_self(const char *in, pid_t tracee_pid, char *out) {
  if (strncmp(in, "/proc/self", 10) == 0 && (in[10] == '/' || in[10] == '\0')) {
    snprintf(out, PATH_MAX, "/proc/%d%s", (int)thread_group_of(tracee_pid), in + 10);
  } else if (strncmp(in, "/proc/thread-self", 17) == 0 && (in[17] == '/' || in[17] == '\0')) {
    snprintf(out, PATH_MAX, "/proc/%d/task/%d%s", (int)thread_group_of(tracee_pid), (int)tracee_pid, in + 17);
  } else {
    snprintf(out, PATH_MAX, "%s", in);
  }
}

static void copy_path(char *out, const char *src) {
  size_t len = strlen(src);
  if (len >= PATH_MAX) len = PATH_MAX - 1;
  memcpy(out, src, len);
  out[len] = '\0';
}

static void join_path(char *out, const char *dir, const char *name) {
  if (strcmp(dir, "/") == 0) {
    out[0] = '/';
    size_t nlen = strlen(name);
    if (nlen >= PATH_MAX - 1) nlen = PATH_MAX - 2;
    memcpy(out + 1, name, nlen);
    out[1 + nlen] = '\0';
    return;
  }
  size_t dlen = strlen(dir);
  if (dlen >= PATH_MAX - 2) dlen = PATH_MAX - 2;
  memcpy(out, dir, dlen);
  out[dlen] = '/';
  size_t nlen = strlen(name);
  if (dlen + 1 + nlen >= PATH_MAX) nlen = PATH_MAX - 1 - (dlen + 1);
  memcpy(out + dlen + 1, name, nlen);
  out[dlen + 1 + nlen] = '\0';
}

static void canonicalize_path(const char *path, int follow_leaf, char *out, int depth) {
  if (depth > 32 || strcmp(path, "/") == 0) {
    copy_path(out, depth > 32 ? path : "/");
    return;
  }
  if (strcmp(path, "/dev/fd") == 0 || strncmp(path, "/dev/fd/", 8) == 0 || strcmp(path, "/dev/null") == 0) {
    copy_path(out, path);
    return;
  }
  if (strncmp(path, "/proc/", 6) == 0) {
    const char *rest = path + 6;
    while (*rest && isdigit((unsigned char)*rest)) rest++;
    /* Keep direct /proc/<pid>/stat, environ, cmdline, maps, fd/<n> without resolving magic symlinks,
       unless the path traverses through /proc/<pid>/root or /proc/<pid>/cwd or /proc/<pid>/fd/<n>/... */
    if (strncmp(rest, "/root", 5) != 0 && strncmp(rest, "/cwd", 4) != 0) {
      if (strncmp(rest, "/fd/", 4) == 0) {
        const char *after_fd = rest + 4;
        while (*after_fd && isdigit((unsigned char)*after_fd)) after_fd++;
        if (*after_fd == '\0') {
          copy_path(out, path);
          return;
        }
      } else {
        copy_path(out, path);
        return;
      }
    }
  }
  if (follow_leaf) {
    char resolved[PATH_MAX];
    if (realpath(path, resolved) != NULL) {
      copy_path(out, resolved);
      return;
    }
  }
  char copy[PATH_MAX];
  copy_path(copy, path);
  char *slash = strrchr(copy, '/');
  if (!slash) {
    copy_path(out, path);
    return;
  }
  const char *base = slash + 1;
  char parent[PATH_MAX];
  if (slash == copy) {
    strcpy(parent, "/");
  } else {
    *slash = '\0';
    copy_path(parent, copy);
  }
  char canon_parent[PATH_MAX];
  canonicalize_path(parent, 1, canon_parent, depth + 1);
  char candidate[PATH_MAX];
  join_path(candidate, canon_parent, base);
  if (follow_leaf) {
    char link_target[PATH_MAX];
    ssize_t link_len = readlink(candidate, link_target, sizeof(link_target) - 1);
    if (link_len > 0) {
      link_target[link_len] = '\0';
      char joined[PATH_MAX];
      if (link_target[0] == '/') {
        copy_path(joined, link_target);
      } else {
        join_path(joined, canon_parent, link_target);
      }
      char norm[PATH_MAX];
      normalize_lexical(joined, norm);
      canonicalize_path(norm, 1, out, depth + 1);
      return;
    }
  }
  copy_path(out, candidate);
}

static int is_single_path_allowed(const Policy *pol, const char *path, int op, pid_t root_pid, pid_t supervisor_pid, int check_allowlists) {
  /* 1. /proc/<pid> process isolation */
  if (strncmp(path, "/proc/", 6) == 0 && isdigit((unsigned char)path[6])) {
    pid_t target_pid = (pid_t)atoi(path + 6);
    if (!is_in_sandbox_tree(target_pid, root_pid, supervisor_pid)) return 0;
    if (op == OP_WRITE || op == OP_UNLINK) {
      const char *rest = path + 6;
      while (*rest && isdigit((unsigned char)*rest)) rest++;
      if (strncmp(rest, "/fd/", 4) == 0) return 1;
      return 0;
    }
    return 1;
  }

  /* 2. WSL interop and Windows mount protection */
  int is_wsl_path = is_subpath(path, "/mnt") || is_subpath(path, "/run/WSL") || strcmp(path, "/init") == 0;
  if (is_wsl_path) {
    if (op == OP_EXEC && (strcmp(path, "/init") == 0 || is_subpath(path, "/run/WSL") || has_windows_exec_suffix(path))) {
      return 0;
    }
    if (check_allowlists) {
      int allowed_wsl = list_has_subpath(&pol->exceptions, path) || list_has_subpath(&pol->writable_paths, path) ||
                        (op == OP_META && list_has_exact(&pol->metadata_parents, path));
      if (!allowed_wsl) return 0;
    }
  }

  /* 3. Read & write denials: root (except exceptions), dirs, files, socket */
  int denied_root = check_allowlists ? (is_subpath(path, pol->root) && !list_has_subpath(&pol->exceptions, path)) : 0;
  int denied_dirs = list_has_subpath(&pol->dirs, path);
  int denied_files = list_has_exact(&pol->files, path);
  int denied_socket = (pol->socket_path[0] != '\0' && strcmp(path, pol->socket_path) == 0);

  if (denied_root || denied_dirs || denied_files || denied_socket) {
    if (op == OP_META && !denied_dirs && !denied_files && !denied_socket && list_has_exact(&pol->metadata_parents, path)) {
      return 1;
    }
    return 0;
  }

  /* 4. Write & unlink controls */
  if (op == OP_WRITE || op == OP_UNLINK) {
    if (has_dot_git_component(path) && !list_has_subpath(&pol->nested_git_roots, path)) return 0;
    if (list_has_subpath(&pol->write_protect_paths, path)) return 0;
    if (op == OP_UNLINK && list_has_exact(&pol->write_protect_ancestors, path)) return 0;

    if (check_allowlists) {
      int writable = (strcmp(path, "/dev/null") == 0) || is_subpath(path, "/dev/fd") ||
                     list_has_subpath(&pol->writable_paths, path);
      if (!writable) {
        for (size_t i = 0; i < pol->writable_patterns.count; i++) {
          if (regexec(&pol->writable_regexes[i], path, 0, NULL, 0) == 0) {
            writable = 1;
            break;
          }
        }
      }
      if (!writable) return 0;
    }
  }

  return 1;
}

static int read_tracee_mem(pid_t pid, uint64_t remote_addr, void *buf, size_t len) {
  if (remote_addr == 0) return -1;
  struct iovec local_iov = { .iov_base = buf, .iov_len = len };
  struct iovec remote_iov = { .iov_base = (void *)(uintptr_t)remote_addr, .iov_len = len };
  ssize_t n = process_vm_readv(pid, &local_iov, 1, &remote_iov, 1, 0);
  if (n == (ssize_t)len) return 0;
  char mem_path[64];
  snprintf(mem_path, sizeof(mem_path), "/proc/%d/mem", (int)pid);
  int fd = open(mem_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t r = pread(fd, buf, len, (off_t)remote_addr);
  close(fd);
  return (r == (ssize_t)len) ? 0 : -1;
}

static int read_tracee_string(pid_t pid, uint64_t remote_addr, char *out, size_t max_len) {
  if (remote_addr == 0 || max_len == 0) return -1;
  size_t pos = 0;
  uint64_t cur = remote_addr;
  while (pos < max_len - 1) {
    size_t page_rem = 4096 - (size_t)(cur & 0xfff);
    size_t want = max_len - 1 - pos;
    if (want > page_rem) want = page_rem;
    struct iovec local_iov = { .iov_base = out + pos, .iov_len = want };
    struct iovec remote_iov = { .iov_base = (void *)(uintptr_t)cur, .iov_len = want };
    ssize_t n = process_vm_readv(pid, &local_iov, 1, &remote_iov, 1, 0);
    if (n <= 0) {
      char mem_path[64];
      snprintf(mem_path, sizeof(mem_path), "/proc/%d/mem", (int)pid);
      int fd = open(mem_path, O_RDONLY | O_CLOEXEC);
      if (fd < 0) return -1;
      n = pread(fd, out + pos, want, (off_t)cur);
      close(fd);
      if (n <= 0) return -1;
    }
    for (ssize_t i = 0; i < n; i++) {
      if (out[pos + (size_t)i] == '\0') return 0;
    }
    pos += (size_t)n;
    cur += (uint64_t)n;
  }
  out[max_len - 1] = '\0';
  return 0;
}

/* The absolute path a tracee's (dfd, path) names, before symlinks: 1 when built, 0 when it cannot be, -1 for an empty path. */
static int tracee_combined_path(pid_t pid, int dfd, uint64_t path_addr, char combined[PATH_MAX]) {
  char raw[PATH_MAX];
  if (read_tracee_string(pid, path_addr, raw, PATH_MAX) != 0) return 0;
  if (raw[0] == '\0') return -1;
  if (raw[0] == '/') {
    snprintf(combined, PATH_MAX, "%s", raw);
    return 1;
  }
  char link_path[64];
  if (dfd == AT_FDCWD) {
    snprintf(link_path, sizeof(link_path), "/proc/%d/cwd", (int)pid);
  } else if (dfd >= 0) {
    snprintf(link_path, sizeof(link_path), "/proc/%d/fd/%d", (int)pid, dfd);
  } else {
    return 0;
  }
  char base[PATH_MAX];
  ssize_t len = readlink(link_path, base, sizeof(base) - 1);
  if (len <= 0 || base[0] != '/') return 0;
  base[len] = '\0';
  return snprintf(combined, PATH_MAX, "%s/%s", base, raw) < PATH_MAX ? 1 : 0;
}

/* The path and kind of the last refused access, kept for the run's list of what was blocked. */
static char g_blocked_path[PATH_MAX];
static int g_blocked_op;

static int refused_path(const char *path, int op) {
  snprintf(g_blocked_path, PATH_MAX, "%s", path);
  g_blocked_op = op;
  return 0;
}

static int check_tracee_path(const Policy *pol, int notif_fd, uint64_t req_id, pid_t pid, int dfd, uint64_t path_addr, int op, int follow_leaf, int empty_path_ok, pid_t root_pid, pid_t supervisor_pid) {
  char combined[PATH_MAX];
  int built = tracee_combined_path(pid, dfd, path_addr, combined);
  if (built < 0) return empty_path_ok ? 1 : 0;
  if (built == 0) return 0;

  if (ioctl(notif_fd, SECCOMP_IOCTL_NOTIF_ID_VALID, &req_id) < 0) return 0;

  char proc_rewritten[PATH_MAX];
  rewrite_proc_self(combined, pid, proc_rewritten);
  char lex[PATH_MAX];
  normalize_lexical(proc_rewritten, lex);
  char lex_rewritten[PATH_MAX];
  rewrite_proc_self(lex, pid, lex_rewritten);

  /* Check lexical path against explicit denials first */
  if (!is_single_path_allowed(pol, lex_rewritten, op, root_pid, supervisor_pid, 0)) return refused_path(lex_rewritten, op);

  /* Resolve parent symlinks while preserving leaf name */
  char parent_resolved[PATH_MAX];
  canonicalize_path(lex_rewritten, 0, parent_resolved, 0);
  if (!is_single_path_allowed(pol, parent_resolved, op, root_pid, supervisor_pid, 1)) return refused_path(parent_resolved, op);

  /* If following leaf symlinks or writing/executing, also resolve leaf symlink */
  if (follow_leaf || op == OP_WRITE || op == OP_EXEC) {
    char full_resolved[PATH_MAX];
    canonicalize_path(lex_rewritten, 1, full_resolved, 0);
    if (strcmp(full_resolved, parent_resolved) != 0) {
      if (!is_single_path_allowed(pol, full_resolved, op, root_pid, supervisor_pid, 1)) return refused_path(full_resolved, op);
    }
  }
  return 1;
}

/*
 * A mkdir of something that already exists gets EEXIST from the kernel before any permission check,
 * and programs treat only that answer as "already there" (codex-cli 0.171 makes its home folder at
 * every start). A denied mkdir answers the same when the run may see the path's metadata anyway,
 * so nothing hidden is revealed and nothing is created.
 */
static int tracee_path_exists_visible(const Policy *pol, int notif_fd, uint64_t req_id, pid_t pid, int dfd, uint64_t path_addr, pid_t root_pid, pid_t supervisor_pid) {
  if (!check_tracee_path(pol, notif_fd, req_id, pid, dfd, path_addr, OP_META, 0, 0, root_pid, supervisor_pid)) return 0;
  char combined[PATH_MAX];
  if (tracee_combined_path(pid, dfd, path_addr, combined) != 1) return 0;
  struct stat st;
  return lstat(combined, &st) == 0;
}

static int is_port_allowed(const Policy *pol, int port) {
  for (size_t i = 0; i < pol->allowed_ports_count; i++) {
    if (pol->allowed_ports[i] == port) return 1;
  }
  for (size_t i = 0; i < pol->denied_ports_count; i++) {
    if (pol->denied_ports[i] == port) return 0;
  }
  return pol->loopback_open;
}

static int check_sockaddr(const Policy *pol, int notif_fd, uint64_t req_id, pid_t pid, uint64_t addr_ptr, uint64_t addrlen) {
  if (addr_ptr == 0 || addrlen < sizeof(sa_family_t)) return 1;
  struct sockaddr_storage ss;
  memset(&ss, 0, sizeof(ss));
  size_t to_read = addrlen > sizeof(ss) ? sizeof(ss) : (size_t)addrlen;
  if (read_tracee_mem(pid, addr_ptr, &ss, to_read) != 0) return 0;
  if (ioctl(notif_fd, SECCOMP_IOCTL_NOTIF_ID_VALID, &req_id) < 0) return 0;

  if (ss.ss_family == AF_UNIX) {
    struct sockaddr_un *un = (struct sockaddr_un *)&ss;
    size_t path_offset = offsetof(struct sockaddr_un, sun_path);
    if (to_read <= path_offset) return 1;
    char sun_path[sizeof(un->sun_path) + 1];
    size_t max_sun = to_read - path_offset;
    if (max_sun > sizeof(un->sun_path)) max_sun = sizeof(un->sun_path);
    memcpy(sun_path, un->sun_path, max_sun);
    sun_path[max_sun] = '\0';
    /* An app's own X display, reached the way X clients do: its abstract name first, then its path. */
    if (sun_path[0] == '\0' && max_sun > 1 && list_has_exact(&pol->display_sockets, sun_path + 1)) return 1;
    /* Other abstract unix sockets start with NUL byte; deny them */
    if (un->sun_path[0] == '\0') return 0;
    /* Judged by where the path lands: "/run/systemd/resolve/../../user/1000/bus" is the session bus. */
    if (sun_path[0] != '/') return 0;
    char landed[PATH_MAX];
    normalize_lexical(sun_path, landed);
    if (list_has_exact(&pol->display_sockets, landed)) return 1;
    if (strcmp(landed, "/var/run/nscd/socket") == 0 ||
        strcmp(landed, "/run/nscd/socket") == 0 ||
        strncmp(landed, "/run/systemd/resolve/", 21) == 0) {
      return 1;
    }
    return 0;
  }

  /* A VM socket leaves the machine's network rules behind: on WSL2 it is the channel to Windows. */
  if (ss.ss_family == 40 /* AF_VSOCK */) return 0;

  if (pol->offline && (ss.ss_family == AF_INET || ss.ss_family == AF_INET6)) return 0;

  if (ss.ss_family == AF_INET) {
    if (to_read < sizeof(struct sockaddr_in)) return 0;
    struct sockaddr_in *sin = (struct sockaddr_in *)&ss;
    uint32_t ip = ntohl(sin->sin_addr.s_addr);
    int port = (int)ntohs(sin->sin_port);
    if ((ip >> 24) == 127 || ip == 0) {
      return is_port_allowed(pol, port);
    }
    return 1;
  }

  if (ss.ss_family == AF_INET6) {
    if (to_read < sizeof(struct sockaddr_in6)) return 0;
    struct sockaddr_in6 *sin6 = (struct sockaddr_in6 *)&ss;
    int port = (int)ntohs(sin6->sin6_port);
    const unsigned char *b = sin6->sin6_addr.s6_addr;
    int all_zero_15 = 1;
    for (int i = 0; i < 15; i++) if (b[i] != 0) all_zero_15 = 0;
    int is_v6_loopback = all_zero_15 && (b[15] == 1 || b[15] == 0);
    int is_v4_mapped_loopback = 0;
    int first_10_zero = 1;
    for (int i = 0; i < 10; i++) if (b[i] != 0) first_10_zero = 0;
    if (first_10_zero && b[10] == 0xff && b[11] == 0xff) {
      if (b[12] == 127 || (b[12] == 0 && b[13] == 0 && b[14] == 0 && b[15] == 0)) {
        is_v4_mapped_loopback = 1;
      }
    }
    if (is_v6_loopback || is_v4_mapped_loopback) {
      return is_port_allowed(pol, port);
    }
    return 1;
  }

  return 1;
}

static int handle_syscall(const Policy *pol, int notif_fd, const struct seccomp_notif *req, pid_t root_pid, pid_t supervisor_pid, int *err_out) {
  int nr = req->data.nr;
  pid_t pid = (pid_t)req->pid;
  const __u64 *args = req->data.args;
  *err_out = EACCES;

#ifdef __NR_ptrace
  if (nr == __NR_ptrace) { *err_out = EPERM; return 0; }
#endif
#ifdef __NR_process_vm_readv
  if (nr == __NR_process_vm_readv) { *err_out = EPERM; return 0; }
#endif
#ifdef __NR_process_vm_writev
  if (nr == __NR_process_vm_writev) { *err_out = EPERM; return 0; }
#endif
#ifdef __NR_kill
  if (nr == __NR_kill) {
    pid_t target = (pid_t)args[0];
    /* -1 is every process of the user, the runtime among them; -pgid a group, which lies in the sandbox's own session. */
    if (target == -1) { *err_out = EPERM; return 0; }
    if (target < -1) target = -target;
    if (target > 0 && !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif
#ifdef __NR_rt_sigqueueinfo
  if (nr == __NR_rt_sigqueueinfo) {
    pid_t target = (pid_t)args[0];
    if (target <= 0 || !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif
#ifdef __NR_rt_tgsigqueueinfo
  if (nr == __NR_rt_tgsigqueueinfo) {
    pid_t target = (pid_t)args[0];
    if (target <= 0 || !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif
#ifdef __NR_pidfd_open
  /* A pidfd signals (pidfd_send_signal) and takes descriptors (pidfd_getfd): only of the sandbox's own processes. */
  if (nr == __NR_pidfd_open) {
    pid_t target = (pid_t)args[0];
    if (target <= 0 || !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif
#ifdef __NR_tkill
  if (nr == __NR_tkill) {
    pid_t target = (pid_t)args[0];
    if (target > 0 && !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif
#ifdef __NR_tgkill
  if (nr == __NR_tgkill) {
    pid_t target = (pid_t)args[0];
    if (target > 0 && !is_in_sandbox_tree(target, root_pid, supervisor_pid)) { *err_out = EPERM; return 0; }
    return 1;
  }
#endif

#ifdef __NR_openat
  if (nr == __NR_openat) {
    int flags = (int)args[2];
    int is_write = (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) != 0;
    int is_meta = !is_write && ((flags & O_PATH) != 0);
    int follow = (flags & O_NOFOLLOW) == 0;
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], is_write ? OP_WRITE : (is_meta ? OP_META : OP_READ), follow, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_openat2
  if (nr == __NR_openat2) {
    uint64_t flags = 0;
    if (read_tracee_mem(pid, args[2], &flags, sizeof(flags)) != 0) return 0;
    int is_write = (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) != 0;
    int is_meta = !is_write && ((flags & O_PATH) != 0);
    int follow = (flags & O_NOFOLLOW) == 0;
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], is_write ? OP_WRITE : (is_meta ? OP_META : OP_READ), follow, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_open
  if (nr == __NR_open) {
    int flags = (int)args[1];
    int is_write = (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) != 0;
    int is_meta = !is_write && ((flags & O_PATH) != 0);
    int follow = (flags & O_NOFOLLOW) == 0;
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], is_write ? OP_WRITE : (is_meta ? OP_META : OP_READ), follow, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_creat
  if (nr == __NR_creat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_statx
  if (nr == __NR_statx) {
    int flags = (int)args[2];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_META, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_newfstatat
  if (nr == __NR_newfstatat) {
    int flags = (int)args[3];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_META, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_fstatat64
  if (nr == __NR_fstatat64) {
    int flags = (int)args[3];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_META, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_stat
  if (nr == __NR_stat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_META, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_lstat
  if (nr == __NR_lstat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_META, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_access
  if (nr == __NR_access) {
    int mode = (int)args[1];
    int op = (mode & W_OK) ? OP_WRITE : ((mode & R_OK) ? OP_READ : OP_META);
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], op, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_faccessat
  if (nr == __NR_faccessat) {
    int mode = (int)args[2];
    int op = (mode & W_OK) ? OP_WRITE : ((mode & R_OK) ? OP_READ : OP_META);
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], op, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_faccessat2
  if (nr == __NR_faccessat2) {
    int mode = (int)args[2];
    int flags = (int)args[3];
    int op = (mode & W_OK) ? OP_WRITE : ((mode & R_OK) ? OP_READ : OP_META);
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], op, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_readlinkat
  if (nr == __NR_readlinkat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_META, 0, 1, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_readlink
  if (nr == __NR_readlink) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_META, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_mkdirat
  if (nr == __NR_mkdirat) {
    if (check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, 0, 0, root_pid, supervisor_pid)) return 1;
    if (tracee_path_exists_visible(pol, notif_fd, req->id, pid, (int)args[0], args[1], root_pid, supervisor_pid)) *err_out = EEXIST;
    return 0;
  }
#endif
#ifdef __NR_mkdir
  if (nr == __NR_mkdir) {
    if (check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 0, 0, root_pid, supervisor_pid)) return 1;
    if (tracee_path_exists_visible(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], root_pid, supervisor_pid)) *err_out = EEXIST;
    return 0;
  }
#endif
#ifdef __NR_unlinkat
  if (nr == __NR_unlinkat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_unlink
  if (nr == __NR_unlink) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_rmdir
  if (nr == __NR_rmdir) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_renameat
  if (nr == __NR_renameat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_UNLINK, 0, 0, root_pid, supervisor_pid) &&
           check_tracee_path(pol, notif_fd, req->id, pid, (int)args[2], args[3], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_renameat2
  if (nr == __NR_renameat2) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_UNLINK, 0, 0, root_pid, supervisor_pid) &&
           check_tracee_path(pol, notif_fd, req->id, pid, (int)args[2], args[3], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_rename
  if (nr == __NR_rename) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_UNLINK, 0, 0, root_pid, supervisor_pid) &&
           check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[1], OP_UNLINK, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_linkat
  if (nr == __NR_linkat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, 1, (args[4] & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid) &&
           check_tracee_path(pol, notif_fd, req->id, pid, (int)args[2], args[3], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_link
  if (nr == __NR_link) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 1, 0, root_pid, supervisor_pid) &&
           check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[1], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_symlinkat
  if (nr == __NR_symlinkat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[1], args[2], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_symlink
  if (nr == __NR_symlink) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[1], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_fchmodat
  if (nr == __NR_fchmodat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_fchmodat2
  if (nr == __NR_fchmodat2) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_chmod
  if (nr == __NR_chmod) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_fchownat
  if (nr == __NR_fchownat) {
    int flags = (int)args[4];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_chown
  if (nr == __NR_chown) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_lchown
  if (nr == __NR_lchown) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_truncate
  if (nr == __NR_truncate) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_mknodat
  if (nr == __NR_mknodat) {
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_mknod
  if (nr == __NR_mknod) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_WRITE, 0, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_utimensat
  if (nr == __NR_utimensat) {
    if (args[1] == 0) return 1;
    int flags = (int)args[3];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_WRITE, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_execve
  if (nr == __NR_execve) {
    return check_tracee_path(pol, notif_fd, req->id, pid, AT_FDCWD, args[0], OP_EXEC, 1, 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_execveat
  if (nr == __NR_execveat) {
    int flags = (int)args[4];
    return check_tracee_path(pol, notif_fd, req->id, pid, (int)args[0], args[1], OP_EXEC, (flags & AT_SYMLINK_NOFOLLOW) == 0, (flags & AT_EMPTY_PATH) != 0, root_pid, supervisor_pid);
  }
#endif
#ifdef __NR_connect
  if (nr == __NR_connect) {
    return check_sockaddr(pol, notif_fd, req->id, pid, args[1], args[2]);
  }
#endif
#ifdef __NR_sendto
  if (nr == __NR_sendto) {
    if (args[4] == 0) return 1;
    return check_sockaddr(pol, notif_fd, req->id, pid, args[4], args[5]);
  }
#endif
#ifdef __NR_sendmsg
  if (nr == __NR_sendmsg) {
    struct msghdr mh;
    if (read_tracee_mem(pid, args[1], &mh, sizeof(mh)) != 0) return 0;
    if (mh.msg_name == NULL || mh.msg_namelen == 0) return 1;
    return check_sockaddr(pol, notif_fd, req->id, pid, (uint64_t)(uintptr_t)mh.msg_name, mh.msg_namelen);
  }
#endif
#ifdef __NR_sendmmsg
  if (nr == __NR_sendmmsg) {
    /* The kernel sends at most UIO_MAXIOV (1024) messages of one call; each names its own address. */
    unsigned int count = (unsigned int)args[2];
    if (count > 1024) count = 1024;
    for (unsigned int i = 0; i < count; i++) {
      struct mmsghdr mm;
      if (read_tracee_mem(pid, args[1] + (uint64_t)i * sizeof(mm), &mm, sizeof(mm)) != 0) return 0;
      if (mm.msg_hdr.msg_name == NULL || mm.msg_hdr.msg_namelen == 0) continue;
      if (!check_sockaddr(pol, notif_fd, req->id, pid, (uint64_t)(uintptr_t)mm.msg_hdr.msg_name, mm.msg_hdr.msg_namelen)) return 0;
    }
    return 1;
  }
#endif

  return 1;
}

static int install_seccomp_listener(void) {
  static const int syscalls[] = {
#ifdef __NR_openat
    __NR_openat,
#endif
#ifdef __NR_openat2
    __NR_openat2,
#endif
#ifdef __NR_open
    __NR_open,
#endif
#ifdef __NR_creat
    __NR_creat,
#endif
#ifdef __NR_statx
    __NR_statx,
#endif
#ifdef __NR_newfstatat
    __NR_newfstatat,
#endif
#ifdef __NR_fstatat64
    __NR_fstatat64,
#endif
#ifdef __NR_stat
    __NR_stat,
#endif
#ifdef __NR_lstat
    __NR_lstat,
#endif
#ifdef __NR_access
    __NR_access,
#endif
#ifdef __NR_faccessat
    __NR_faccessat,
#endif
#ifdef __NR_faccessat2
    __NR_faccessat2,
#endif
#ifdef __NR_readlinkat
    __NR_readlinkat,
#endif
#ifdef __NR_readlink
    __NR_readlink,
#endif
#ifdef __NR_mkdirat
    __NR_mkdirat,
#endif
#ifdef __NR_mkdir
    __NR_mkdir,
#endif
#ifdef __NR_unlinkat
    __NR_unlinkat,
#endif
#ifdef __NR_unlink
    __NR_unlink,
#endif
#ifdef __NR_rmdir
    __NR_rmdir,
#endif
#ifdef __NR_renameat
    __NR_renameat,
#endif
#ifdef __NR_renameat2
    __NR_renameat2,
#endif
#ifdef __NR_rename
    __NR_rename,
#endif
#ifdef __NR_linkat
    __NR_linkat,
#endif
#ifdef __NR_link
    __NR_link,
#endif
#ifdef __NR_symlinkat
    __NR_symlinkat,
#endif
#ifdef __NR_symlink
    __NR_symlink,
#endif
#ifdef __NR_fchmodat
    __NR_fchmodat,
#endif
#ifdef __NR_fchmodat2
    __NR_fchmodat2,
#endif
#ifdef __NR_chmod
    __NR_chmod,
#endif
#ifdef __NR_fchownat
    __NR_fchownat,
#endif
#ifdef __NR_chown
    __NR_chown,
#endif
#ifdef __NR_lchown
    __NR_lchown,
#endif
#ifdef __NR_truncate
    __NR_truncate,
#endif
#ifdef __NR_mknodat
    __NR_mknodat,
#endif
#ifdef __NR_mknod
    __NR_mknod,
#endif
#ifdef __NR_utimensat
    __NR_utimensat,
#endif
#ifdef __NR_execve
    __NR_execve,
#endif
#ifdef __NR_execveat
    __NR_execveat,
#endif
#ifdef __NR_connect
    __NR_connect,
#endif
#ifdef __NR_sendto
    __NR_sendto,
#endif
#ifdef __NR_sendmsg
    __NR_sendmsg,
#endif
#ifdef __NR_sendmmsg
    __NR_sendmmsg,
#endif
#ifdef __NR_rt_sigqueueinfo
    __NR_rt_sigqueueinfo,
#endif
#ifdef __NR_rt_tgsigqueueinfo
    __NR_rt_tgsigqueueinfo,
#endif
#ifdef __NR_pidfd_open
    __NR_pidfd_open,
#endif
#ifdef __NR_ptrace
    __NR_ptrace,
#endif
#ifdef __NR_process_vm_readv
    __NR_process_vm_readv,
#endif
#ifdef __NR_process_vm_writev
    __NR_process_vm_writev,
#endif
#ifdef __NR_kill
    __NR_kill,
#endif
#ifdef __NR_tkill
    __NR_tkill,
#endif
#ifdef __NR_tgkill
    __NR_tgkill,
#endif
  };
  /*
   * Calls the supervisor could never judge, refused outright before any is handed to it: they act on files and sockets
   * in the kernel (io_uring) or change what a path means (mounts, chroot, a namespace to mount in). Every check above is
   * made on a path as the supervisor sees it, so a run that moved the world under it would pass them all.
   */
  static const int refused[] = {
#ifdef __NR_io_uring_setup
    __NR_io_uring_setup,
#endif
#ifdef __NR_io_uring_enter
    __NR_io_uring_enter,
#endif
#ifdef __NR_io_uring_register
    __NR_io_uring_register,
#endif
#ifdef __NR_setns
    __NR_setns,
#endif
#ifdef __NR_mount
    __NR_mount,
#endif
#ifdef __NR_umount2
    __NR_umount2,
#endif
#ifdef __NR_pivot_root
    __NR_pivot_root,
#endif
#ifdef __NR_chroot
    __NR_chroot,
#endif
#ifdef __NR_open_tree
    __NR_open_tree,
#endif
#ifdef __NR_move_mount
    __NR_move_mount,
#endif
#ifdef __NR_fsopen
    __NR_fsopen,
#endif
#ifdef __NR_fsconfig
    __NR_fsconfig,
#endif
#ifdef __NR_fsmount
    __NR_fsmount,
#endif
#ifdef __NR_fspick
    __NR_fspick,
#endif
#ifdef __NR_mount_setattr
    __NR_mount_setattr,
#endif
#ifdef __NR_open_tree_attr
    __NR_open_tree_attr,
#endif
  };
  /* New namespaces of any kind, through unshare or clone; clone3 keeps its flags in memory, so libc falls back to clone. */
  const uint32_t namespaces = 0x00020000 /* NEWNS */ | 0x02000000 /* NEWCGROUP */ | 0x04000000 /* NEWUTS */ | 0x08000000 /* NEWIPC */
    | 0x10000000 /* NEWUSER */ | 0x20000000 /* NEWPID */ | 0x40000000 /* NEWNET */ | 0x00000080 /* NEWTIME */;
  size_t count = sizeof(syscalls) / sizeof(syscalls[0]);
  size_t refused_count = sizeof(refused) / sizeof(refused[0]);
  struct sock_filter *filter = calloc(count + refused_count + 32, sizeof(struct sock_filter));
  if (!filter) return -1;
  size_t idx = 0;
  /* Only this machine's own system call table: a 32-bit call (int 0x80, AArch32) numbers every call differently. */
#if defined(__x86_64__)
  const uint32_t native_arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
  const uint32_t native_arch = AUDIT_ARCH_AARCH64;
#else
#error "unsupported architecture"
#endif
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, native_arch, 1, 0);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
#if defined(__x86_64__)
  /* x32 calls share the arch value and set bit 30 of the number. */
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
#endif
  for (size_t i = 0; i < refused_count; i++) {
    filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)refused[i], 0, 1);
    filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
  }
#ifdef __NR_clone3
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 0, 1);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS);
#endif
  /* unshare(flags) and clone(flags, ...): the flags are the first argument on both architectures. */
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_unshare, 1, 0);
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 4);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]));
  filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, namespaces, 0, 1);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  for (size_t i = 0; i < count; i++) {
    uint8_t jt = (uint8_t)(count - i);
    filter[idx++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)syscalls[i], jt, 0);
  }
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  filter[idx++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);

  struct sock_fprog prog = {
    .len = (unsigned short)idx,
    .filter = filter,
  };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    free(filter);
    return -1;
  }
  int fd = (int)syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &prog);
  free(filter);
  return fd;
}

/* The child's listener, taken from it by the number it wrote: needs Linux 5.6 and the parent's right to trace it. */
static int take_child_fd(int sock, pid_t child) {
  int child_fd = -1;
  if (read(sock, &child_fd, sizeof(child_fd)) != (ssize_t)sizeof(child_fd) || child_fd < 0) return -1;
#if defined(__NR_pidfd_open) && defined(__NR_pidfd_getfd)
  int pidfd = (int)syscall(__NR_pidfd_open, child, 0);
  if (pidfd < 0) return -1;
  int fd = (int)syscall(__NR_pidfd_getfd, pidfd, child_fd, 0);
  close(pidfd);
  return fd;
#else
  return -1;
#endif
}

static volatile pid_t g_child_pid = -1;
static volatile int g_child_pidfd = -1;
/* Each refused path once, at most BLOCKED_MAX of them: enough to name a cause, never a flood. */
#define BLOCKED_MAX 64
static int write_full(int fd, const void *buf, size_t len);
typedef struct {
  int fd;
  size_t count;
  char *seen[BLOCKED_MAX];
} BlockedLog;

static void note_blocked(BlockedLog *log) {
  if (log->fd < 0 || log->count >= BLOCKED_MAX) return;
  const char *kind = g_blocked_op == OP_WRITE ? "write" : g_blocked_op == OP_UNLINK ? "delete"
    : g_blocked_op == OP_EXEC ? "run" : g_blocked_op == OP_META ? "see" : "read";
  char line[PATH_MAX + 16];
  int n = snprintf(line, sizeof(line), "%s %s\n", kind, g_blocked_path);
  if (n <= 0 || (size_t)n >= sizeof(line)) return;
  for (size_t i = 0; i < log->count; i++) if (strcmp(log->seen[i], line) == 0) return;
  char *copy = strdup(line);
  if (!copy) return;
  log->seen[log->count++] = copy;
  write_full(log->fd, line, (size_t)n);
}

static void forward_signal(int sig) {
#ifdef __NR_pidfd_send_signal
  if (g_child_pidfd >= 0 && syscall(__NR_pidfd_send_signal, g_child_pidfd, sig, NULL, 0) == 0) return;
#endif
  if (g_child_pid > 0) kill(g_child_pid, sig);
}

static int write_full(int fd, const void *buf, size_t len) {
  const char *p = buf;
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    p += n;
    len -= (size_t)n;
  }
  return 0;
}

static int read_full(int fd, void *buf, size_t len) {
  char *p = buf;
  while (len > 0) {
    ssize_t n = read(fd, p, len);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    p += n;
    len -= (size_t)n;
  }
  return 0;
}

/* The supervisor's own exit code when it stopped early, else the fallback. */
static int supervisor_exit(pid_t sup, int fallback) {
  int st = 0;
  while (waitpid(sup, &st, 0) < 0) {
    if (errno != EINTR) return fallback;
  }
  if (WIFEXITED(st) && WEXITSTATUS(st) != 0) return WEXITSTATUS(st);
  return fallback;
}

int main(int argc, char **argv) {
  if (argc < 5 || strcmp(argv[1], "--policy") != 0 || strcmp(argv[3], "--") != 0) {
    fprintf(stderr, "usage: %s --policy <base64> -- <binary> [args...]\n", argv[0]);
    return 110;
  }
  Policy pol;
  parse_policy(argv[2], &pol);
  char **target_argv = &argv[4];

  /* The supervisor tells this launcher the confined child's pid, then its wait status. */
  int status_pipe[2];
  if (pipe2(status_pipe, O_CLOEXEC) != 0) return 119;

  /* The supervisor is the confined tree's parent, not its sibling: with Yama's ptrace_scope=1
     (Ubuntu, WSL) only an ancestor may read a process's memory, and the supervisor reads every
     path a confined call names. It leaves this session only after the fork, so the child stays in
     the launcher's process group (stopGroup reaches it) while the supervisor outlives that group
     for detached grandchildren that are still confined. */
  pid_t sup = fork();
  if (sup < 0) return 120;

  if (sup == 0) {
    close(status_pipe[0]);
    /* Orphans of the confined tree are adopted here instead of by init, so they stay descendants. */
    prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    sigset_t chld, old_mask;
    sigemptyset(&chld);
    sigaddset(&chld, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &chld, &old_mask) != 0) _exit(119);

    int pair[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, pair) != 0) _exit(113);
    pid_t child = fork();
    if (child < 0) _exit(114);

    if (child == 0) {
      sigprocmask(SIG_SETMASK, &old_mask, NULL);
      close(pair[0]);
      close(status_pipe[1]);
      int notif_fd = install_seccomp_listener();
      if (notif_fd < 0) _exit(115);
      /*
       * sendmsg is trapped now, and its listener is this very fd: handing it over with SCM_RIGHTS would wait on itself.
       * The supervisor takes it from here instead (pidfd_getfd); write and read are not trapped.
       */
      if (write(pair[1], &notif_fd, sizeof(notif_fd)) != (ssize_t)sizeof(notif_fd)) _exit(116);
      char ack = 0;
      if (read(pair[1], &ack, 1) != 1) _exit(117);
      close(notif_fd);
      close(pair[1]);
      execvp(target_argv[0], target_argv);
      if (errno == ENOENT) _exit(127);
      _exit(126);
    }

    close(pair[1]);
    if (write_full(status_pipe[1], &child, sizeof(child)) != 0) {
      kill(child, SIGKILL);
      _exit(121);
    }
    int notif_fd = take_child_fd(pair[0], child);
    if (notif_fd < 0) {
      kill(child, SIGKILL);
      _exit(118);
    }

    setsid();
    signal(SIGPIPE, SIG_IGN);
    int null_fd = open("/dev/null", O_RDWR);
    if (null_fd >= 0) {
      dup2(null_fd, STDIN_FILENO);
      dup2(null_fd, STDOUT_FILENO);
      dup2(null_fd, STDERR_FILENO);
      if (null_fd > 2) close(null_fd);
    }
    int sig_fd = signalfd(-1, &chld, SFD_CLOEXEC | SFD_NONBLOCK);
    if (sig_fd < 0) {
      kill(child, SIGKILL);
      _exit(122);
    }
    pid_t my_pid = getpid();

    /* Signal child that supervisor is active */
    char ack = 'A';
    if (write(pair[0], &ack, 1) != 1) {
      kill(child, SIGKILL);
      _exit(123);
    }
    close(pair[0]);

    BlockedLog blocked = { .fd = -1 };
    if (pol.blocked_log) blocked.fd = open(pol.blocked_log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0600);
    int child_reported = 0;
    struct seccomp_notif req;
    struct seccomp_notif_resp resp;
    struct pollfd pfd[2] = { { .fd = notif_fd, .events = POLLIN }, { .fd = sig_fd, .events = POLLIN } };
    for (;;) {
      int pr = poll(pfd, 2, -1);
      if (pr < 0) {
        if (errno == EINTR) continue;
        break;
      }
      if (pfd[1].revents & POLLIN) {
        struct signalfd_siginfo info;
        while (read(sig_fd, &info, sizeof(info)) == (ssize_t)sizeof(info)) {}
        /* Reaping releases a dead task's filter; without it the listener never hangs up. */
        int st = 0;
        pid_t done;
        while ((done = waitpid(-1, &st, WNOHANG)) > 0) {
          if (done == child && !child_reported) {
            child_reported = 1;
            write_full(status_pipe[1], &st, sizeof(st));
            close(status_pipe[1]);
          }
        }
      }
      if (pfd[0].revents & POLLIN) {
        memset(&req, 0, sizeof(req));
        if (ioctl(notif_fd, SECCOMP_IOCTL_NOTIF_RECV, &req) < 0) {
          if (errno == EINTR || errno == ENOENT) continue;
          break;
        }
        int err_code = EACCES;
        g_blocked_path[0] = '\0';
        int allowed = handle_syscall(&pol, notif_fd, &req, child, my_pid, &err_code);
        if (!allowed && (err_code == EACCES || err_code == EPERM) && g_blocked_path[0]) note_blocked(&blocked);
        memset(&resp, 0, sizeof(resp));
        resp.id = req.id;
        if (allowed) {
          resp.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
        } else {
          resp.error = -err_code;
        }
        ioctl(notif_fd, SECCOMP_IOCTL_NOTIF_SEND, &resp);
      } else if (pfd[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
        break;
      }
    }
    close(notif_fd);
    if (!child_reported) {
      int st = 0;
      while (waitpid(child, &st, 0) < 0 && errno == EINTR) {}
      write_full(status_pipe[1], &st, sizeof(st));
    }
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    _exit(0);
  }

  close(status_pipe[1]);
  pid_t child = -1;
  if (read_full(status_pipe[0], &child, sizeof(child)) != 0 || child <= 0) {
    return supervisor_exit(sup, 124);
  }
  g_child_pid = child;
#ifdef __NR_pidfd_open
  /* The child is the supervisor's: a pidfd keeps a forwarded signal off a reused pid. */
  g_child_pidfd = (int)syscall(__NR_pidfd_open, child, 0);
#endif
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_signal;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  int status = 0;
  if (read_full(status_pipe[0], &status, sizeof(status)) != 0) {
    /* The supervisor is gone before the child: nothing confines it any more. */
    forward_signal(SIGKILL);
    return supervisor_exit(sup, 125);
  }
  /* Reap supervisor if it has already exited; otherwise init adopts it until POLLHUP */
  waitpid(sup, NULL, WNOHANG);

  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 125;
}
`;

let compiledBinaryPromise: Promise<string | null> | undefined;

/** The launcher's C source, for a release that builds it ahead (scripts/linuxSandbox.ts). */
export function linuxSandboxSource(): string {
  return LINUX_SANDBOX_C_SOURCE;
}

/**
 * The file name of a launcher built for `arch` (Node's names: x64, arm64): the source's hash is in
 * it, so a runtime never runs one built from other source.
 */
export function linuxSandboxBinaryName(arch: string): string {
  const hash = createHash('sha256').update(`${arch}:${LINUX_SANDBOX_C_SOURCE}`).digest('hex').slice(0, 16);
  return `orqestria-linux-sandbox-${arch}-${hash}`;
}

/**
 * Where a release ships the launcher built ahead: `linux-sandbox/` beside the bundled runtime. The
 * Windows app's own WSL distribution has no compiler, so without it agents could not run there.
 */
export function shippedLinuxSandbox(moduleUrl: string, arch: string): string {
  return join(dirname(fileURLToPath(moduleUrl)), 'linux-sandbox', linuxSandboxBinaryName(arch));
}

export function ensureLinuxSandboxBinary(): Promise<string | null> {
  if (process.platform !== 'linux') return Promise.resolve(null);
  return compiledBinaryPromise ??= buildLinuxSandboxBinary();
}

async function buildLinuxSandboxBinary(): Promise<string | null> {
  const prebuilt = process.env.ORQESTRIA_LINUX_SANDBOX_BIN;
  if (prebuilt && await access(prebuilt, constants.X_OK).then(() => true, () => false)) return prebuilt;
  const shipped = shippedLinuxSandbox(import.meta.url, process.arch);
  if (await access(shipped, constants.X_OK).then(() => true, () => false)) return shipped;

  const hash = createHash('sha256').update(`${process.arch}:${LINUX_SANDBOX_C_SOURCE}`).digest('hex').slice(0, 16);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  // In a folder only this user can write: a launcher at a guessable /tmp path could have been planted by another user
  // or by a program run without the sandbox, and would then run every agent.
  const folder = join(tmpdir(), `orqestria-linux-sandbox-${uid}`);
  await mkdir(folder, { mode: 0o700 }).catch(() => {});
  const owned = await lstat(folder).catch(() => null);
  if (!owned?.isDirectory() || owned.uid !== uid || (owned.mode & 0o077) !== 0) return null;
  const target = join(folder, `${process.arch}-${hash}`);
  if (await access(target, constants.X_OK).then(() => true, () => false)) return target;

  const compilers = ['/usr/bin/cc', '/usr/bin/gcc', '/usr/bin/clang', 'cc', 'gcc'];
  let compiler: string | null = null;
  for (const candidate of compilers) {
    if (candidate.startsWith('/')) {
      if (await access(candidate, constants.X_OK).then(() => true, () => false)) { compiler = candidate; break; }
    } else {
      const check = await runProcess('which', [candidate], { cwd: tmpdir(), timeoutMs: 2000 }).catch(() => null);
      if (check?.exitCode === 0 && check.stdout.trim()) { compiler = check.stdout.trim(); break; }
    }
  }
  if (!compiler) return null;

  const staging = `${target}.tmp-${process.pid}-${Date.now()}`;
  const srcFile = `${staging}.c`;
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(srcFile, LINUX_SANDBOX_C_SOURCE, { mode: 0o600 });
    const build = await runProcess(compiler, ['-O2', '-Wall', '-Wextra', srcFile, '-o', staging], { cwd: tmpdir(), timeoutMs: 15_000 });
    if (build.exitCode !== 0) return null;
    await chmod(staging, 0o755);
    await rename(staging, target);
    return target;
  } catch {
    return null;
  } finally {
    await rm(srcFile, { force: true }).catch(() => {});
    await rm(staging, { force: true }).catch(() => {});
  }
}
