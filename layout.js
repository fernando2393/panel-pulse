// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

// Pure layout helpers. No imports, so this file also runs under plain gjs (see tests/layout-test.js).

// Bars for a per-thread chart `width` px wide: 3px gaps if the bars stay at least 3px wide,
// else 1px gaps if they stay at least 1px wide, else no gaps. Bars are clamped to 1..12px.
export function coreBarGeometry(count, width) {
    const barFor = spacing => Math.floor((width - spacing * (count - 1)) / count);
    let spacing = 0;
    if (barFor(3) >= 3)
        spacing = 3;
    else if (barFor(1) >= 1)
        spacing = 1;
    const barWidth = Math.min(12, Math.max(1, barFor(spacing)));
    return {barWidth, spacing};
}

// Averages neighbouring values until at most `max` remain (more threads than pixels).
export function condense(values, max) {
    if (values.length <= max)
        return values;
    const per = Math.ceil(values.length / max);
    return chunk(values, per).map(g => g.reduce((a, b) => a + b, 0) / g.length);
}

// Splits items into rows of `perRow`; the last row may be shorter.
export function chunk(items, perRow) {
    const rows = [];
    for (let i = 0; i < items.length; i += perRow)
        rows.push(items.slice(i, i + perRow));
    return rows;
}
