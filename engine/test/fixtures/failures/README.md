# Logs for the rules in `lib/failure-rules.js`

`test/failure-rules.test.js` reads every file here.

| Folder | What | Test |
| --- | --- | --- |
| `failed/` | Failures with a known cause, `<rule>-<nr>.log`, at least two per rule | gives the rule, the values and the shown line in the first line |
| `ok/` | Whole logs of builds and starts that went well | gives nothing |
| `unknown/` | Failures that no rule covers | gives nothing |

The first line of a file in `failed/` is `# expect: {"rule": …, "values": …, "shows": …}`. `shows` is the beginning (80 characters)
of the line that the rule points at, or null. A second line `# facts: {…}` holds what the server or GitHub said besides the log; with an
`error` in it the log is one of the server. A line `# note: "…"` says what was changed in the log.

## Where they come from

- GitHub: the steps of `.github/workflows/deploy.yml`, run in a container on the projects of `release/e2e/repos`, which were broken on
  purpose. The tools are real (npm, also version 10, pnpm, also version 12, Yarn 1 and 4, Bun, Vite 6 to 8, Next.js 14 to 16, Nuxt,
  webpack 4 and 5, Rolldown, ESLint, Stylelint, Prisma 6 and 7, Composer, pip, uv, tsc, vitest, cargo, go, ssh, …). The framing of GitHub is added: times, `##[group]` and
  `##[error]`. The first logs of `tests-failed`, `composer-php-version`, `ssh-secrets-empty`, `ssh-key-refused` and
  `tool-version-missing` are from real runs, cut to the step that failed, with other names.
- Server: what `deploy()` wrote on a test server with systemd, together with the error and the facts it passed on.
  `app-busy` and `dns-conflict` are the messages of the engine's own functions, called with a lock that is taken and a DNS answer
  that is made up. In two logs of `start-variable-missing` the same error of every second attempt is left out after the third.
- A part of the logs, with the invented app `toko` and commit `4f1c2ab`, comes from a test in which somebody who did not know the rules
  broke 106 projects. For its server logs `deploy()` itself did not run: they are the journal of real systemd units, put together
  as `deploy()` does it.
- The sentence of the health check was "tidak menjawab" for every bad answer before. Where the note says so, it was replaced by the
  one of today, with the status that the app really answered.
- `registry-unreachable`: one with a container that has no network, one with the address of the registry pointing to RFC 5737 (no answer).
- An e-mail address of a package author in the output of npm was replaced by `support@example.com`.
- `allowed-*` in `unknown/`: something was allowed to fail, and the build broke on another thing after it.
- `build-timeout`: builds that went well, cut off, with the line that GitHub writes when it stops a job.

## Adding one

This repository is public. Cut the log to the step that matters, replace names of apps, people and servers, use `example.test` and
the addresses of RFC 5737, and read every line. `node release/check-public.mjs` finds only the known mistakes.
