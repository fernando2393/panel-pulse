// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Fernando García Sanz

import System from 'system';
import {chunk, condense, coreBarGeometry} from '../layout.js';

let failures = 0;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    failures += ok ? 0 : 1;
    print(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(actual)}`}`);
}

const WIDTH = 190;
for (const count of [1, 4, 16, 64, 128, 256]) {
    const {barWidth, spacing} = coreBarGeometry(count, WIDTH);
    check(`${count} threads: bars at least 1px`, barWidth >= 1, true);
    if (count <= WIDTH) {
        const total = barWidth * count + spacing * (count - 1);
        check(`${count} threads fit in ${WIDTH}px`, total <= WIDTH, true);
    }
}
check('1 thread geometry', coreBarGeometry(1, WIDTH), {barWidth: 12, spacing: 3});
check('4 threads geometry', coreBarGeometry(4, WIDTH), {barWidth: 12, spacing: 3});
check('16 threads geometry', coreBarGeometry(16, WIDTH), {barWidth: 9, spacing: 3});
check('64 threads geometry', coreBarGeometry(64, WIDTH), {barWidth: 1, spacing: 1});
check('128 threads geometry', coreBarGeometry(128, WIDTH), {barWidth: 1, spacing: 0});

check('chunk into rows of 4', chunk([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4),
    [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10]]);
check('chunk exact multiple', chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
check('chunk empty', chunk([], 4), []);

check('condense keeps short lists', condense([1, 2], 4), [1, 2]);
check('condense averages neighbours', condense([0, 10, 20, 30, 40], 3), [5, 25, 40]);

if (failures)
    System.exit(1);
