#!/usr/bin/env node
/**
 * ReaperHub — scripts/rotate-pin.mjs
 * ---------------------------------------------------------------------------
 * Re-encrypt the Drive root folder id under a new PIN, entirely offline.
 *
 * The website deliberately has no settings screen, so rotation lives here:
 * a local Node script that reads the current lockbox from js/crypto.js,
 * decrypts it with the PIN you type, and prints a fresh LOCKBOX block.
 *
 * Nothing leaves your machine. The folder id is never printed.
 *
 * Usage
 *   node scripts/rotate-pin.mjs                 # prompt for both PINs
 *   node scripts/rotate-pin.mjs --write         # patch js/crypto.js in place
 *   node scripts/rotate-pin.mjs --current 2026 --new "my-new-pin"
 *   node scripts/rotate-pin.mjs --file js/crypto.js --write
 *
 * Requires Node 18+ (Web Crypto). No dependencies.
 */

import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = join(HERE, '..', 'js', 'crypto.js');
const MIN_PIN = 4;

/* ------------------------------------------------------------------ args */
function parseArgs(argv) {
  const out = { file: DEFAULT_FILE, write: false, current: null, newPin: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write') out.write = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--file') out.file = resolve(argv[++i]);
    else if (arg === '--current') out.current = argv[++i];
    else if (arg === '--new') out.newPin = argv[++i];
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`ReaperHub PIN rotation

  node scripts/rotate-pin.mjs [--write] [--current PIN] [--new PIN] [--file PATH]

  --write     patch js/crypto.js in place (a .bak copy is written first)
  --current   current PIN; prompted if omitted
  --new       new PIN; prompted if omitted
  --file      lockbox file to read/patch (default: js/crypto.js)
`);
  process.exit(0);
}

/* ------------------------------------------------------------------ parse */
const source = readFileSync(args.file, 'utf8');

function field(name) {
  const match = new RegExp(`${name}:\\s*'([^']+)'`).exec(source);
  if (!match) throw new Error(`LOCKBOX.${name} not found in ${args.file}`);
  return match[1];
}

const iterations = Number((/iterations:\s*(\d+)/.exec(source) || [])[1] || 210000);
const salt = Buffer.from(field('salt'), 'base64');
const iv = Buffer.from(field('iv'), 'base64');
const ciphertext = Buffer.from(field('ciphertext'), 'base64');

if (salt.length < 8 || iv.length !== 12 || ciphertext.length < 17) {
  console.error('The lockbox in that file looks malformed. Aborting.');
  process.exit(1);
}

/* ------------------------------------------------------------------ crypto */
const subtle = globalThis.crypto && globalThis.crypto.subtle;
if (!subtle) {
  console.error('Web Crypto is unavailable. Use Node 18 or newer.');
  process.exit(1);
}

async function deriveKey(pin, saltBytes, usages) {
  const baseKey = await subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

function base64(bytes) {
  return Buffer.from(new Uint8Array(bytes)).toString('base64');
}

/* ------------------------------------------------------------------ input */
function askHidden(question) {
  return new Promise((resolveAnswer) => {
    process.stdout.write(question);
    if (!process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      rl.once('line', (line) => {
        rl.close();
        resolveAnswer(line.trim());
      });
      return;
    }
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (char) => {
      if (char === '\r' || char === '\n' || char === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolveAnswer(value);
      } else if (char === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(130);
      } else if (char === '\u0008' || char === '\u007f') {
        if (value.length) {
          value = value.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        value += char;
        process.stdout.write('•');
      }
    };
    stdin.on('data', onData);
  });
}

async function askVisible(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolveAnswer) => rl.question(question, resolveAnswer));
  rl.close();
  return answer.trim();
}

/* ------------------------------------------------------------------ run */
const currentPin = args.current != null ? String(args.current) : await askHidden('Current PIN: ');

if (currentPin.length < MIN_PIN) {
  console.error(`PINs are at least ${MIN_PIN} characters.`);
  process.exit(1);
}

let folderId;
try {
  const plaintext = await subtle.decrypt(
    { name: 'AES-GCM', iv },
    await deriveKey(currentPin, salt, ['decrypt']),
    ciphertext
  );
  folderId = new TextDecoder().decode(plaintext);
} catch {
  console.error('Wrong PIN: the ciphertext did not authenticate.');
  process.exit(1);
}

let newPin = args.newPin != null ? String(args.newPin) : await askHidden('New PIN: ');
if (newPin.length < MIN_PIN) {
  console.error(`PINs are at least ${MIN_PIN} characters.`);
  process.exit(1);
}
if (args.newPin == null) {
  const confirm = await askHidden('Repeat new PIN: ');
  if (confirm !== newPin) {
    console.error('The two PINs do not match.');
    process.exit(1);
  }
}

const newSalt = globalThis.crypto.getRandomValues(new Uint8Array(16));
const newIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
const newCiphertext = await subtle.encrypt(
  { name: 'AES-GCM', iv: newIv },
  await deriveKey(newPin, newSalt, ['encrypt']),
  new TextEncoder().encode(folderId)
);

const lockbox = {
  version: 2,
  kdf: 'PBKDF2-SHA256',
  iterations,
  salt: base64(newSalt),
  iv: base64(newIv),
  ciphertext: base64(newCiphertext),
};

const snippet = [
  'export const LOCKBOX = {',
  '  version: 2,',
  "  kdf: 'PBKDF2-SHA256',",
  `  iterations: ${iterations},`,
  `  salt: '${lockbox.salt}',`,
  `  iv: '${lockbox.iv}',`,
  `  ciphertext: '${lockbox.ciphertext}',`,
  '};',
].join('\n');

console.log('\nNew lockbox:\n');
console.log(snippet);

if (!args.write) {
  console.log('\nPaste this over the LOCKBOX object in js/crypto.js, then commit and push.');
  console.log('Tip: re-run with --write to patch the file automatically.');
  process.exit(0);
}

const start = source.indexOf('export const LOCKBOX = {');
const end = source.indexOf('};', start);
if (start < 0 || end < 0) {
  console.error('Could not locate LOCKBOX in the file; patch by hand.');
  process.exit(1);
}

const patched = source.slice(0, start) + snippet + source.slice(end + 2);
copyFileSync(args.file, `${args.file}.bak`);
writeFileSync(args.file, patched, 'utf8');
console.log(`\nPatched ${args.file} (backup: ${args.file}.bak)`);
console.log('Re-run the app, then commit and push.');
