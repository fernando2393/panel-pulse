import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {KINDS, activeNetReadings, listedReadings} from './naming.js';
import {CpuSampler, GpuSampler, NetSampler, TempSampler, readMemory} from './sensors.js';

const BAR_WIDTH = 270;
// Temperatures (°C) that turn a reading yellow and red.
const TEMP_WARN = 75;
const TEMP_CRIT = 85;

// St.BoxLayout `vertical: true` is deprecated since GNOME 48 (and may go away); `orientation` is the replacement.
// GNOME 46 only knows `vertical`, so pick by shell version.
const VERTICAL = parseInt(Config.PACKAGE_VERSION) >= 48
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

// `title` is what the "Show in top bar" switches say, so keep it plain language.
const CHIPS = [
    {id: 'cpu', title: 'Processor usage'},
    {id: 'mem', title: 'Memory (RAM) usage'},
    {id: 'gpu', title: 'Graphics card usage'},
    {id: 'net', title: 'Network traffic (down + up)', width: '2.2em'},
    {id: 'temp', title: 'Temperature'},
];

// Which component the top-bar temperature follows: any sensor kind naming.js knows
// (only the ones present on this machine are shown), plus "hottest".
const TEMP_SOURCES = [
    // the two network card kinds are one choice: whichever card is in use
    ...KINDS.filter(k => k.id !== 'wifi').map(k => {
        if (k.id === 'ethernet')
            return {id: 'network', title: 'Network card (in use)'};
        return {id: k.id, title: k.id === 'storage' ? 'Storage drive' : k.title};
    }),
    {id: 'hottest', title: 'Hottest component'},
];
// Older settings values that were renamed.
const TEMP_SOURCE_ALIASES = {ssd: 'storage', ethernet: 'network', wifi: 'network'};
const tempSourceId = id => TEMP_SOURCE_ALIASES[id] ?? id;

const pct = v => `${Math.round(v)}%`;
// Top-bar numbers are zero-padded so every chip keeps the same width (04%, 13%, 38°C).
const pad2 = v => String(Math.min(99, Math.round(v))).padStart(2, '0');

function rate(bps) {
    if (bps < 1000)
        return `${Math.round(bps)} B/s`;
    if (bps < 1e6)
        return `${Math.round(bps / 1e3)} KB/s`;
    if (bps < 1e9)
        return `${(bps / 1e6).toFixed(1)} MB/s`;
    return `${(bps / 1e9).toFixed(2)} GB/s`;
}

// Compact, near-constant-width form for the top bar: 345B, 1.2K, 12K, 345K, 1.2M ...
function rateShort(bps) {
    const units = ['B', 'K', 'M', 'G'];
    let v = bps;
    let u = 0;
    while (v >= 999.5 && u < units.length - 1) {
        v /= 1000;
        u++;
    }
    const text = u > 0 && v < 9.95 ? v.toFixed(1) : String(Math.round(v));
    return `${text}${units[u]}`;
}

function size(bytes) {
    if (bytes < 1e9)
        return `${Math.round(bytes / 1e6)} MB`;
    return `${(bytes / 1073741824).toFixed(1)} GB`;
}

function friendlyIface(name) {
    if (/^(en|eth)/.test(name))
        return 'Ethernet';
    if (/^wl/.test(name))
        return 'Wi-Fi';
    if (/^tailscale/.test(name))
        return 'Tailscale VPN';
    if (/^(tun|tap|wg|ppp|zt)/.test(name))
        return `VPN (${name})`;
    return name;
}

// Severity class for a value: '', 'pp-warn' or 'pp-crit'.
function severity(kind, v) {
    const [warn, crit] = kind === 'temp' ? [TEMP_WARN, TEMP_CRIT] : [70, 90];
    if (v >= crit)
        return 'pp-crit';
    if (v >= warn)
        return 'pp-warn';
    return '';
}

function makeBar() {
    const track = new St.Widget({style_class: 'pp-bar', width: BAR_WIDTH, height: 6});
    const fill = new St.Widget({style_class: 'pp-bar-fill', width: 0, height: 6});
    track.add_child(fill);
    return {
        actor: track,
        set(frac, sev = '') {
            fill.set_width(Math.round(BAR_WIDTH * Math.max(0, Math.min(1, frac))));
            fill.remove_style_class_name('pp-warn-bg');
            fill.remove_style_class_name('pp-crit-bg');
            if (sev === 'pp-warn')
                fill.add_style_class_name('pp-warn-bg');
            else if (sev === 'pp-crit')
                fill.add_style_class_name('pp-crit-bg');
        },
    };
}

function makeRow(name, value = '', bold = false) {
    const box = new St.BoxLayout({x_expand: true});
    const n = new St.Label({text: name, style_class: 'pp-row-name', x_expand: true});
    const v = new St.Label({text: value, style_class: 'pp-row-value', x_align: Clutter.ActorAlign.END});
    if (bold)
        n.add_style_class_name('pp-row-strong');
    box.add_child(n);
    box.add_child(v);
    return {actor: box, name: n, value: v};
}

function sectionTitle(text) {
    return new St.Label({text: text.toUpperCase(), style_class: 'pp-section-title'});
}

function makeSection(title) {
    const box = new St.BoxLayout({...VERTICAL, style_class: 'pp-section'});
    box.add_child(sectionTitle(title));
    return box;
}

const PulseIndicator = GObject.registerClass(
class PulseIndicator extends PanelMenu.Button {
    constructor(ext) {
        super(0.5, 'Panel Pulse', false);
        this._ext = ext;
        this._settings = ext.getSettings();
        this.add_style_class_name('pp-button');

        this.cpu = new CpuSampler();
        this.gpu = new GpuSampler();
        this.net = new NetSampler();
        this.temp = new TempSampler();

        this._buildBar();
        this._buildMenu();
        this._applyVisibility();
        this._settingsId = this._settings.connect('changed::visible', () => this._applyVisibility());

        this._tick();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            Math.max(1, this._settings.get_uint('interval')), () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _buildBar() {
        this._box = new St.BoxLayout({style_class: 'pp-box', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._box);
        this._chips = {};
        for (const def of CHIPS) {
            const chip = new St.BoxLayout({style_class: 'pp-chip', y_align: Clutter.ActorAlign.CENTER});
            const icon = new St.Icon({
                style_class: 'pp-icon',
                y_align: Clutter.ActorAlign.CENTER,
                gicon: new Gio.FileIcon({
                    file: Gio.File.new_for_path(`${this._ext.path}/icons/${def.id}-symbolic.svg`),
                }),
            });
            const label = new St.Label({
                text: '--',
                style_class: 'pp-value',
                y_align: Clutter.ActorAlign.CENTER,
                style: def.width ? `min-width: ${def.width};` : '',
            });
            chip.add_child(icon);
            chip.add_child(label);
            this._box.add_child(chip);
            this._chips[def.id] = {chip, label, sev: ''};
        }
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const cols = new St.BoxLayout({style_class: 'pp-popup', x_expand: true});
        const left = new St.BoxLayout({...VERTICAL, style_class: 'pp-col'});
        const right = new St.BoxLayout({...VERTICAL, style_class: 'pp-col'});
        cols.add_child(left);
        cols.add_child(right);
        item.add_child(cols);
        this.menu.addMenuItem(item);

        // ---- Left column: Processor, Memory, Network ----
        const cpu = makeSection('Processor');
        this._cpuRow = makeRow('In use');
        this._cpuBar = makeBar();
        this._coreTrack = new St.BoxLayout({
            style_class: 'pp-core-track', height: 30, x_expand: true, y_align: Clutter.ActorAlign.END,
        });
        const threads = new St.BoxLayout({y_align: Clutter.ActorAlign.END});
        threads.add_child(new St.Label({
            text: 'Per thread', style_class: 'pp-sub', y_align: Clutter.ActorAlign.END, style: 'min-width: 5.6em;',
        }));
        threads.add_child(this._coreTrack);
        for (const a of [this._cpuRow.actor, this._cpuBar.actor, threads])
            cpu.add_child(a);
        left.add_child(cpu);

        const mem = makeSection('Memory (RAM)');
        this._memRow = makeRow('In use');
        this._memBar = makeBar();
        this._swapRow = makeRow('Swap (overflow on disk)');
        for (const a of [this._memRow.actor, this._memBar.actor, this._swapRow.actor])
            mem.add_child(a);
        left.add_child(mem);

        const net = makeSection('Network');
        this._netTotalRow = makeRow('All connections', '', true);
        this._netList = new St.BoxLayout({...VERTICAL});
        net.add_child(this._netTotalRow.actor);
        net.add_child(this._netList);
        left.add_child(net);

        // ---- Right column: Graphics card, Temperatures ----
        this._gpuSection = makeSection('Graphics card');
        this._gpuName = new St.Label({text: '', style_class: 'pp-sub'});
        this._gpuRow = makeRow('In use');
        this._gpuBar = makeBar();
        this._vramRow = makeRow('Video memory');
        this._gpuTempRow = makeRow('Temperature');
        this._gpuPowerRow = makeRow('Power draw');
        for (const a of [this._gpuName, this._gpuRow.actor, this._gpuBar.actor, this._vramRow.actor,
            this._gpuTempRow.actor, this._gpuPowerRow.actor])
            this._gpuSection.add_child(a);
        right.add_child(this._gpuSection);

        const temps = makeSection('Temperatures');
        this._tempList = new St.BoxLayout({...VERTICAL});
        temps.add_child(this._tempList);
        right.add_child(temps);

        // ---- Settings: choose what shows in the bar ----
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const sub = new PopupMenu.PopupSubMenuMenuItem('Choose what shows in the top bar');
        const visible = this._settings.get_strv('visible');
        for (const def of CHIPS) {
            const sw = new PopupMenu.PopupSwitchMenuItem(def.title, visible.includes(def.id));
            sw.connect('toggled', (_item, state) => {
                const cur = new Set(this._settings.get_strv('visible'));
                if (state)
                    cur.add(def.id);
                else
                    cur.delete(def.id);
                this._settings.set_strv('visible', CHIPS.map(c => c.id).filter(id => cur.has(id)));
            });
            sub.menu.addMenuItem(sw);
        }
        this.menu.addMenuItem(sub);

        const tsub = new PopupMenu.PopupSubMenuMenuItem('Temperature shown in the top bar');
        this._tempItems = {};
        for (const src of TEMP_SOURCES) {
            const it = new PopupMenu.PopupMenuItem(src.title);
            it.connect('activate', () => this._settings.set_string('temp-source', src.id));
            tsub.menu.addMenuItem(it);
            this._tempItems[src.id] = it;
        }
        this.menu.addMenuItem(tsub);
        this._markTempSource();
        this._tempSrcId = this._settings.connect('changed::temp-source', () => {
            this._markTempSource();
            this._tick();
        });

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._updateMenu();
        });
    }

    _markTempSource() {
        const cur = tempSourceId(this._settings.get_string('temp-source'));
        for (const [id, it] of Object.entries(this._tempItems))
            it.setOrnament(id === cur ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
    }

    _applyVisibility() {
        const visible = new Set(this._settings.get_strv('visible'));
        for (const def of CHIPS)
            this._chips[def.id].chip.visible = visible.has(def.id);
        this.visible = visible.size > 0;
    }

    _setChip(id, text, sev = '') {
        const c = this._chips[id];
        c.label.text = text;
        if (c.sev !== sev) {
            if (c.sev)
                c.label.remove_style_class_name(c.sev);
            if (sev)
                c.label.add_style_class_name(sev);
            c.sev = sev;
        }
    }

    _tick() {
        this.cpu.update();
        this.net.update();
        this.temp.update();
        this.mem = readMemory();
        this.gpu.update(() => this._renderGpu());

        const memPct = this.mem.total ? 100 * this.mem.used / this.mem.total : 0;
        this._setChip('cpu', `${pad2(this.cpu.total)}%`, severity('cpu', this.cpu.total));
        this._setChip('mem', `${pad2(memPct)}%`, severity('mem', memPct));
        this._setChip('net', rateShort(this.net.rx + this.net.tx));
        const t = this._barTemp();
        this._setChip('temp', t === null ? '--' : `${pad2(t)}°C`,
            t === null ? '' : severity('temp', t));
        this._renderGpu();

        if (this.menu.isOpen)
            this._updateMenu();
    }

    // Temperature of one kind of component. Several devices of a kind (two drives, two
    // network cards): the hottest primary sensor; a kind without primaries: its hottest sensor.
    _kindTemp(kind) {
        if (kind === 'gpu' && this.gpu.data && this.gpu.data.temp > 0)
            return this.gpu.data.temp;
        const r = kind === 'network'
            ? activeNetReadings(this.temp.readings, this.net.active)
            : this.temp.readings.filter(x => x.kind === kind);
        const prim = r.filter(x => x.primary);
        const v = (prim.length ? prim : r).map(x => x.value);
        return v.length ? Math.max(...v) : null;
    }

    _hottestTemp() {
        const all = this.temp.readings.map(x => x.value);
        if (this.gpu.data && this.gpu.data.temp > 0)
            all.push(this.gpu.data.temp);
        return all.length ? Math.max(...all) : null;
    }

    _tempSourceAvailable(id) {
        if (id === 'hottest')
            return true;
        if (id === 'gpu' && this.gpu.available)
            return true;
        return this._kindTemp(id) !== null;
    }

    _updateTempItems() {
        for (const [id, it] of Object.entries(this._tempItems))
            it.visible = this._tempSourceAvailable(id);
    }

    // Temperature of the component chosen in the menu (default: processor).
    _barTemp() {
        const src = tempSourceId(this._settings.get_string('temp-source'));
        const v = src === 'hottest' ? this._hottestTemp() : this._kindTemp(src);
        if (v !== null || src === 'hottest')
            return v;
        return this._kindTemp('cpu') ?? this._hottestTemp();
    }

    _renderGpu() {
        const g = this.gpu.data;
        if (!g) {
            this._setChip('gpu', '--');
            return;
        }
        this._setChip('gpu', `${pad2(g.util)}%`, severity('gpu', g.util));
    }

    _updateMenu() {
        // Processor
        this._cpuRow.value.text = pct(this.cpu.total);
        this._cpuBar.set(this.cpu.total / 100, severity('cpu', this.cpu.total));
        if (this._coreTrack.get_n_children() !== this.cpu.cores.length) {
            this._coreTrack.destroy_all_children();
            this._coreBars = this.cpu.cores.map(() => {
                const b = new St.Widget({style_class: 'pp-core', height: 2, y_align: Clutter.ActorAlign.END});
                this._coreTrack.add_child(b);
                return b;
            });
        }
        this.cpu.cores.forEach((v, i) => this._coreBars?.[i]?.set_height(Math.max(2, Math.round(30 * v / 100))));

        // Memory
        const m = this.mem;
        const memPct = m.total ? m.used / m.total : 0;
        this._memRow.value.text = `${size(m.used)} of ${size(m.total)}  (${pct(memPct * 100)})`;
        this._memBar.set(memPct, severity('mem', memPct * 100));
        this._swapRow.value.text = m.swapTotal ? `${size(m.swapUsed)} of ${size(m.swapTotal)}` : 'off';

        // Graphics card
        const g = this.gpu.data;
        this._gpuSection.visible = !!g;
        if (g) {
            this._gpuName.text = g.name;
            this._gpuRow.value.text = pct(g.util);
            this._gpuBar.set(g.util / 100, severity('gpu', g.util));
            this._vramRow.value.text = `${size(g.memUsed)} of ${size(g.memTotal)}`;
            this._gpuTempRow.value.text = `${Math.round(g.temp)}°C`;
            this._gpuPowerRow.value.text = Number.isFinite(g.power) ? `${g.power.toFixed(0)} W` : '--';
        }

        // Network
        this._netTotalRow.value.text = `↓ ${rate(this.net.rx)}   ↑ ${rate(this.net.tx)}`;
        this._netList.destroy_all_children();
        const active = this.net.ifaces.filter(i => i.rx > 0 || i.tx > 0).slice(0, 4);
        if (!active.length)
            this._netList.add_child(new St.Label({text: 'No traffic right now', style_class: 'pp-sub'}));
        for (const i of active)
            this._netList.add_child(makeRow(friendlyIface(i.name), `↓ ${rate(i.rx)}   ↑ ${rate(i.tx)}`).actor);

        // Temperatures
        this._tempList.destroy_all_children();
        // (the graphics card's own temperature is in its section above)
        for (const r of listedReadings(this.temp.readings, this.net.active, TEMP_WARN))
            this._tempList.add_child(makeRow(r.name, `${Math.round(r.value)}°C`).actor);
        this._updateTempItems();
    }

    destroy() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        if (this._tempSrcId) {
            this._settings.disconnect(this._tempSrcId);
            this._tempSrcId = 0;
        }
        this.gpu.destroy();
        this._settings = null;
        super.destroy();
    }
});

export default class PanelPulse extends Extension {
    enable() {
        this._indicator = new PulseIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
        this._place();
        // other extensions may add their items after ours; settle once more after startup
        this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
            this._settleId = 0;
            this._place();
            return GLib.SOURCE_REMOVE;
        });
    }

    // sit directly after the keyboard-layout ("en") indicator
    _place() {
        const box = Main.panel._rightBox;
        const mine = this._indicator?.container;
        const kb = Main.panel.statusArea['keyboard']?.container;
        if (!box || !mine || !kb || mine.get_parent() !== box || kb.get_parent() !== box)
            return;
        box.set_child_above_sibling(mine, kb);
    }

    disable() {
        if (this._settleId) {
            GLib.source_remove(this._settleId);
            this._settleId = 0;
        }
        this._indicator?.destroy();
        this._indicator = null;
    }
}
