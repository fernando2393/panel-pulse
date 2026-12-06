# Contributing to Panel Pulse

Thanks for helping. Panel Pulse is GPL-3.0-or-later; by contributing you agree that your changes are released under the same license.

## Running the tests

From the repository root:

```sh
gjs -m tests/naming-test.js
gjs -m tests/sensors-test.js
gjs -m tests/layout-test.js
```

The tests use GJS and need no running GNOME session. CI runs them on every push and pull request.

## Building

```sh
sh scripts/pack.sh
```

This writes `dist/panel-pulse@fernando.shell-extension.zip`. It needs the `zip` and `glib-compile-schemas` commands.

## Code style

- 4 spaces for indentation, ES modules (`import` / `export`).
- Keep hardware detection dynamic. Never hardcode machine-specific paths, device names or sensor names. Find devices through `/sys` and `/proc` at runtime, as the existing code does.
- If a value cannot be read, hide it or show it as `--`. Do not show a made-up or stale number.
- Keep changes small and focused: one fix or feature per pull request, with a clear description of what changed and how you tested it.

## Reporting hardware

If a reading works or fails on your machine, open a [hardware report](https://github.com/fernando2393/panel-pulse/issues/new?template=hardware_report.yml). Bug reports go in the [bug report](https://github.com/fernando2393/panel-pulse/issues/new?template=bug_report.yml) form.
