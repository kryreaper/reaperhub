#!/usr/bin/env node
/**
 * Mirror readiness check.
 *
 * A CloudFront / static-host mirror must serve everything from one origin under
 * a subpath. That breaks when a page asks for "/css/app.css" (domain root) or
 * links back to the Pages host. This script fails such builds.
 *
 *   node scripts/check-mirror-paths.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PAGES_HOST = /https?:\/\/kryreaper\.github\.io/;
const ALLOWED = new Set(['js/app.js']); // ARCADE_SOURCES.pages is the documented Pages default
const SCAN_DIRS = ['', 'css', 'js'];
const EXT = /\.(html|css|js)$/;

const problems = [];
let scanned = 0;

function scan(file) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  scanned += 1;

  text.split('\n').forEach((line, index) => {
    const at = `${rel}:${index + 1}`;
    if (/(?:src|href)\s*=\s*["']\//.test(line)) {
      problems.push(`${at} root-absolute URL: ${line.trim().slice(0, 110)}`);
    }
    if (/url\(\s*["']?\//.test(line)) {
      problems.push(`${at} root-absolute CSS url(): ${line.trim().slice(0, 110)}`);
    }
    if (PAGES_HOST.test(line) && !ALLOWED.has(rel)) {
      problems.push(`${at} hardcoded Pages host: ${line.trim().slice(0, 110)}`);
    }
  });
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else if (EXT.test(entry)) scan(full);
  }
}

for (const dir of SCAN_DIRS) {
  const target = join(ROOT, dir);
  try {
    walk(target);
  } catch {
    /* optional directory */
  }
}

if (problems.length) {
  console.error(`mirror check: ${problems.length} problem(s) in ${scanned} file(s)`);
  for (const problem of problems) console.error('  ' + problem);
  process.exit(1);
}

console.log(`mirror check: ${scanned} file(s) clean — relative paths, no Pages leaks`);
