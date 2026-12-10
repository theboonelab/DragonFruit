/**
 * The model's own first-layer area (sampled at z = h/2 above its lowest point, as the slicer samples layer 0) of an
 * STL, for the in-app plate-contact check: node --import tsx --import ./scripts/test-unit/register.mjs
 * scripts/peel-support/first-layer-area.ts <file.stl> [layerMm=0.05] [pxMm=0.025]
 */
import { readFileSync } from 'node:fs';
import { stlToSoup } from '../../src/supports/peelSupport/fixtures';
import { computePlateContact } from '../../src/supports/peelSupport/checker/plate';
import { soupBounds } from '../../src/supports/peelSupport/layerStack';

const [file, layer = '0.05', px = '0.025'] = process.argv.slice(2);
const soup = stlToSoup(new Uint8Array(readFileSync(file)));
const b = soupBounds(soup);
for (let i = 2; i < soup.length; i += 3) soup[i] -= b.minZ;
const c = computePlateContact(soup, null, Number(layer), Number(px));
console.log(JSON.stringify({ file, heightMm: b.maxZ - b.minZ, firstLayerAreaMm2: c.partMm2, pxMm: c.pxMm }));
