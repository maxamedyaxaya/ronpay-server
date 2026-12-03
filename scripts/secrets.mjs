// npm run secrets — fills the empty secret values in api/.env with new random ones.
// It never prints them and never replaces a value that is already set.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';

if (!existsSync('.env')) copyFileSync('.env.example', '.env');
let text = readFileSync('.env', 'utf8');
const make = { JWT_ACCESS_SECRET: () => randomBytes(48).toString('base64url'), JWT_REFRESH_SECRET: () => randomBytes(48).toString('base64url'), APP_SECRET_KEY: () => randomBytes(32).toString('hex') };
for (const [key, gen] of Object.entries(make)) {
  const line = new RegExp(`^${key}=(.*)$`, 'm');
  const m = text.match(line);
  if (m && m[1].replace(/"/g, '').trim()) {
    console.log(`${key}: already set (kept)`);
    continue;
  }
  text = m ? text.replace(line, `${key}="${gen()}"`) : `${text.trimEnd()}\n${key}="${gen()}"\n`;
  console.log(`${key}: created`);
}
writeFileSync('.env', text);
