#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# SPDX-FileCopyrightText: 2026 Fernando García Sanz

# One-time setup for Panel Pulse's root-gated readings. Run with sudo.
#   enable-sensors.sh                 processor power draw + hard drive and motherboard temperatures
#   enable-sensors.sh --undo          remove both
#   enable-sensors.sh --try-board     load motherboard sensor drivers until reboot, print readings
# Machines without Intel RAPL (ARM, most VMs) skip the power part. Kernel modules
# that cannot be loaded here are skipped, not treated as errors.
set -eu
RULE=/etc/udev/rules.d/90-panel-pulse-rapl.rules
MODS=/etc/modules-load.d/panel-pulse.conf
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }

case "${1:-}" in
--undo)
    rm -f "$RULE" "$MODS"
    udevadm control --reload
    for f in /sys/class/powercap/intel-rapl:*/energy_uj; do
        [ -e "$f" ] || continue
        chgrp root "$f" || true
        chmod 0400 "$f" || true
    done
    for m in drivetemp nct6775; do
        modprobe -r "$m" 2>/dev/null || echo "$m: not unloaded (absent or in use)"
    done
    echo "Removed."
    ;;
--try-board)
    for m in asus-ec-sensors nct6775; do
        modprobe "$m" && echo "loaded $m" || echo "$m: not usable here"
    done
    for h in /sys/class/hwmon/hwmon*; do
        [ -e "$h" ] || continue
        echo "== $(cat "$h/name" 2>/dev/null || echo '?')"
        for t in "$h"/temp*_input; do
            [ -e "$t" ] || continue
            echo "  $(cat "${t%_input}_label" 2>/dev/null || basename "$t") $(cat "$t" 2>/dev/null || echo '?')"
        done
    done
    ;;
"")
    user=${SUDO_USER:?run through sudo from your own account}
    group=$(id -gn "$user")
    rapl=
    for d in /sys/class/powercap/intel-rapl:*; do
        if [ -e "$d" ]; then
            rapl=1
            break
        fi
    done
    if [ -n "$rapl" ]; then
        # Let this group read the processor package energy counter (root-only by default
        # because fine-grained power readings can leak secrets to local programs).
        cat > "$RULE" <<EOF
ACTION=="add", SUBSYSTEM=="powercap", KERNEL=="intel-rapl:[0-9]", RUN+="/usr/bin/chgrp $group /sys%p/energy_uj", RUN+="/usr/bin/chmod 0440 /sys%p/energy_uj"
EOF
        udevadm control --reload
        udevadm trigger --action=add --subsystem-match=powercap
        udevadm settle
    else
        echo "No Intel RAPL power interface here (ARM or virtual machine?): skipping processor power."
    fi
    # Hard drive (drivetemp) and motherboard (nct6775, Nuvoton chips) temperatures.
    # Only the modules that load are remembered for the next boot.
    loaded=
    for m in drivetemp nct6775; do
        if modprobe "$m"; then
            loaded="$loaded$m
"
        else
            echo "$m: could not load here, skipping"
        fi
    done
    if [ -n "$loaded" ]; then
        printf '%s' "$loaded" > "$MODS"
    else
        rm -f "$MODS"
    fi
    if [ -n "$rapl" ]; then
        ls -l "$d/energy_uj" || echo "processor power: cannot read $d/energy_uj"
    fi
    grep -l drivetemp /sys/class/hwmon/*/name || echo "drivetemp found no drive"
    echo "Done. Log out and back in so Panel Pulse picks up the changes."
    ;;
*)
    echo "unknown option: $1" >&2; exit 1
    ;;
esac
