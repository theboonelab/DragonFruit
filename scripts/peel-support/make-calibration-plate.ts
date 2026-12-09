/**
 * Writes the calibration plate STL and its reading guide.
 *   node --import tsx --import ./scripts/test-unit/register.mjs scripts/peel-support/make-calibration-plate.ts
 * → scripts/peel-support/calibration/calibration-plate.stl, HOW-TO-READ.md
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildCalibrationPlate, calibrationHowToRead } from '../../src/supports/peelSupport/calibration';
import { soupBounds } from '../../src/supports/peelSupport/layerStack';
import { soupToStl } from '../../src/supports/peelSupport/fixtures';

const dir = resolve('scripts/peel-support/calibration');
mkdirSync(dir, { recursive: true });
const plate = buildCalibrationPlate();
writeFileSync(join(dir, 'calibration-plate.stl'), soupToStl(plate.positions, 'dragonfruit peel-support calibration plate'));
writeFileSync(join(dir, 'HOW-TO-READ.md'), calibrationHowToRead(plate));
const b = soupBounds(plate.positions);
console.log(`wrote ${dir}: ${plate.positions.length / 9} triangles, ` +
    `x ${b.minX.toFixed(1)}..${b.maxX.toFixed(1)}, y ${b.minY.toFixed(1)}..${b.maxY.toFixed(1)}, z ${b.minZ.toFixed(1)}..${b.maxZ.toFixed(1)} mm`);
