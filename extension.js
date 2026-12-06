// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {chunk, condense, coreBarGeometry} from './layout.js';
import {KINDS, activeNetReadings, listedReadings} from './naming.js';
import {CpuPowerSampler, CpuSampler, GpuSampler, NetSampler, TempSampler, readCpuName, readMemory} from './sensors.js';

// Popup geometry (px). Two equal columns; every section, bar and chart is sized from these.
const COLUMN_WIDTH = 290;
const COLUMN_GAP = 30;
const CONTENT_WIDTH = 2 * COLUMN_WIDTH + COLUMN_GAP;
const BAR_WIDTH = COLUMN_WIDTH;
const GRAPHIC_HEIGHT = 34;      // the block under the "In use" bar: thread chart or video memory
const THREAD_LABEL_WIDTH = 84;  // "Per thread" label; the chart takes the rest of the column
const CHART_WIDTH = COLUMN_WIDTH - THREAD_LABEL_WIDTH;
const TILES_PER_ROW = 4;
const TILE_WIDTH = Math.floor(CONTENT_WIDTH / TILES_PER_ROW);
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
    {id: 'net', title: 'Network traffic (down + up)', width: '4.9em'},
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

// Compact form for the top bar, with real units: 345 B/s, 1.2 KB/s, 12 KB/s, 1.2 MB/s ...
function rateShort(bps) {
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let v = bps;
    let u = 0;
    while (v >= 999.5 && u < units.length - 1) {
        v /= 1000;
        u++;
    }
    const text = u > 0 && v < 9.95 ? v.toFixed(1) : String(Math.round(v));
    return `${text} ${units[u]}`;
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

// Long text ends in "..." instead of pushing the column wider.
function ellipsize(label) {
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

function makeRow(name, value = '', bold = false) {
    const box = new St.BoxLayout({x_expand: true});
    const n = ellipsize(new St.Label({text: name, style_class: 'pp-row-name', x_expand: true}));
    const v = new St.Label({text: value, style_class: 'pp-row-value', x_align: Clutter.ActorAlign.END});
    if (bold)
        n.add_style_class_name('pp-row-strong');
    box.add_child(n);
    box.add_child(v);
    return {actor: box, name: n, value: v};
}

// Line under a section title. Empty text becomes ' ' so the rows below stay aligned.
function makeSub(text) {
    return ellipsize(new St.Label({text: text || ' ', style_class: 'pp-sub', width: COLUMN_WIDTH}));
}

// One cell of the temperature grid: name above value, both the same fixed width.
function makeTile(name, value) {
    const box = new St.BoxLayout({...VERTICAL, style_class: 'pp-tile', width: TILE_WIDTH});
    box.add_child(ellipsize(new St.Label({text: name, style_class: 'pp-sub', width: TILE_WIDTH})));
    box.add_child(ellipsize(new St.Label({text: value, style_class: 'pp-row-value', width: TILE_WIDTH})));
    return box;
}

function sectionTitle(text) {
    return new St.Label({text: text.toUpperCase(), style_class: 'pp-section-title'});
}

function makeSection(title, width = COLUMN_WIDTH) {
    const box = new St.BoxLayout({...VERTICAL, style_class: 'pp-section', width, x_expand: true});
    box.add_child(sectionTitle(title));
    return box;
}

// Moves an actor under another parent (no-op when it is already there).
function reparent(actor, parent) {
    if (actor.get_parent() === parent)
        return;
    actor.get_parent()?.remove_child(actor);
    parent.add_child(actor);
}

const PulseIndicator = GObject.registerClass(
class PulseIndicator extends PanelMenu.Button {
    constructor(ext) {
        super(0.5, 'Panel Pulse', false);
        this._ext = ext;
        this._settings = ext.getSettings();
        this.add_style_class_name('pp-button');

        this.cpu = new CpuSampler();
        this.cpuPower = new CpuPowerSampler();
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
        const grid = new St.BoxLayout({...VERTICAL, style_class: 'pp-popup', x_expand: true});
        item.add_child(grid);
        this.menu.addMenuItem(item);

        // Two rows of two fixed-width cells; _placeSections() decides what goes in each.
        this._cells = [];
        for (let r = 0; r < 2; r++) {
            const row = new St.BoxLayout({style: `spacing: ${COLUMN_GAP}px;`});
            for (let c = 0; c < 2; c++) {
                const cell = new St.BoxLayout({...VERTICAL, style_class: 'pp-col', width: COLUMN_WIDTH});
                this._cells.push(cell);
                row.add_child(cell);
            }
            grid.add_child(row);
        }
        // Sections without a cell (the graphics card when there is none) wait here, hidden.
        this._stash = new St.BoxLayout({visible: false});
        grid.add_child(this._stash);

        // ---- Processor ----
        const cpu = makeSection('Processor');
        this._cpuName = makeSub(readCpuName());
        this._cpuRow = makeRow('In use');
        this._cpuBar = makeBar();
        this._coreTrack = new St.BoxLayout({
            width: CHART_WIDTH, height: GRAPHIC_HEIGHT, clip_to_allocation: true,
        });
        const threads = new St.BoxLayout({style_class: 'pp-graphic-gap', width: COLUMN_WIDTH, height: GRAPHIC_HEIGHT});
        threads.add_child(new St.Label({
            text: 'Per thread', style_class: 'pp-sub', width: THREAD_LABEL_WIDTH,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        threads.add_child(this._coreTrack);
        this._cpuTempRow = makeRow('Temperature');
        this._cpuPowerRow = makeRow('Power draw');
        for (const a of [this._cpuName, this._cpuRow.actor, this._cpuBar.actor, threads,
            this._cpuTempRow.actor, this._cpuPowerRow.actor])
            cpu.add_child(a);

        // ---- Memory ----
        const mem = makeSection('Memory (RAM)');
        this._memRow = makeRow('In use');
        this._memBar = makeBar();
        this._swapRow = makeRow('Swap (overflow on disk)');
        for (const a of [this._memRow.actor, this._memBar.actor, this._swapRow.actor])
            mem.add_child(a);

        // ---- Network ----
        const net = makeSection('Network');
        this._netTotalRow = makeRow('All connections', '', true);
        this._netList = new St.BoxLayout({...VERTICAL, style_class: 'pp-rows', x_expand: true});
        net.add_child(this._netTotalRow.actor);
        net.add_child(this._netList);

        // ---- Graphics card ----
        this._gpuSection = makeSection('Graphics card');
        this._gpuName = makeSub(' ');
        this._gpuRow = makeRow('In use');
        this._gpuBar = makeBar();
        this._vramBlock = new St.BoxLayout({
            ...VERTICAL, style_class: 'pp-graphic pp-graphic-gap', width: COLUMN_WIDTH, height: GRAPHIC_HEIGHT,
        });
        this._vramRow = makeRow('Video memory');
        this._vramBar = makeBar();
        this._vramBlock.add_child(this._vramRow.actor);
        this._vramBlock.add_child(this._vramBar.actor);
        this._gpuTempRow = makeRow('Temperature');
        this._gpuPowerRow = makeRow('Power draw');
        for (const a of [this._gpuName, this._gpuRow.actor, this._gpuBar.actor, this._vramBlock,
            this._gpuTempRow.actor, this._gpuPowerRow.actor])
            this._gpuSection.add_child(a);

        this._cpuSection = cpu;
        this._memSection = mem;
        this._netSection = net;
        this._sections = [cpu, this._gpuSection, mem, net];
        this._placeSections();

        // ---- Other temperatures: full width, below the columns ----
        this._tempsSection = makeSection('Other temperatures', CONTENT_WIDTH);
        this._tempList = new St.BoxLayout({...VERTICAL, style_class: 'pp-rows', x_expand: true});
        this._tempsSection.add_child(this._tempList);
        grid.add_child(this._tempsSection);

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
            sw.visible = this._hasChip(def.id);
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

    // No supported graphics card: no chip or switch for it.
    _hasChip(id) {
        return id !== 'gpu' || this.gpu.available;
    }

    _applyVisibility() {
        const visible = new Set(this._settings.get_strv('visible'));
        for (const def of CHIPS)
            this._chips[def.id].chip.visible = visible.has(def.id) && this._hasChip(def.id);
        this.visible = CHIPS.some(def => this._chips[def.id].chip.visible);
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

    // One bad reading must never stop the updates: log the first failure, keep going.
    _tick() {
        try {
            this._sample();
        } catch (e) {
            if (!this._sampleFailed) {
                this._sampleFailed = true;
                console.error(`Panel Pulse: sampling failed: ${e}\n${e.stack ?? ''}`);
            }
        }
    }

    _sample() {
        this.cpu.update();
        this.cpuPower.update();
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
        if (!g || !Number.isFinite(g.util)) {
            this._setChip('gpu', '--');
            return;
        }
        this._setChip('gpu', `${pad2(g.util)}%`, severity('gpu', g.util));
    }

    // Two columns. With a graphics card: Processor | Graphics card, Memory | Network.
    // Without one: Processor | Memory, then Network alone in the left column.
    // Sections only move when the card appears or disappears.
    _placeSections() {
        const withGpu = !!this.gpu.data;
        if (withGpu === this._gpuPlaced)
            return;
        this._gpuPlaced = withGpu;
        const slots = withGpu
            ? [this._cpuSection, this._gpuSection, this._memSection, this._netSection]
            : [this._cpuSection, this._memSection, this._netSection, null];
        for (const s of this._sections) {
            if (!slots.includes(s))
                reparent(s, this._stash);
        }
        slots.forEach((s, i) => {
            if (s)
                reparent(s, this._cells[i]);
        });
    }

    // One thin bar per thread, filled from the bottom, on a full-height track.
    _renderCores(allCores) {
        const cores = condense(allCores, CHART_WIDTH);
        if (this._coreBars?.length !== cores.length) {
            const {barWidth, spacing} = coreBarGeometry(cores.length, CHART_WIDTH);
            this._coreTrack.set_style(`spacing: ${spacing}px;`);
            this._coreTrack.destroy_all_children();
            this._coreBars = cores.map(() => {
                const track = new St.BoxLayout({...VERTICAL, style_class: 'pp-bar', width: barWidth, height: GRAPHIC_HEIGHT});
                const gap = new St.Widget({width: barWidth, height: GRAPHIC_HEIGHT});
                const fill = new St.Widget({style_class: 'pp-core-fill', width: barWidth, height: 0});
                track.add_child(gap);
                track.add_child(fill);
                this._coreTrack.add_child(track);
                return {gap, fill};
            });
        }
        cores.forEach((v, i) => {
            const h = Math.round(GRAPHIC_HEIGHT * (Number.isFinite(v) ? v : 0) / 100);
            this._coreBars[i].fill.set_height(h);
            this._coreBars[i].gap.set_height(GRAPHIC_HEIGHT - h);
        });
    }

    _updateMenu() {
        this._placeSections();
        const g = this.gpu.data;

        // Processor
        this._cpuRow.value.text = pct(this.cpu.total);
        this._cpuBar.set(this.cpu.total / 100, severity('cpu', this.cpu.total));
        this._renderCores(this.cpu.cores);

        // Graphics card
        if (g) {
            const util = Number.isFinite(g.util) ? g.util : null;
            this._gpuName.text = g.name || ' ';
            this._gpuRow.value.text = util === null ? '--' : pct(util);
            this._gpuBar.set(util === null ? 0 : util / 100, severity('gpu', util ?? 0));
            const vram = g.memTotal > 0 && Number.isFinite(g.memUsed);
            this._vramBlock.opacity = vram ? 255 : 0;
            if (vram) {
                this._vramRow.value.text = `${size(g.memUsed)} of ${size(g.memTotal)}`;
                this._vramBar.set(g.memUsed / g.memTotal);
            }
        }

        // Temperature and power: a row shows when either column has the reading ("--" for the one without).
        const cpuTemp = this._kindTemp('cpu');
        const gpuTemp = g && Number.isFinite(g.temp) ? g.temp : null;
        const cpuW = Number.isFinite(this.cpuPower.watts) ? this.cpuPower.watts : null;
        const gpuW = g && Number.isFinite(g.power) ? g.power : null;
        for (const [cpuRow, gpuRow, cpuV, gpuV, unit] of [
            [this._cpuTempRow, this._gpuTempRow, cpuTemp, gpuTemp, '°C'],
            [this._cpuPowerRow, this._gpuPowerRow, cpuW, gpuW, ' W'],
        ]) {
            const shown = cpuV !== null || gpuV !== null;
            cpuRow.actor.visible = shown;
            gpuRow.actor.visible = shown;
            cpuRow.value.text = cpuV === null ? '--' : `${Math.round(cpuV)}${unit}`;
            gpuRow.value.text = gpuV === null ? '--' : `${Math.round(gpuV)}${unit}`;
        }

        // Memory
        const m = this.mem;
        const memPct = m.total ? m.used / m.total : 0;
        this._memRow.value.text = `${size(m.used)} of ${size(m.total)}  (${pct(memPct * 100)})`;
        this._memBar.set(memPct, severity('mem', memPct * 100));
        this._swapRow.value.text = m.swapTotal ? `${size(m.swapUsed)} of ${size(m.swapTotal)}` : 'off';

        // Network
        this._netTotalRow.value.text = `↓ ${rate(this.net.rx)}   ↑ ${rate(this.net.tx)}`;
        this._netList.destroy_all_children();
        const active = this.net.ifaces.filter(i => i.rx > 0 || i.tx > 0).slice(0, 4);
        if (!active.length)
            this._netList.add_child(makeSub('No traffic right now'));
        for (const i of active)
            this._netList.add_child(makeRow(friendlyIface(i.name), `↓ ${rate(i.rx)}   ↑ ${rate(i.tx)}`).actor);

        // Other temperatures. The processor and graphics card readings have their own rows.
        const gpuPath = g?.tempPath;
        const items = listedReadings(this.temp.readings, this.net.active, TEMP_WARN)
            .filter(r => !(r.kind === 'cpu' && r.primary) && !(gpuPath && r.path === gpuPath))
            .map(r => [r.name, `${Math.round(r.value)}°C`]);
        for (const name of this.temp.idle)
            items.push([name, 'not in use']);
        this._tempsSection.visible = items.length > 0;
        this._tempList.destroy_all_children();
        for (const row of chunk(items, TILES_PER_ROW)) {
            const line = new St.BoxLayout({x_expand: true});
            for (const [name, value] of row)
                line.add_child(makeTile(name, value));
            this._tempList.add_child(line);
        }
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
