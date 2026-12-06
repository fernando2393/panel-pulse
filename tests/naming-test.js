// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';
import {
    KINDS, activeNetReadings, classify, defaultRouteIface, listedReadings, nameSensors, probeHwmon,
} from '../naming.js';

let failures = 0;

function check(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        print(`PASS ${name}`);
    } else {
        failures++;
        print(`FAIL ${name}\n  expected: ${e}\n  actual:   ${a}`);
    }
}

const facts = (o = {}) => ({
    rawName: o.driver ?? '', driver: '', devicePath: null, pciClass: null,
    netType: null, thermalType: null, model: null, ...o,
});
const sensor = (dev, n, label, f) =>
    ({path: `/sys/class/hwmon/${dev}/temp${n}_input`, label, facts: f});
const names = out => out.map(o => o.name);

// classify
check('classify k10temp', classify(facts({driver: 'k10temp'})), 'cpu');
check('classify thermalType iwlwifi_1',
    classify(facts({driver: 'foo', thermalType: 'iwlwifi_1'})), 'wifi');
check('classify unknown + ethernet netType',
    classify(facts({driver: 'foo_phy0', netType: 'ethernet'})), 'ethernet');
check('classify unknown + gpu pci',
    classify(facts({driver: 'foo', pciClass: '0x030000'})), 'gpu');
check('classify unknown + nvme path',
    classify(facts({driver: 'foo', devicePath: '/sys/devices/x/nvme/nvme3'})), 'storage');
check('classify unknown nothing', classify(facts({driver: 'foo'})), 'other');
check('classify aquacomputer is cooler', classify(facts({driver: 'aquacomputer'})), 'cooler');

// This machine's set
{
    const k = facts({driver: 'k10temp', devicePath: '/d/k'});
    const n = facts({driver: 'nvme', devicePath: '/d/nvme/nvme0', model: 'X'});
    const e = facts({driver: 'r8169', rawName: 'r8169_0_400:00', devicePath: '/d/e',
        pciClass: '0x020000', netType: 'ethernet'});
    const w = facts({driver: 'iwlwifi', rawName: 'iwlwifi_1', devicePath: '/d/w',
        thermalType: 'iwlwifi_1'});
    const out = nameSensors([
        sensor('hwmon4', 1, 'Composite', n),
        sensor('hwmon5', 1, null, w),
        sensor('hwmon3', 1, null, e),
        sensor('hwmon1', 1, 'Tctl', k),
        sensor('hwmon1', 3, 'Tccd1', k),
    ]);
    check('this machine names', names(out),
        ['Processor', 'Processor cores 1', 'SSD', 'Ethernet card', 'Wi-Fi card']);
    check('this machine primaries', out.map(o => o.primary),
        [true, false, true, true, true]);
}

// Fallbacks
check('unknown + netType ethernet',
    names(nameSensors([sensor('h1', 1, null,
        facts({driver: 'foo', rawName: 'foo_phy0', devicePath: '/d/a', netType: 'ethernet'}))])),
    ['Ethernet card']);
check('unknown + gpu pci',
    names(nameSensors([sensor('h1', 1, null,
        facts({driver: 'foo', devicePath: '/d/a', pciClass: '0x030000'}))])),
    ['Graphics card']);
check('unknown no facts',
    names(nameSensors([sensor('h1', 1, null, facts({driver: 'foo', rawName: 'foo'}))])),
    ['Other (foo)']);

// Tdie / Tctl
check('k10temp Tdie+Tctl',
    names(nameSensors([
        sensor('h1', 1, 'Tctl', facts({driver: 'k10temp', devicePath: '/d/a'})),
        sensor('h1', 2, 'Tdie', facts({driver: 'k10temp', devicePath: '/d/a'})),
    ])),
    ['Processor', 'Processor control']);

// Intel coretemp
{
    const f = facts({driver: 'coretemp', devicePath: '/d/c'});
    const out = nameSensors([
        sensor('h1', 1, 'Package id 0', f),
        ...[0, 1, 2, 3].map(i => sensor('h1', i + 2, `Core ${i}`, f)),
    ]);
    check('coretemp names', names(out),
        ['Processor', ...Array(4).fill('Processor cores (hottest)')]);
    check('coretemp primary', out.map(o => o.primary), [true, false, false, false, false]);
    check('coretemp groups', out.map(o => o.group),
        [null, ...Array(4).fill('/d/c#cores')]);
}

// Two nvme
{
    const a = facts({driver: 'nvme', devicePath: '/d/nvme/nvme0', model: 'Samsung 990 PRO'});
    const b = facts({driver: 'nvme', devicePath: '/d/nvme/nvme1', model: 'WD Black SN850X'});
    check('two nvme different models',
        names(nameSensors([sensor('h1', 1, 'Composite', a), sensor('h2', 1, 'Composite', b)])),
        ['SSD (Samsung 990 PRO)', 'SSD (WD Black SN850X)']);
    const c = {...b, model: null};
    check('two nvme missing model',
        names(nameSensors([sensor('h2', 1, 'Composite', c), sensor('h1', 1, 'Composite', a)])),
        ['SSD 1', 'SSD 2']);
    const d = {...b, model: a.model};
    check('two nvme same model',
        names(nameSensors([sensor('h1', 1, 'Composite', a), sensor('h2', 1, 'Composite', d)])),
        ['SSD 1', 'SSD 2']);
    check('nvme sensors',
        names(nameSensors([
            sensor('h1', 2, 'Sensor 1', a),
            sensor('h1', 1, 'Composite', a),
            sensor('h1', 3, 'Sensor 2', a),
        ])),
        ['SSD', 'SSD sensor 1', 'SSD sensor 2']);
}

// amdgpu
{
    const f = facts({driver: 'amdgpu', devicePath: '/d/g'});
    check('amdgpu',
        names(nameSensors([
            sensor('h1', 1, 'edge', f), sensor('h1', 2, 'junction', f), sensor('h1', 3, 'mem', f),
        ])),
        ['Graphics card', 'Graphics card hotspot', 'Graphics card memory']);
}

// Fallback primary and generic labels
check('first sensor becomes primary',
    nameSensors([
        sensor('h1', 1, 'Foo', facts({driver: 'acpitz', devicePath: '/d/z'})),
        sensor('h1', 2, 'Bar', facts({driver: 'acpitz', devicePath: '/d/z'})),
    ]).map(o => [o.name, o.primary]),
    [['Motherboard Foo', true], ['Motherboard Bar', false]]);

// Sorting follows KINDS
{
    const mk = (drv, extra = {}) => facts({driver: drv, devicePath: `/d/${drv}`, ...extra});
    const out = nameSensors([
        sensor('a', 1, null, mk('iwlwifi')),
        sensor('b', 1, null, mk('foo')),
        sensor('c', 1, null, mk('nvme')),
        sensor('d', 1, null, mk('amdgpu')),
        sensor('e', 1, null, mk('k10temp')),
    ]);
    check('sorted by KINDS', out.map(o => o.kind),
        ['cpu', 'gpu', 'storage', 'wifi', 'other']);
    check('KINDS ids', KINDS.map(k => k.id).join(),
        'cpu,gpu,memory,storage,motherboard,cooler,ethernet,wifi,battery,other');
}

// default route
{
    const route = (i, dest, metric, mask) => `${i}\t${dest}\t0\t0003\t0\t0\t${metric}\t${mask}\t0\t0\t0`;
    const text = ['header', route('tun0', '00000000', 50, '00000000'),
        route('wlan0', '00000000', 600, '00000000'), route('eth0', '00000000', 100, '00000000'),
        route('eth1', '0001A8C0', 1, '00FFFFFF')].join('\n');
    check('default route skips tunnels, takes lowest metric',
        defaultRouteIface(text, n => n !== 'tun0'), 'eth0');
    check('default route offline', defaultRouteIface('header\n', () => true), null);
}

// what the list shows
{
    const r = (name, kind, value, primary = true, iface = null) => ({name, kind, value, primary, iface});
    const all = [r('cpu', 'cpu', 40), r('ccd', 'cpu', 38, false), r('ssd', 'storage', 36),
        r('eth', 'ethernet', 33, true, 'eth0'), r('wifi', 'wifi', 34)];
    const wifi = {iface: 'wlan0', kind: 'wifi'};
    check('list on wifi (sensor without iface)',
        listedReadings(all, wifi, 75).map(x => x.name), ['cpu', 'ssd', 'wifi']);
    check('list on ethernet',
        listedReadings(all, {iface: 'eth0', kind: 'ethernet'}, 75).map(x => x.name), ['cpu', 'ssd', 'eth']);
    check('list offline', listedReadings(all, null, 75).map(x => x.name), ['cpu', 'ssd']);
    check('hot hidden sensors appear',
        listedReadings([r('ccd', 'cpu', 80, false), r('eth', 'ethernet', 75, true, 'eth0')], wifi, 75)
            .map(x => x.name), ['ccd', 'eth']);
    check('other card of same kind is not used',
        activeNetReadings(all, {iface: 'eth9', kind: 'ethernet'}), []);
}

// probe on a nonexistent dir never throws
check('probe missing dir', probeHwmon('/nonexistent/hwmon9').devicePath, null);

if (ARGV.includes('--live')) {
    print('\n--- live /sys/class/hwmon ---');
    const base = '/sys/class/hwmon';
    const en = Gio.File.new_for_path(base).enumerate_children(
        'standard::name', Gio.FileQueryInfoFlags.NONE, null);
    const dirs = [];
    let info;
    while ((info = en.next_file(null)))
        dirs.push(`${base}/${info.get_name()}`);
    dirs.sort();
    const sensors = [];
    const raw = new Map();
    for (const dir of dirs) {
        const f = probeHwmon(dir);
        const d = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const nums = [];
        while ((info = d.next_file(null))) {
            const m = /^temp(\d+)_input$/.exec(info.get_name());
            if (m)
                nums.push(Number(m[1]));
        }
        nums.sort((a, b) => a - b);
        for (const n of nums) {
            const lp = `${dir}/temp${n}_label`;
            let label = null;
            try {
                const [ok, bytes] = GLib.file_get_contents(lp);
                if (ok)
                    label = new TextDecoder().decode(bytes).trim() || null;
            } catch (e) {
                // no label
            }
            const path = `${dir}/temp${n}_input`;
            sensors.push({path, label, facts: f});
            raw.set(path, `${f.rawName}${label ? ` / ${label}` : ''}`);
        }
    }
    for (const o of nameSensors(sensors)) {
        const flag = o.primary ? '*' : ' ';
        print(`${flag} ${o.name.padEnd(32)} <- ${raw.get(o.path)}${o.group ? `  [group ${o.group}]` : ''}`);
    }
}

if (failures > 0) {
    print(`\n${failures} FAILED`);
    System.exit(1);
}
print('\nAll tests passed');
