// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

// Plain-language, hardware-agnostic naming for hwmon temperature sensors.
// Only depends on GLib and Gio so it can run under plain `gjs -m`.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const decoder = new TextDecoder();

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch (e) {
        return null;
    }
}

const readTrim = path => {
    const t = readText(path);
    return t === null ? null : t.trim();
};

const exists = path => GLib.file_test(path, GLib.FileTest.EXISTS);

function listDir(path) {
    const names = [];
    try {
        const en = Gio.File.new_for_path(path).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)))
            names.push(info.get_name());
        en.close(null);
    } catch (e) {
        // missing or unreadable directory
    }
    return names.sort();
}

// Resolve every symlink component of an absolute path. null if it fails.
function realPath(path) {
    try {
        let pending = path.split('/').filter(p => p !== '').reverse();
        let resolved = '/';
        let links = 0;
        while (pending.length) {
            const part = pending.pop();
            if (part === '.')
                continue;
            if (part === '..') {
                resolved = GLib.path_get_dirname(resolved);
                continue;
            }
            const next = GLib.build_filenamev([resolved, part]);
            let target = null;
            try {
                target = GLib.file_read_link(next);
            } catch (e) {
                // not a symlink
            }
            if (target === null) {
                resolved = next;
                continue;
            }
            if (++links > 40)
                return null;
            if (GLib.path_is_absolute(target))
                resolved = '/';
            pending.push(...target.split('/').filter(p => p !== '').reverse());
        }
        return exists(resolved) ? resolved : null;
    } catch (e) {
        return null;
    }
}

const PCI_ADDR = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;
const SUFFIX = /[_-]\d[\w:.-]*$/;

const stripSuffix = name => name.replace(SUFFIX, '');

function findNetIface(devicePath, pciAncestor) {
    const attached = (() => {
        try {
            return GLib.file_read_link(`${devicePath}/attached_dev`);
        } catch (e) {
            return null;
        }
    })();
    if (attached)
        return GLib.path_get_basename(attached);
    for (const base of [devicePath, pciAncestor]) {
        if (!base)
            continue;
        const first = listDir(`${base}/net`)[0];
        if (first)
            return first;
    }
    return null;
}

export function probeHwmon(dir) {
    const facts = {
        rawName: '',
        driver: '',
        devicePath: null,
        pciClass: null,
        netType: null,
        iface: null,
        thermalType: null,
        model: null,
        disk: null,   // block device name, spinning disks only
    };
    try {
        facts.rawName = readTrim(`${dir}/name`) || '';
        facts.driver = facts.rawName.replace(SUFFIX, '');
        facts.devicePath = realPath(`${dir}/device`);
        const dev = facts.devicePath;
        if (!dev)
            return facts;

        let pciAncestor = null;
        for (let p = dev; p && p !== '/'; p = GLib.path_get_dirname(p)) {
            if (PCI_ADDR.test(GLib.path_get_basename(p)) && exists(`${p}/class`)) {
                pciAncestor = p;
                facts.pciClass = readTrim(`${p}/class`);
                break;
            }
        }

        const iface = findNetIface(dev, pciAncestor);
        if (iface) {
            facts.iface = iface;
            const n = `/sys/class/net/${iface}`;
            facts.netType = exists(`${n}/wireless`) || exists(`${n}/phy80211`)
                ? 'wifi' : 'ethernet';
        }

        if (/^thermal_zone\d+$/.test(GLib.path_get_basename(dev)))
            facts.thermalType = readTrim(`${dev}/type`);

        if (facts.driver === 'drivetemp') {
            const block = listDir(`${dev}/block`)[0];
            if (block && readTrim(`/sys/block/${block}/queue/rotational`) === '1')
                facts.disk = block;
        }

        if (facts.driver === 'nvme' || facts.driver === 'drivetemp') {
            const m = readTrim(`${dev}/model`);
            if (m)
                facts.model = m.replace(/\s+/g, ' ');
        }
    } catch (e) {
        // return whatever was gathered
    }
    return facts;
}

export const KINDS = [
    {id: 'cpu', title: 'Processor'},
    {id: 'gpu', title: 'Graphics card'},
    {id: 'memory', title: 'Memory (RAM)'},
    {id: 'storage', title: 'Drive'},
    {id: 'motherboard', title: 'Motherboard'},
    {id: 'cooler', title: 'Liquid cooler'},
    {id: 'ethernet', title: 'Ethernet card'},
    {id: 'wifi', title: 'Wi-Fi card'},
    {id: 'battery', title: 'Battery'},
    {id: 'other', title: 'Other'},
];

// Strings match exactly, regexes by test.
const DRIVER_TABLE = [
    ['cpu', ['k10temp', 'zenpower', 'coretemp', 'x86_pkg_temp', 'cpu_thermal',
        'cpu-thermal', 'via_cputemp', 'k8temp', 'fam15h_power']],
    ['gpu', ['amdgpu', 'radeon', 'nouveau', 'i915', 'xe', 'nvidia']],
    ['storage', ['nvme', 'drivetemp', 'sata', 'ata']],
    ['memory', ['spd5118', 'jc42', 'ee1004']],
    ['cooler', [/^kraken/, /^nzxt/, /^corsair/, /^aquacomputer/, /^d5next/]],
    ['motherboard', ['acpitz', /^pch_/, /^nct\d/, /^it8\d/, /^asus/, 'gigabyte_wmi',
        'dell_smm', 'thinkpad', /^w83/, /^f71/, /^sch5/, /^lm\d/]],
    ['ethernet', ['r8169', 'r8125', 'igc', 'igb', 'e1000e', 'ixgbe', 'ice',
        'atlantic', 'tg3', 'bnxt_en', 'mlx5', /^aq/]],
    ['wifi', ['iwlwifi', /^ath\d+k/, /^mt7\d/, 'mt76', /^rtw\d/, 'brcmfmac']],
    ['battery', [/^BAT/i, /battery/i]],
];

function tableLookup(name) {
    if (!name)
        return null;
    for (const [kind, pats] of DRIVER_TABLE) {
        for (const p of pats) {
            if (typeof p === 'string' ? p === name : p.test(name))
                return kind;
        }
    }
    return null;
}

export function classify(facts) {
    const f = facts || {};
    const byDriver = tableLookup(f.driver);
    if (byDriver)
        return byDriver;
    const byThermal = f.thermalType ? tableLookup(stripSuffix(f.thermalType)) : null;
    if (byThermal)
        return byThermal;

    if (f.netType === 'wifi')
        return 'wifi';
    if (f.netType === 'ethernet')
        return 'ethernet';

    const c = f.pciClass || '';
    if (c.startsWith('0x03'))
        return 'gpu';
    if (['0x0108', '0x0106', '0x0101', '0x0107'].some(p => c.startsWith(p)))
        return 'storage';
    if (c.startsWith('0x0280'))
        return 'wifi';
    if (c.startsWith('0x02'))
        return 'ethernet';

    if (f.devicePath && f.devicePath.includes('/nvme/'))
        return 'storage';
    return 'other';
}

const deviceKey = s => s.facts.devicePath ?? s.path.replace(/\/[^/]*$/, '');

// Returns {detail, primary, group} for each sensor of a single device.
function labelDevice(kind, driver, sensors) {
    const labels = sensors.map(s => s.label || '');
    const hasTdie = labels.includes('Tdie');
    const packages = labels.filter(l => /^Package id \d+$/.test(l)).length;

    return sensors.map((s, i) => {
        const label = labels[i];
        const r = {detail: label || null, primary: false, group: null};
        let m;
        if (kind === 'cpu' && (driver === 'k10temp' || driver === 'zenpower')) {
            if (label === 'Tdie') {
                r.detail = null;
                r.primary = true;
            } else if (label === 'Tctl') {
                if (hasTdie) {
                    r.detail = 'control';
                } else {
                    r.detail = null;
                    r.primary = true;
                }
            } else if ((m = /^Tccd(\d+)$/.exec(label))) {
                r.detail = `cores ${m[1]}`;
            }
        } else if (kind === 'cpu' && driver === 'coretemp') {
            if ((m = /^Package id (\d+)$/.exec(label))) {
                if (packages > 1) {
                    r.detail = `package ${m[1]}`;
                    r.primary = m[1] === '0';
                } else {
                    r.detail = null;
                    r.primary = true;
                }
            } else if (/^Core \d+$/.test(label)) {
                r.detail = 'cores (hottest)';
                r.group = `${deviceKey(s)}#cores`;
            }
        } else if (kind === 'gpu' && driver === 'amdgpu') {
            if (label === 'edge') {
                r.detail = null;
                r.primary = true;
            } else if (label === 'junction') {
                r.detail = 'hotspot';
            } else if (label === 'mem') {
                r.detail = 'memory';
            }
        } else if (kind === 'storage' && driver === 'nvme') {
            if (label === 'Composite') {
                r.detail = null;
                r.primary = true;
            } else if ((m = /^Sensor (\d+)$/.exec(label))) {
                r.detail = `sensor ${m[1]}`;
            }
        }
        return r;
    });
}

// Nuvoton board chips expose many inputs that are unconnected, empty or repeat
// the processor. Where there is a SYSTIN (the board's own sensor), keep only it.
function usefulSensors(sensors) {
    const isNct = s => /^nct\d/.test(s.facts?.driver ?? '');
    const withSystin = new Set(sensors.filter(s => isNct(s) && s.label === 'SYSTIN').map(deviceKey));
    return sensors
        .filter(s => !withSystin.has(deviceKey(s)) || s.label === 'SYSTIN')
        .map(s => (withSystin.has(deviceKey(s)) ? {...s, label: null} : s));
}

export function nameSensors(allSensors) {
    const sensors = usefulSensors(allSensors);
    // Group sensors per device, keeping input order.
    const devices = new Map();
    for (const s of sensors) {
        const key = deviceKey(s);
        if (!devices.has(key))
            devices.set(key, {key, sensors: [], facts: s.facts || {}});
        devices.get(key).sensors.push(s);
    }

    for (const d of devices.values()) {
        const f = d.facts;
        d.kind = classify(f);
        if (d.kind === 'other')
            d.title = `Other (${f.driver || f.rawName || 'sensor'})`;
        else if (d.kind === 'storage' && f.disk)
            d.title = 'Hard drive';
        else if (d.kind === 'storage' && ['nvme', 'drivetemp'].includes(f.driver))
            d.title = 'SSD';
        else
            d.title = KINDS.find(k => k.id === d.kind).title;
    }

    // Disambiguate devices sharing a title.
    const byTitle = new Map();
    for (const d of devices.values()) {
        if (!byTitle.has(d.title))
            byTitle.set(d.title, []);
        byTitle.get(d.title).push(d);
    }
    for (const [title, list] of byTitle) {
        if (list.length < 2)
            continue;
        const models = list.map(d => d.facts.model);
        if (models.every(m => m) && new Set(models).size === models.length) {
            for (const d of list)
                d.title = `${title} (${d.facts.model.slice(0, 24)})`;
        } else {
            list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
            list.forEach((d, i) => {
                d.title = `${title} ${i + 1}`;
            });
        }
    }

    const out = [];
    for (const d of devices.values()) {
        const parts = labelDevice(d.kind, d.facts.driver, d.sensors);
        if (!parts.some(p => p.primary))
            parts[0].primary = true;
        d.sensors.forEach((s, i) => {
            const p = parts[i];
            out.push({
                path: s.path,
                kind: d.kind,
                name: p.detail ? `${d.title} ${p.detail}` : d.title,
                primary: p.primary,
                group: p.group,
                iface: d.facts.iface ?? null,
                disk: d.facts.disk ?? null,
                _title: d.title,
                _order: out.length,
            });
        });
    }

    const kindIdx = id => KINDS.findIndex(k => k.id === id);
    out.sort((a, b) =>
        kindIdx(a.kind) - kindIdx(b.kind) ||
        (a._title < b._title ? -1 : a._title > b._title ? 1 : 0) ||
        (b.primary - a.primary) ||
        a._order - b._order);
    return out.map(({path, kind, name, primary, group, iface, disk}) =>
        ({path, kind, name, primary, group, iface, disk}));
}

const NET_KINDS = ['ethernet', 'wifi'];

// Interface of the default route in /proc/net/route text: lowest metric among
// those isPhysical accepts (so a VPN tunnel never wins). null when offline.
export function defaultRouteIface(text, isPhysical) {
    let best = null;
    for (const line of (text || '').split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000' || !isPhysical(f[0]))
            continue;
        const metric = Number(f[6]);
        if (!best || metric < best.metric)
            best = {name: f[0], metric};
    }
    return best?.name ?? null;
}

// Readings of the network card in use. active is {iface, kind} or null. Some
// drivers don't say which interface they belong to; those match by kind.
export function activeNetReadings(readings, active) {
    if (!active)
        return [];
    const exact = readings.filter(r => NET_KINDS.includes(r.kind) && r.iface === active.iface);
    return exact.length ? exact : readings.filter(r => r.kind === active.kind && !r.iface);
}

// What the temperature list shows: each device's main sensor, only the network
// card in use, and anything else once it reaches hotAt.
export function listedReadings(readings, active, hotAt) {
    const net = new Set(activeNetReadings(readings, active));
    return readings.filter(r => r.value >= hotAt ||
        (r.primary && (!NET_KINDS.includes(r.kind) || net.has(r))));
}
