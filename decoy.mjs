// Loads the browser decoy-max.js (FROK Quality Method / Decoy Max) in Node.
import fs from 'node:fs';
const code = fs.readFileSync(new URL('./decoy-max.js', import.meta.url), 'utf8');
const win = {};
new Function('window', code + '\n;return window.DecoyMax;')(win);
export const DecoyMax = win.DecoyMax;
export default DecoyMax;
