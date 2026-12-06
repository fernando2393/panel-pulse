# Changelog

All notable changes to Panel Pulse are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1]

### Changed

- The network speed in the top bar now shows full units (`B/s`, `KB/s`, `MB/s`, `GB/s`) instead of a single letter.

## [1.0.0]

First release.

### Added

- Processor, memory, graphics card, network and temperature stats in the top bar and in the dropdown, with the stats shown in the bar chosen from the dropdown.
- Per-thread processor usage chart, load, and processor temperature.
- Processor package power draw from Intel RAPL, after running the setup script.
- Hard drive temperatures (drivetemp). Idle drives are not polled, so they can spin down.
- Motherboard temperatures on Nuvoton chips (nct6775), after running the setup script.
- Graphics card usage, temperature, memory and power for NVIDIA (via `nvidia-smi`) and AMD (via `amdgpu` sysfs).
- Light and dark shell themes.
- `setup/enable-sensors.sh`, a root-only setup script for the readings that need root access. It has `--undo` and `--try-board` options.
