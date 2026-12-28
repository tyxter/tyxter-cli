# Changelog

Notable changes to the Tyxter CLI (`@tyxter/cli` and the `tyxter-cli`
compatibility command). The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). Each GitHub release shows its
section of this file.

## [Unreleased]

## [0.2.0] - 2026-12-28

### Added

- `tyxter login` signs in on your computer without an API key. It opens the browser, a person
  approves, and every command that needs a key then works without one. `--sandbox` signs in to
  sandbox, `--no-browser` takes a code from any browser, and without a terminal or with `--json`
  it prints what an agent needs to finish the login. It needs a Tyxter API with these sign-ins;
  one without them refuses the request, and the terminal says so.
- `tyxter logout`, `tyxter auth status` and `tyxter auth token`.
- `--profile` and `--config-dir` on every command that uses a sign-in, `--app-url` on `login`, and
  the variables `TYXTER_PROFILE`, `TYXTER_CONFIG_DIR` and `TYXTER_APP_URL`.

### Changed

- An API key is no longer required when there is a sign-in. A key is still used first. Without
  either, the error names the login command to run.
- The replay command of a failed forward starts with `npx @tyxter/cli` instead of `tyxter`, so it
  also runs without a global install.

## [0.1.5] - 2026-12-21

### Changed

- The CLI is ready for January 19, 2027, when a sandbox key starts reading its project's
  production environment and `simulate inbound` and `tour` stop working (the README section
  "Sandbox Keys From January 19, 2027" has the details). Until then every command works as before.
  - `tyxter listen` says on stderr that it forwards real events, before the first production
    event. With `--json` that is a `tyxter_cli_listen_production_events` line on stderr.
  - A `tyxter logs tail` that has read sandbox events stops with exit code 1 and a message when
    the key changes. It used to print the whole production history.
  - `tyxter simulate inbound` and `tyxter tour` explain how to test with a real message when
    the API refuses to simulate one. They still exit 1.
- `listen` and `tour` print `Forwarding webhooks to <url>` instead of `Forwarding sandbox
  webhooks to <url>`, and `doctor` says the API accepted "the API key".

## [0.1.4] - 2026-11-17

### Fixed

- `tyxter listen` keeps running when your local endpoint fails a forward. A
  non-2xx answer, a timeout or a refused connection used to end the command
  with exit code 1. Each failed forward is now reported on stderr with the
  event id, its type, the failure and the `tyxter events resend` command that
  replays it, and listening continues. With `--json` the report is a
  `tyxter_cli_listen_forward_failed` JSON line on stderr. `listen --once`
  still exits 1 when a forward failed. (#18)
- `tyxter listen prod` waits for the rate limit when it opens its listen
  session instead of exiting on HTTP 429. It honors `Retry-After` within the
  run's duration and prints the wait on stderr. If the wait cannot fit, it
  exits 1 with a message that names the rate limit and the time to wait.
  Ctrl+C during the wait exits cleanly. (#20)

## [0.1.3] - 2026-11-04

No changes to the CLI. Version bump for npm trusted publishing.

## [0.1.2] - 2026-11-04

### Added

- npm packages. Run the CLI without Docker through `@tyxter/cli`, or through
  the `tyxter-cli` compatibility command, which pins the same version.
- A GitHub release for each version tag.

## [0.1.1] - 2026-10-17

### Added

- MIT license.

### Changed

- Container images are published only for version tags.

## [0.1.0] - 2026-10-17

First stable release, after the `0.1.0-alpha` container previews.

### Added

- `tyxter listen prod`: production listen through short-lived listen sessions
  that are disabled on exit.

### Changed

- Defaults point at `api.tyxter.com`.
- The container image runs on Node 24. (#9)

### Fixed

- `tyxter listen --from-now --json` output stays parseable.
- Local webhook forwards are bounded and can be cancelled. (#7)
- `tyxter logs tail` pages through new webhook logs. (#8)
- `tyxter tour` waits for the simulated webhook and honors rate limits and
  polling delays.
- Malformed webhook signatures are rejected without throwing.
- The tour demo receiver stays up on malformed signatures and non-JSON bodies.

[Unreleased]: https://github.com/tyxter/tyxter-cli/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/tyxter/tyxter-cli/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/tyxter/tyxter-cli/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/tyxter/tyxter-cli/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/tyxter/tyxter-cli/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tyxter/tyxter-cli/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/tyxter/tyxter-cli/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/tyxter/tyxter-cli/compare/v0.1.0-alpha.2...v0.1.0
