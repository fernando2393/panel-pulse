# Panel Pulse

A GNOME Shell extension that shows compact system stats in the top bar, with a detailed dropdown.

## What it shows

- **Processor:** usage (total and per thread) and temperature; package power draw when available.
- **Memory:** used memory.
- **Graphics card:** usage, temperature and power for NVIDIA and AMD cards.
- **Network:** traffic on the card that carries the default route.
- **Temperatures:** processor, graphics card, hard drives, motherboard and network card, where the hardware exposes them.

Light and dark shell themes are both supported. Open the dropdown and use "Choose what shows in the top bar" to pick which stats appear in the bar.

## Install

### From the release zip

1. Download `panel-pulse@fernando.shell-extension.zip` from the [Releases](https://github.com/fernando2393/panel-pulse/releases) page.
2. Install it:

   ```sh
   gnome-extensions install --force panel-pulse@fernando.shell-extension.zip
   ```

3. Log out and back in.
4. Enable the extension:

   ```sh
   gnome-extensions enable panel-pulse@fernando
   ```

### From source

Building needs the `zip` and `glib-compile-schemas` commands.

```sh
git clone https://github.com/fernando2393/panel-pulse.git
cd panel-pulse
sh scripts/pack.sh
```

This writes `dist/panel-pulse@fernando.shell-extension.zip`. Install it the same way as the release zip above, then log out and back in and enable the extension.

## Optional: root-only sensors

Some readings need root access by default. The setup script makes them available to your user account. Run it from the installed extension folder, at `~/.local/share/gnome-shell/extensions/panel-pulse@fernando/setup/enable-sensors.sh`:

```sh
cd ~/.local/share/gnome-shell/extensions/panel-pulse@fernando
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

- **Processor:** usage from `/proc`; temperatures from hwmon (for example `k10temp`, `coretemp`).
- **Graphics card:**
  - NVIDIA: usage, temperature, memory and power via `nvidia-smi`, which must be installed.
  - AMD: usage, temperature, memory and power from the `amdgpu` sysfs interface. Not yet tested on real hardware.
  - Intel: graphics usage is not supported.
- **Processor power:** from RAPL, after running the setup script.
- **Motherboard temperature:** on Nuvoton chips via `nct6775`, after running the setup script.
- **Drives:** hard drives are not polled while they are not in use, so they can spin down. Their temperature shows as "not in use" until they are in use.
- **Network:** the card that carries the default route is shown; virtual tunnels such as VPNs are not counted twice.

Anything that is unavailable on your hardware is either hidden or shown as `--`.

## Tested on

- GNOME Shell 50 on Ubuntu 26.04, with an AMD Ryzen 7 5800X and an NVIDIA RTX 3070.
- Other GNOME Shell versions are not declared as supported yet (`metadata.json` lists 50 only). If you try 46 to 49, report how it goes and the list can grow.
- AMD graphics and Intel processors are untested.

If you run Panel Pulse on other hardware or GNOME versions, please report what works with the [hardware report](https://github.com/fernando2393/panel-pulse/issues/new?template=hardware_report.yml) template.

## Privacy

Panel Pulse reads everything locally from `/proc`, `/sys` and, for NVIDIA cards, `nvidia-smi`. Nothing is sent anywhere, and the extension makes no network access.

## Troubleshooting

- **The extension does not appear after install:** log out and back in, then run `gnome-extensions enable panel-pulse@fernando`.
- **A reading is missing:** run the setup script (see above), or open a [hardware report](https://github.com/fernando2393/panel-pulse/issues/new?template=hardware_report.yml) so the missing reading can be looked at.
- **Logs:** run `journalctl --user -b | grep -i "panel pulse"` to see the messages from the current session.

## Development

Run the tests from the repository root:

```sh
gjs -m tests/naming-test.js
gjs -m tests/sensors-test.js
gjs -m tests/layout-test.js
```

Build the extension zip with `sh scripts/pack.sh`. See [CONTRIBUTING.md](CONTRIBUTING.md) for code style and how to send changes.

## License

Panel Pulse is free software licensed under the GNU General Public License, version 3 or later (GPL-3.0-or-later). See [LICENSE](LICENSE).
