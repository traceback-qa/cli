# Changelog

All notable changes to `@tracebackai/cli` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `traceback tests run <tests...>` runs tests without prompts and exits with the result, for CI.
- `TRACEBACK_API_KEY` and `TRACEBACK_WORKSPACE_ID` sign in without a browser.

### Fixed

- `npm install -g @tracebackai/cli` works. 1.0.2 listed `link:` dependencies, which npm cannot install.
- The CLI talks to `api.traceback.cc`. It pointed at `localhost` (1.0.2) or at a domain Traceback does not own.
- `traceback runs` and the MCP tool `get_run_results` show real runs and verdicts; they read an empty list.
- `traceback project` uses the routes that exist, and `delete` asks before deleting.
- Tests older than the newest 20 can be picked.
- A repository's `.env` can no longer send your saved key to another server or choose the browser that
  is run. It may set only the `TRACEBACK_` key, workspace, environment, telemetry and API address.

## [1.0.2] - 2026-09-18

### Added

- MCP server command (`traceback mcp`) for AI agent integrations (Claude Code, Cursor, Codex).
- Interactive mobile verification support (`traceback mobile verify`) with local Appium relay.
- Device picker for Android emulators and iOS simulators.
- Interactive live streaming for cloud-based browser and mobile test executions.
- Shell completion generator for bash, zsh, fish, and powershell (`traceback completion`).
- Diagnostics and system health check (`traceback doctor`).
- Automated configuration management (`traceback config`).

### Changed

- Improved error formatting and debug output logs.
- Optimized bundle size and ESM/CJS dual-build output with `tsup`.

## [1.0.0] - 2026-09-01

### Added

- Initial production release of Traceback CLI.
- Browser-based authentication flow (`traceback login`).
- Workspace and project navigation commands (`traceback workspaces`, `traceback project`).
- Interactive test execution and results viewer (`traceback tests`).
