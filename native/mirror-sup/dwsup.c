// dwsup: direct-child PTY supervisor prototype for Droidwire (HW05).
//
//   dwsup [--int-ms N] [--term-ms N] [--kill-ms N] [--max-out BYTES]
//         [--group-before-reap] [--cols N] [--rows N] -- /absolute/helper [args...]
//
// stdin is the lifeline and command channel (GO, STOP); stdout carries framed events (see SPEC.md).
// Exit status: 0 outcome reported or cancelled; 64 usage; 65 helper path refused; 70 helper fate uncertain;
// 71 the helper could not be started.
//
// The graceful step is a plain SIGINT to the direct child. Writing ^C through the pty was dropped: its effect was
// not consistent between runs (HW05). --group-before-reap is opt-in until the real helper's descendants are checked.
//
// Ownership: the helper is created with forkpty and is the supervisor's direct child. It is signalled only through
// the pid forkpty returned, and only while it is unreaped: exit is detected with a non-reaping wait (waitid WNOWAIT),
// so the pid stays reserved until the single waitpid that reaps it. Nothing is ever discovered from ps or by name.
//
// MIT licensed, part of Droidwire. Uses only macOS system libraries.
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <util.h>

#define OUT_CHUNK 4096
#define QUEUE_SOFT_CAP (256 * 1024)
#define CMD_MAX 32
#define FINAL_FLUSH_MS 3000

static volatile sig_atomic_t g_signal_stop = 0;
static void on_stop_signal(int s) { (void)s; g_signal_stop = 1; }

// ---- event queue (stdout) ----
static unsigned char *g_q = NULL;
static size_t g_q_len = 0, g_q_cap = 0;
static int g_write_failed = 0;

static void q_append(const void *p, size_t n) {
  if (g_q_len + n > g_q_cap) {
    size_t cap = g_q_cap ? g_q_cap : 4096;
    while (cap < g_q_len + n) cap *= 2;
    unsigned char *np = realloc(g_q, cap);
    if (!np) _exit(70);
    g_q = np;
    g_q_cap = cap;
  }
  memcpy(g_q + g_q_len, p, n);
  g_q_len += n;
}

static void ev(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void ev(const char *fmt, ...) {
  char buf[256];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf, sizeof buf, fmt, ap);
  va_end(ap);
  if (n > 0) q_append(buf, (size_t)(n < (int)sizeof buf ? n : (int)sizeof buf - 1));
}

static void q_flush(void) {
  while (g_q_len > 0) {
    ssize_t w = write(1, g_q, g_q_len);
    if (w > 0) {
      memmove(g_q, g_q + w, g_q_len - (size_t)w);
      g_q_len -= (size_t)w;
    } else if (w < 0 && errno == EINTR) {
      continue;
    } else if (w < 0 && errno == EAGAIN) {
      return;
    } else {
      g_write_failed = 1;
      g_q_len = 0;
      return;
    }
  }
}

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void final_flush(void) {
  int64_t end = now_ms() + FINAL_FLUSH_MS;
  while (g_q_len > 0 && !g_write_failed && now_ms() < end) {
    q_flush();
    if (g_q_len == 0) break;
    struct pollfd p = {1, POLLOUT, 0};
    poll(&p, 1, 50);
  }
}

static void finish(int code) {
  ev("END\n");
  final_flush();
  _exit(code);
}

// ---- configuration ----
struct config {
  long int_ms, term_ms, kill_ms, max_out, cols, rows;
  int group_before_reap;
  char **helper_argv;
};

static int parse_num(const char *s, long lo, long hi, long *out) {
  char *end = NULL;
  errno = 0;
  long v = strtol(s, &end, 10);
  if (errno || end == s || *end != '\0' || v < lo || v > hi) return -1;
  *out = v;
  return 0;
}

static void refuse(const char *reason, int code) {
  ev("REFUSED reason=%s\n", reason);
  finish(code);
}

static void parse_args(int argc, char **argv, struct config *c) {
  c->int_ms = 3000; c->term_ms = 2000; c->kill_ms = 2000; c->max_out = 8388608; c->cols = 120; c->rows = 40;
  c->group_before_reap = 0; c->helper_argv = NULL;
  int i = 1;
  for (; i < argc; i++) {
    const char *a = argv[i];
    if (strcmp(a, "--") == 0) { i++; break; }
    if (strcmp(a, "--group-before-reap") == 0) { c->group_before_reap = 1; continue; }
    long *dst = NULL; long lo = 0, hi = 60000;
    if (strcmp(a, "--int-ms") == 0) dst = &c->int_ms;
    else if (strcmp(a, "--term-ms") == 0) dst = &c->term_ms;
    else if (strcmp(a, "--kill-ms") == 0) dst = &c->kill_ms;
    else if (strcmp(a, "--max-out") == 0) { dst = &c->max_out; lo = 1024; hi = 67108864; }
    else if (strcmp(a, "--cols") == 0) { dst = &c->cols; lo = 20; hi = 1000; }
    else if (strcmp(a, "--rows") == 0) { dst = &c->rows; lo = 5; hi = 1000; }
    if (!dst || i + 1 >= argc || parse_num(argv[++i], lo, hi, dst) != 0) refuse("usage", 64);
  }
  if (i >= argc) refuse("usage", 64);
  c->helper_argv = &argv[i];
  const char *path = c->helper_argv[0];
  struct stat st;
  if (path[0] != '/' || stat(path, &st) != 0 || !S_ISREG(st.st_mode) || access(path, X_OK) != 0) refuse("path", 65);
}

// ---- command channel ----
struct cmd_reader { char buf[CMD_MAX + 2]; size_t len; int eof; };
enum cmd { CMD_NONE, CMD_GO, CMD_STOP, CMD_BAD, CMD_EOF };

static enum cmd read_command(struct cmd_reader *r) {
  for (;;) {
    char *nl = memchr(r->buf, '\n', r->len);
    if (nl) {
      size_t n = (size_t)(nl - r->buf);
      enum cmd c = CMD_BAD;
      if (n == 2 && memcmp(r->buf, "GO", 2) == 0) c = CMD_GO;
      else if (n == 4 && memcmp(r->buf, "STOP", 4) == 0) c = CMD_STOP;
      memmove(r->buf, nl + 1, r->len - n - 1);
      r->len -= n + 1;
      return c;
    }
    if (r->len > CMD_MAX) return CMD_BAD;
    if (r->eof) return CMD_EOF;
    ssize_t n = read(0, r->buf + r->len, CMD_MAX + 1 - r->len);
    if (n > 0) { r->len += (size_t)n; continue; }
    if (n == 0) { r->eof = 1; continue; }
    if (errno == EINTR) continue;
    if (errno == EAGAIN) return CMD_NONE;
    r->eof = 1;
  }
}

// ---- helper handling ----
static int g_master = -1;
static int g_master_open = 0;
static long g_dropped_bytes = 0, g_dropped_chunks = 0;
static long g_forwarded = 0;

static void drain_master(const struct config *c) {
  unsigned char buf[OUT_CHUNK];
  while (g_master_open) {
    ssize_t n = read(g_master, buf, sizeof buf);
    if (n > 0) {
      if (g_forwarded + n <= c->max_out && g_q_len + (size_t)n + 32 <= QUEUE_SOFT_CAP) {
        ev("OUT %zd\n", n);
        q_append(buf, (size_t)n);
        g_forwarded += n;
      } else {
        g_dropped_bytes += n;
        g_dropped_chunks++;
      }
      continue;
    }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) return;
    close(g_master);
    g_master_open = 0;
    return;
  }
}

static void close_inherited_fds(void) {
  long max = sysconf(_SC_OPEN_MAX);
  if (max < 0 || max > 10240) max = 10240;
  for (int fd = 3; fd < max; fd++) close(fd);
}

// Non-reaping exit check: the pid stays reserved (zombie) until reap_once(). Returns 1 exited, 0 running, -1 error.
static int peek_exited(pid_t pid) {
  siginfo_t si;
  memset(&si, 0, sizeof si);
  for (;;) {
    if (waitid(P_PID, (id_t)pid, &si, WEXITED | WNOHANG | WNOWAIT) == 0) return si.si_pid == pid ? 1 : 0;
    if (errno == EINTR) continue;
    return -1;
  }
}

static void report_dropped(void) {
  if (g_dropped_chunks) ev("DROPPED bytes=%ld chunks=%ld\n", g_dropped_bytes, g_dropped_chunks);
}

static void uncertain(const char *reason) {
  report_dropped();
  ev("UNCERTAIN reason=%s\n", reason);
  finish(70);
}

// Reaps exactly once and reports the outcome. Called only after peek_exited() returned 1.
static void reap_and_report(pid_t pid, const struct config *c) {
  drain_master(c);
  if (c->group_before_reap) {
    // The leader is still unreaped, so the pgid equals its reserved pid and cannot belong to anyone else.
    if (kill(-pid, SIGKILL) == 0) ev("GROUPKILL\n");
  }
  int status = 0;
  pid_t r;
  do { r = waitpid(pid, &status, 0); } while (r < 0 && errno == EINTR);
  drain_master(c);
  if (r != pid) uncertain(errno == ECHILD ? "lost" : "waitfail");
  report_dropped();
  if (WIFEXITED(status)) ev("EXITED code=%d\n", WEXITSTATUS(status));
  else if (WIFSIGNALED(status)) ev("SIGNALED sig=%d core=%d\n", WTERMSIG(status), WCOREDUMP(status) ? 1 : 0);
  else uncertain("lost");
  finish(0);
}

int main(int argc, char **argv) {
  struct config cfg;
  int devnull = open("/dev/null", O_RDWR);
  if (devnull >= 0) { dup2(devnull, 2); if (devnull > 2) close(devnull); }
  signal(SIGPIPE, SIG_IGN);
  fcntl(0, F_SETFL, fcntl(0, F_GETFL) | O_NONBLOCK);
  fcntl(1, F_SETFL, fcntl(1, F_GETFL) | O_NONBLOCK);
  parse_args(argc, argv, &cfg);

  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_stop_signal;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  ev("HELLO v1\n");
  q_flush();

  struct cmd_reader rd;
  memset(&rd, 0, sizeof rd);
  const char *stop_reason = NULL;
  int started = 0;
  pid_t pid = -1;

  // phase 1: wait for GO. Nothing has been forked yet.
  while (!started) {
    if (g_signal_stop) refuse("cancelled", 0);
    struct pollfd p[2] = {{0, POLLIN, 0}, {1, (short)(g_q_len ? POLLOUT : 0), 0}};
    poll(p, 2, 50);
    q_flush();
    for (;;) {
      enum cmd c = read_command(&rd);
      if (c == CMD_NONE) break;
      if (c == CMD_GO) { started = 1; break; }
      if (c == CMD_STOP || c == CMD_BAD || c == CMD_EOF) refuse("cancelled", 0);
    }
    if (g_write_failed) refuse("cancelled", 0);
  }
  if (g_signal_stop) refuse("cancelled", 0);

  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_col = (unsigned short)cfg.cols;
  ws.ws_row = (unsigned short)cfg.rows;
  pid = forkpty(&g_master, NULL, NULL, &ws);
  if (pid < 0) refuse("fork", 71);
  if (pid == 0) {
    signal(SIGPIPE, SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    struct sigaction dfl;
    memset(&dfl, 0, sizeof dfl);
    dfl.sa_handler = SIG_DFL;
    sigaction(SIGTERM, &dfl, NULL);
    sigaction(SIGINT, &dfl, NULL);
    sigaction(SIGHUP, &dfl, NULL);
    close_inherited_fds();
    execv(cfg.helper_argv[0], cfg.helper_argv);
    _exit(127);
  }
  g_master_open = 1;
  fcntl(g_master, F_SETFD, FD_CLOEXEC);
  fcntl(g_master, F_SETFL, fcntl(g_master, F_GETFL) | O_NONBLOCK);
  ev("STARTED pid=%d\n", (int)pid);

  // phase 2: run until exit, then ladder if a stop was requested
  int stage = 0;  // 0 none, 1 INT sent, 2 TERM sent, 3 KILL sent
  int64_t deadline = 0;
  for (;;) {
    int ex = peek_exited(pid);
    if (ex < 0) uncertain(errno == ECHILD ? "lost" : "waitfail");
    if (ex == 1) reap_and_report(pid, &cfg);

    if (!stop_reason) {
      if (g_signal_stop) stop_reason = "signal";
      else if (g_write_failed) stop_reason = "write";
      else if (rd.eof) stop_reason = "lifeline";
    }
    if (!stop_reason) {
      enum cmd c = read_command(&rd);
      if (c == CMD_STOP) stop_reason = "command";
      else if (c == CMD_BAD) stop_reason = "protocol";
      else if (c == CMD_EOF) stop_reason = "lifeline";
    }
    int64_t now = now_ms();
    if (stop_reason && stage == 0) {
      ev("STOP reason=%s\n", stop_reason);
      ev("LADDER INT\n");
      kill(pid, SIGINT);
      stage = 1;
      deadline = now + cfg.int_ms;
    } else if (stage == 1 && now >= deadline) {
      ev("LADDER TERM\n");
      kill(pid, SIGTERM);
      stage = 2;
      deadline = now + cfg.term_ms;
    } else if (stage == 2 && now >= deadline) {
      ev("LADDER KILL\n");
      kill(pid, SIGKILL);
      stage = 3;
      deadline = now + cfg.kill_ms;
    } else if (stage == 3 && now >= deadline) {
      // re-check once more so a helper that died during the wait is reported as exited, not uncertain
      int last = peek_exited(pid);
      if (last == 1) reap_and_report(pid, &cfg);
      uncertain("unkillable");
    }

    struct pollfd p[3];
    nfds_t n = 0;
    p[n++] = (struct pollfd){1, (short)(g_q_len ? POLLOUT : 0), 0};
    p[n++] = (struct pollfd){0, (short)(rd.eof ? 0 : POLLIN), 0};
    p[n++] = (struct pollfd){g_master_open ? g_master : -1, POLLIN, 0};
    poll(p, n, 20);
    drain_master(&cfg);
    q_flush();
  }
}
