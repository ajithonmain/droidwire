# mirror-sup (dwsup)

A small direct-child PTY supervisor for the scrcpy mirror helper. It starts the helper with `forkpty`, owns the unreaped child (the pid stays reserved until one `waitpid`), runs a bounded SIGINT, SIGTERM, SIGKILL ladder on that child only when its lifeline (stdin) closes or `STOP` arrives, and reports explicit outcomes (`EXITED`, `SIGNALED`, `UNCERTAIN`, `REFUSED`) on stdout.

```bash
bash native/mirror-sup/build.sh      # system clang, output in native/mirror-sup/build/ (not committed)
```

Status: prototype promoted for integration work; not wired into the app, packaging or signing. A SIGKILLed supervisor does not clean up its helper (measured in HW05). `--group-before-reap` is opt-in and unverified against real scrcpy descendants.

MIT licensed, part of Droidwire. Uses only macOS system libraries.
