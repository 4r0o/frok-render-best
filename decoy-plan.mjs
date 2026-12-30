// Loads decoy-plan.js (server-side plan generator) in Node.
import fs from 'node:fs';
const code = fs.readFileSync(new URL('./decoy-plan.js', import.meta.url), 'utf8');
const win = {};
new Function('window', code + '\n;return window.DecoyPlan;')(win);
export const DecoyPlan = win.DecoyPlan;
export default DecoyPlan;
