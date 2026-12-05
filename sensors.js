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
    }

    update() {
        const out = [];
        const groups = new Map();
        for (const s of this._sensors) {
            const c = Number(readText(s.path)) / 1000;
            if (!(c > 0 && c < 150))
                continue;
            if (s.group !== null && s.group !== undefined) {
                const seen = groups.get(s.group);
                if (seen) {
                    seen.value = Math.max(seen.value, c);
                    continue;
                }
                const r = {name: s.name, kind: s.kind, primary: s.primary, iface: s.iface, value: c};
                groups.set(s.group, r);
                out.push(r);
            } else {
                out.push({name: s.name, kind: s.kind, primary: s.primary, iface: s.iface, value: c});
            }
        }
        this.readings = out;
    }
}

export class GpuSampler {
    constructor() {
        this.available = !!GLib.find_program_in_path('nvidia-smi');
        this.data = null;
        this._busy = false;
        this._cancellable = new Gio.Cancellable();
    }

    update(done) {
        if (!this.available || this._busy)
            return;
        this._busy = true;
        try {
            const proc = Gio.Subprocess.new([
                'nvidia-smi',
                '--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw',
                '--format=csv,noheader,nounits',
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._busy = false;
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    const f = out.trim().split('\n')[0].split(',').map(s => s.trim());
                    this.data = {
                        name: f[0],
                        util: Number(f[1]),
                        temp: Number(f[2]),
                        memUsed: Number(f[3]) * 1048576,
                        memTotal: Number(f[4]) * 1048576,
                        power: Number(f[5]),
                    };
                    done?.();
                } catch (e) {
                    if (!this._cancellable.is_cancelled())
                        this.data = null;
                }
            });
        } catch (e) {
            this._busy = false;
            this.available = false;
        }
    }

    destroy() {
        this._cancellable.cancel();
    }
}
