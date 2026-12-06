// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {defaultRouteIface, nameSensors, probeHwmon} from './naming.js';

const decoder = new TextDecoder();

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch (e) {
        return null;
    }
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Short processor name: "AMD Ryzen 7 5800X 8-Core Processor" -> "AMD Ryzen 7 5800X".
export function cleanCpuName(raw) {
    return (raw || '')
        .replace(/\((R|TM|tm)\)/g, '')
        .replace(/\s+(w\/|with)\s+Radeon\b.*Graphics\s*$/i, '')
        .replace(/\s+(CPU\s+)?@\s*[\d.]+\s*GHz\s*$/i, '')
        .replace(/\s+\d+-Core Processor\s*$/i, '')
        .replace(/\s+Processor\s*$/i, '')
        .replace(/^\d+(st|nd|rd|th)\s+Gen\s+/i, '')
        .replace(/\bCPU\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

// Cleaned model name from /proc/cpuinfo; '' when there is none (common on ARM).
export function readCpuName(path = '/proc/cpuinfo') {
    const m = (readText(path) || '').match(/^model name\s*:\s*(.+)$/m);
    return m ? cleanCpuName(m[1]) : '';
}

export class CpuSampler {
    constructor() {
        this._prev = null;
        this.total = 0;
        this.cores = [];
        this.load = [0, 0, 0];
    }

    update() {
        const text = readText('/proc/stat');
        if (!text)
            return;
        const now = [];
        for (const line of text.split('\n')) {
            if (!line.startsWith('cpu'))
                continue;
            const parts = line.trim().split(/\s+/);
            parts.shift();
            const v = parts.map(Number);
            const idle = v[3] + (v[4] || 0);
            const total = v.slice(0, 8).reduce((a, b) => a + b, 0);
            now.push({idle, total});
        }
        if (this._prev) {
            const pct = now.map((c, i) => {
                const o = this._prev[i];
                if (!o)
                    return 0;
                const dt = c.total - o.total;
                const di = c.idle - o.idle;
                return dt > 0 ? clamp(100 * (1 - di / dt), 0, 100) : 0;
            });
            this.total = pct[0] ?? 0;
            this.cores = pct.slice(1);
        }
        this._prev = now;

        const la = readText('/proc/loadavg');
        if (la)
            this.load = la.split(' ').slice(0, 3).map(Number);
    }
}

export function readMemory() {
    const text = readText('/proc/meminfo');
    const out = {total: 0, used: 0, swapTotal: 0, swapUsed: 0};
    if (!text)
        return out;
    const kb = {};
    for (const line of text.split('\n')) {
        const m = line.match(/^(\w+):\s+(\d+)/);
        if (m)
            kb[m[1]] = Number(m[2]) * 1024;
    }
    out.total = kb.MemTotal ?? 0;
    out.used = out.total - (kb.MemAvailable ?? 0);
    out.swapTotal = kb.SwapTotal ?? 0;
    out.swapUsed = out.swapTotal - (kb.SwapFree ?? 0);
    return out;
}

const VIRTUAL_IFACE = /^(tailscale|tun|tap|wg|ppp|zt|vboxnet|vmnet)/;

function readActiveCard() {
    const has = (name, entry) => GLib.file_test(`/sys/class/net/${name}/${entry}`, GLib.FileTest.EXISTS);
    // only real hardware has a device link; tunnels and bridges don't
    const iface = defaultRouteIface(readText('/proc/net/route'), name => has(name, 'device'));
    if (!iface)
        return null;
    return {iface, kind: has(iface, 'wireless') || has(iface, 'phy80211') ? 'wifi' : 'ethernet'};
}

export class NetSampler {
    constructor() {
        this._prev = new Map();
        this._t = 0;
        this.ifaces = [];
        this.rx = 0;   // total download over physical links, bytes/s
        this.tx = 0;   // total upload over physical links, bytes/s
        this.active = null;   // {iface, kind} of the card carrying the default route
    }

    update() {
        this.active = readActiveCard();
        const text = readText('/proc/net/dev');
        if (!text)
            return;
        const now = GLib.get_monotonic_time() / 1e6;
        const dt = this._t ? now - this._t : 0;
        const cur = new Map();
        const list = [];
        for (const line of text.split('\n').slice(2)) {
            const m = line.match(/^\s*([^:]+):\s*(.*)$/);
            if (!m)
                continue;
            const name = m[1];
            if (/^(lo|docker|veth|br-|virbr)/.test(name))
                continue;
            const f = m[2].trim().split(/\s+/).map(Number);
            cur.set(name, {rx: f[0], tx: f[8]});
            const p = this._prev.get(name);
            if (p && dt > 0) {
                list.push({
                    name,
                    virtual: VIRTUAL_IFACE.test(name),
                    rx: Math.max(0, (f[0] - p.rx) / dt),
                    tx: Math.max(0, (f[8] - p.tx) / dt),
                });
            }
        }
        this._prev = cur;
        this._t = now;
        this.ifaces = list.sort((a, b) => b.rx + b.tx - (a.rx + a.tx));
        // VPN tunnels carry traffic that is already counted on the physical link.
        const phys = list.filter(i => !i.virtual);
        this.rx = phys.reduce((a, i) => a + i.rx, 0);
        this.tx = phys.reduce((a, i) => a + i.tx, 0);
    }
}

function listDir(path) {
    const names = [];
    try {
        const en = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)))
            names.push(info.get_name());
        en.close(null);
    } catch (e) {
        // missing or unreadable directory: treat as empty
    }
    return names;
}

// Asking a spinning disk for its temperature can reset its spin-down timer or
// wake it. So only ask shortly after real I/O (it is certainly spinning then),
// and no more than once a minute.
const DISK_AWAKE_S = 120;
const DISK_EVERY_S = 60;

export class DiskGate {
    constructor() {
        this._io = null;
        this._activeAt = -Infinity;
        this._readAt = -Infinity;
        this.value = null;
    }

    // io: completed reads + writes so far; read: fetches the temperature.
    // Returns the temperature, or null while the disk is not in use.
    sample(now, io, read) {
        if (this._io !== null && io !== this._io)
            this._activeAt = now;
        this._io = io;
        if (now - this._activeAt > DISK_AWAKE_S) {
            this.value = null;
        } else if (this.value === null || now - this._readAt >= DISK_EVERY_S) {
            this.value = read();
            this._readAt = now;
        }
        return this.value;
    }
}

function diskIo(disk) {
    const f = (readText(`/sys/block/${disk}/stat`) || '').trim().split(/\s+/).map(Number);
    return (f[0] || 0) + (f[4] || 0);
}

// Watts between two energy counter samples (microjoules, wrapping at range).
export function watts(prev, cur, seconds, range) {
    let d = cur - prev;
    if (d < 0)
        d += range;
    return seconds > 0 && d >= 0 ? d / 1e6 / seconds : null;
}

// Processor package power from the RAPL energy counters. They are root-only
// unless setup/enable-sensors.sh has been run; watts stays null then.
export class CpuPowerSampler {
    constructor() {
        const base = '/sys/class/powercap';
        this._domains = listDir(base)
            .filter(d => readText(`${base}/${d}/name`)?.startsWith('package-'))
            .map(d => ({dir: `${base}/${d}`, range: Number(readText(`${base}/${d}/max_energy_range_uj`)), prev: null}));
        this.watts = null;
    }

    update() {
        const now = GLib.get_monotonic_time() / 1e6;
        const parts = this._domains.map(d => {
            const text = readText(`${d.dir}/energy_uj`);
            if (text === null)
                return null;
            const cur = {e: Number(text), t: now};
            const w = d.prev ? watts(d.prev.e, cur.e, cur.t - d.prev.t, d.range) : null;
            d.prev = cur;
            return w;
        });
        this.watts = parts.length && parts.every(w => w !== null)
            ? parts.reduce((a, b) => a + b, 0) : null;
    }
}

export class TempSampler {
    constructor() {
        const list = [];
        for (const hw of listDir('/sys/class/hwmon').sort()) {
            const dir = `/sys/class/hwmon/${hw}`;
            const facts = probeHwmon(dir);
            const nums = listDir(dir)
                .map(f => f.match(/^temp(\d+)_input$/))
                .filter(m => m)
                .map(m => Number(m[1]))
                .sort((a, b) => a - b);
            for (const n of nums) {
                const label = readText(`${dir}/temp${n}_label`)?.trim() || null;
                list.push({path: `${dir}/temp${n}_input`, label, facts});
            }
        }
        this._sensors = nameSensors(list);
        this.readings = [];
        this.idle = [];   // names of spinning disks left alone because they are idle
        this._gates = new Map();
    }

    _read(s, now) {
        const read = () => Number(readText(s.path)) / 1000;
        if (!s.disk)
            return read();
        if (!this._gates.has(s.path))
            this._gates.set(s.path, new DiskGate());
        return this._gates.get(s.path).sample(now, diskIo(s.disk), read);
    }

    update() {
        const now = GLib.get_monotonic_time() / 1e6;
        const idle = [];
        const out = [];
        const groups = new Map();
        for (const s of this._sensors) {
            const c = this._read(s, now);
            if (c === null) {
                idle.push(s.name);
                continue;
            }
            if (!(c > 0 && c < 150))
                continue;
            if (s.group !== null && s.group !== undefined) {
                const seen = groups.get(s.group);
                if (seen) {
                    seen.value = Math.max(seen.value, c);
                    continue;
                }
                const r = {path: s.path, name: s.name, kind: s.kind, primary: s.primary, iface: s.iface, value: c};
                groups.set(s.group, r);
                out.push(r);
            } else {
                out.push({path: s.path, name: s.name, kind: s.kind, primary: s.primary, iface: s.iface, value: c});
            }
        }
        this.readings = out;
        this.idle = idle;
    }
}

const AMD_VENDOR = '0x1002';

// Number from a sysfs or nvidia-smi field. Empty or missing is NaN, not 0.
function num(text) {
    return text === null || text.trim() === '' ? NaN : Number(text);
}

const readNum = path => num(readText(path));

// sysfs device dir of the AMD card with the most VRAM, or null.
function findAmdDevice(drmDir) {
    let best = null;
    let bestVram = -Infinity;
    for (const name of listDir(drmDir).sort()) {
        if (!/^card\d+$/.test(name))
            continue;
        const dev = `${drmDir}/${name}/device`;
        if (readText(`${dev}/vendor`)?.trim() !== AMD_VENDOR || readText(`${dev}/gpu_busy_percent`) === null)
            continue;
        const vram = readNum(`${dev}/mem_info_vram_total`);
        const v = Number.isNaN(vram) ? -1 : vram;
        if (best === null || v > bestVram) {
            best = dev;
            bestVram = v;
        }
    }
    return best;
}

// Fields of one nvidia-smi CSV line, or null when there is no usable line.
function parseNvidia(out) {
    const f = (out.trim().split('\n')[0] || '').split(',').map(s => s.trim());
    if (f.length < 6 || !f[0])
        return null;
    return {
        name: f[0],
        util: num(f[1]),
        temp: num(f[2]),
        memUsed: num(f[3]) * 1048576,
        memTotal: num(f[4]) * 1048576,
        power: num(f[5]),
        tempPath: null,
    };
}

// Readings of one AMD card; anything missing is NaN.
function readAmd(dev) {
    const hw = listDir(`${dev}/hwmon`)[0];
    const hwDir = hw ? `${dev}/hwmon/${hw}` : null;
    const hasTemp = hwDir !== null && readText(`${hwDir}/temp1_input`) !== null;
    const powerFile = hwDir === null ? null
        : ['power1_average', 'power1_input'].map(f => `${hwDir}/${f}`).find(p => readText(p) !== null) ?? null;
    return {
        name: 'AMD Radeon',
        util: readNum(`${dev}/gpu_busy_percent`),
        temp: hasTemp ? readNum(`${hwDir}/temp1_input`) / 1000 : NaN,
        memUsed: readNum(`${dev}/mem_info_vram_used`),
        memTotal: readNum(`${dev}/mem_info_vram_total`),
        power: powerFile ? readNum(powerFile) / 1e6 : NaN,
        // the form TempSampler uses
        tempPath: hasTemp ? `/sys/class/hwmon/${hw}/temp1_input` : null,
    };
}

// NVIDIA through nvidia-smi when present, otherwise an AMD card read from sysfs.
export class GpuSampler {
    constructor({drmDir = '/sys/class/drm', nvidiaSmi = GLib.find_program_in_path('nvidia-smi')} = {}) {
        this._nvidiaSmi = nvidiaSmi || null;
        this._amdDev = findAmdDevice(drmDir);
        this.available = !!this._nvidiaSmi || this._amdDev !== null;
        this.data = null;
        this._busy = false;
        this._cancellable = new Gio.Cancellable();
    }

    // nvidia-smi failed: use AMD from now on if there is a card, else no data.
    _nvidiaFailed() {
        if (this._amdDev) {
            this._nvidiaSmi = null;
            this.data = readAmd(this._amdDev);
        } else {
            this.data = null;
        }
    }

    update(done) {
        if (!this.available || this._busy)
            return;
        if (!this._nvidiaSmi) {
            this.data = readAmd(this._amdDev);
            done?.();
            return;
        }
        this._busy = true;
        try {
            const proc = Gio.Subprocess.new([
                this._nvidiaSmi,
                '--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw',
                '--format=csv,noheader,nounits',
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._busy = false;
                let row = null;
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    row = p.get_successful() ? parseNvidia(out) : null;
                } catch (e) {
                    if (this._cancellable.is_cancelled())
                        return;
                }
                if (row)
                    this.data = row;
                else
                    this._nvidiaFailed();
                done?.();
            });
        } catch (e) {
            this._busy = false;
            this._nvidiaFailed();
            if (!this._amdDev)
                this.available = false;
        }
    }

    destroy() {
        this._cancellable.cancel();
    }
}
