# Panel Pulse

A GNOME Shell extension that shows compact system stats in the top bar: processor, memory, graphics, network and temperatures, with a detailed dropdown.

## Requirements

GNOME Shell 46, 47, 48, 49 or 50 (from `metadata.json`). The current version has been tried on 50.

## Install

```sh
git clone <this repository> ~/.local/share/gnome-shell/extensions/panel-pulse@fernando
cd ~/.local/share/gnome-shell/extensions/panel-pulse@fernando
glib-compile-schemas schemas
```

Log out and back in, then enable the extension:

```sh
gnome-extensions enable panel-pulse@fernando
```

## Optional: root-only sensors

Some readings need root access by default. The setup script makes them available to your user account:

```sh
sudo ./setup/enable-sensors.sh
```

It does three things:

- **Processor power draw (RAPL):** lets your group read the CPU package energy counter. This is root-only by default because fine-grained power readings can leak secrets to local programs. Enabling it gives every program running as your user that same access.
- **Hard drive temperatures:** loads `drivetemp`.
- **Motherboard temperatures:** loads `nct6775`.

Modules that cannot load on your hardware are skipped. Loaded modules are listed in `/etc/modules-load.d/panel-pulse.conf` so they load at boot.

Options:

- `--undo` removes the udev rule and the module list, restores the energy counter to root-only, and unloads the modules if possible.
- `--try-board` loads the motherboard sensor drivers (`asus-ec-sensors`, `nct6775`) until reboot and prints the readings they expose, so you can check them before enabling anything.

## Hardware support

Devices are detected at runtime; nothing is configured per machine.

- **Processor:** usage and load from `/proc`; temperatures from hwmon (for example `k10temp`, `coretemp`).
- **Graphics card:**
  - NVIDIA: usage, temperature, memory and power via `nvidia-smi`, which must be installed.
  - AMD: usage, temperature, memory and power from the `amdgpu` sysfs interface. Only tested against simulated data so far.
  - Intel: graphics usage is not supported.
- **Processor power:** from RAPL, after running the setup script.
- **Motherboard temperature:** on Nuvoton chips via `nct6775`, after running the setup script.
- **Drives:** hard drives are not polled while idle, so they can spin down. Their temperature shows as "idle" until they are in use.
- **Network:** the card that carries the default route is shown; virtual tunnels such as VPNs are not counted twice.

Anything that is unavailable on your hardware is either hidden or shown as `--`.

## Tests

```sh
gjs -m tests/naming-test.js
gjs -m tests/sensors-test.js
gjs -m tests/layout-test.js
```
