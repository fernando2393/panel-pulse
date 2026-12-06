// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

import System from 'system';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {nameSensors} from '../naming.js';
import {DiskGate, GpuSampler, cleanCpuName, readCpuName, watts} from '../sensors.js';

let failures = 0;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    failures += ok ? 0 : 1;
    print(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(actual)}`}`);
}

check('watts', watts(1e6, 71e6, 2, 1e12), 35);
check('watts across counter wrap', watts(90e6, 10e6, 1, 100e6), 20);

const g = new DiskGate();
let reads = 0;
const read = () => 30 + reads++;
check('idle at start', g.sample(0, 5, read), null);
check('read on I/O', g.sample(2, 6, read), 30);
check('cached within a minute', g.sample(30, 7, read), 30);
check('re-read after a minute', g.sample(62, 8, read), 31);
check('idle after quiet period', g.sample(200, 8, read), null);
check('no reads while idle', [g.sample(1000, 8, read), reads], [null, 2]);

const disk = (d, o) => ({path: `/h/${d}/temp1_input`, label: null,
    facts: {driver: 'drivetemp', devicePath: `/d/${d}`, ...o}});
check('hard drive naming', nameSensors([disk('a', {disk: 'sda'}), disk('b', {})]).map(s => [s.name, s.disk]),
    [['Hard drive', 'sda'], ['SSD', null]]);

const nct = (n, label) => ({path: `/h/n/temp${n}_input`, label,
    facts: {driver: 'nct6798', devicePath: '/d/n'}});
check('only SYSTIN from a Nuvoton chip',
    nameSensors([nct(1, 'CPUTIN'), nct(2, 'SYSTIN'), nct(3, 'AUXTIN1')]).map(s => [s.name, s.primary, s.path]),
    [['Motherboard', true, '/h/n/temp2_input']]);

check('cleanCpuName AMD', cleanCpuName('AMD Ryzen 7 5800X 8-Core Processor'), 'AMD Ryzen 7 5800X');
check('cleanCpuName Intel', cleanCpuName('Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz'), 'Intel Core i7-10700K');
check('cleanCpuName gen', cleanCpuName('12th Gen Intel(R) Core(TM) i5-1240P'), 'Intel Core i5-1240P');
check('cleanCpuName radeon', cleanCpuName('AMD Ryzen 5 5600G with Radeon Graphics'), 'AMD Ryzen 5 5600G');

const tmpRoot = GLib.dir_make_tmp('panel-pulse-XXXXXX');
const put = (path, text) => {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
};
const rmTree = path => {
    const dir = Gio.File.new_for_path(path);
    const en = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null))) {
        const child = `${path}/${info.get_name()}`;
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            rmTree(child);
        else
            Gio.File.new_for_path(child).delete(null);
    }
    en.close(null);
    dir.delete(null);
};

try {
    const cpuinfo = `${tmpRoot}/cpuinfo`;
    put(cpuinfo, 'processor\t: 0\nmodel name\t: AMD Ryzen 7 5800X 8-Core Processor\n');
    check('readCpuName from file', readCpuName(cpuinfo), 'AMD Ryzen 7 5800X');
    check('readCpuName missing path', readCpuName(`${tmpRoot}/missing`), '');

    // fake sysfs: an Intel card (skipped), two AMD cards (the bigger VRAM wins)
    const drm = `${tmpRoot}/drm`;
    put(`${drm}/card0/device/vendor`, '0x8086\n');
    put(`${drm}/card0/device/gpu_busy_percent`, '5\n');
    const amd = (card, vram) => {
        const dev = `${drm}/${card}/device`;
        put(`${dev}/vendor`, '0x1002\n');
        put(`${dev}/gpu_busy_percent`, '37\n');
        put(`${dev}/mem_info_vram_total`, `${vram}\n`);
        put(`${dev}/mem_info_vram_used`, '1234567890\n');
        return dev;
    };
    const dev1 = amd('card1', 8573157376);
    put(`${dev1}/hwmon/hwmon5/temp1_input`, '54000\n');
    put(`${dev1}/hwmon/hwmon5/power1_average`, '42000000\n');
    put(`${dev1}/hwmon/hwmon5/power1_input`, '45000000\n');
    amd('card2', 2147483648);

    const ga = new GpuSampler({drmDir: drm, nvidiaSmi: null});
    ga.update();
    const d = ga.data;
    check('amd available', ga.available, true);
    check('amd name', d.name, 'AMD Radeon');
    check('amd util', d.util, 37);
    check('amd temp', d.temp, 54);
    check('amd memUsed', d.memUsed, 1234567890);
    check('amd memTotal', d.memTotal, 8573157376);
    check('amd power', d.power, 42);
    check('amd tempPath', d.tempPath, '/sys/class/hwmon/hwmon5/temp1_input');

    // a card with a temperature but no power file
    const np = `${tmpRoot}/drm-nopower/card0/device`;
    put(`${np}/vendor`, '0x1002\n');
    put(`${np}/gpu_busy_percent`, '12\n');
    put(`${np}/hwmon/hwmon6/temp1_input`, '40000\n');
    const gn = new GpuSampler({drmDir: `${tmpRoot}/drm-nopower`, nvidiaSmi: null});
    gn.update();
    check('no power file gives NaN', Number.isNaN(gn.data.power), true);
    check('no power file keeps temp', gn.data.temp, 40);
    check('no vram file gives NaN', Number.isNaN(gn.data.memTotal), true);

    const empty = `${tmpRoot}/empty`;
    GLib.mkdir_with_parents(empty, 0o755);
    check('empty drmDir not available', new GpuSampler({drmDir: empty, nvidiaSmi: null}).available, false);
} finally {
    rmTree(tmpRoot);
}

if (failures)
    System.exit(1);
