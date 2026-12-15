#!/usr/bin/env node
/* One-command OCR leg of the pipeline: render pages, then layout-OCR them.
 *
 *   node skills/pdf2epub/ocr-book.mjs --pdf book.pdf --work workdir
 *        [--pages 1-500] [--workers 12] [--retries 3] [--dpi 200] [--python python]
 *
 * This collapses the three manual steps (render-pages.mjs, then
 * ocr-source.py --layout, then re-running it for the failed pages) into one
 * command. ocr-source already skips finished pages and retries failures
 * (--retries, default 3 passes), so re-running this driver after an
 * interruption only pays for the pages that are still missing. Output
 * layout is exactly the two-step one:
 *
 *   <work>/png/*.png, <work>/pages.json, <work>/blocks/NNNNN.json
 *
 * Exit code is ocr-source's: non-zero while any page still carries an error,
 * so a caller can loop on this command until it returns 0.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `usage: ocr-book.mjs --pdf <file.pdf> --work <dir> [options]

  --pdf <path>      PDF to convert (required)
  --work <dir>      working directory for png/, pages.json, blocks/ (required)
  --pages <expr>    pages to render, e.g. "1-8,12"; default: the whole file
  --workers <n>     OCR pages in parallel (default 12)
  --retries <n>     extra OCR passes over failed pages (default 3)
  --dpi <n>         render DPI (default 200, render-pages' own default)
  --python <cmd>    python executable for ocr-source.py (default "python")
  --help            this text
`;

function parseArgs(argv) {
  const args = { workers: '12', retries: '3', python: 'python' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    const key = arg.replace(/^--/, '');
    if (!['pdf', 'work', 'pages', 'workers', 'retries', 'dpi', 'python'].includes(key)) {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value\n${USAGE}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!args.pdf || !args.work) {
    process.stderr.write(`--pdf and --work are required\n${USAGE}`);
    return 2;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pdf = path.resolve(args.pdf);
  const work = path.resolve(args.work);
  const pngDir = path.join(work, 'png');
  const manifest = path.join(work, 'pages.json');
  const blocksDir = path.join(work, 'blocks');

  const renderArgs = [path.join(here, 'render-pages.mjs'), '--pdf', pdf, '--out', pngDir, '--manifest', manifest];
  if (args.pages) renderArgs.push('--pages', args.pages);
  if (args.dpi) renderArgs.push('--dpi', args.dpi);
  const renderStatus = run(process.execPath, renderArgs);
  if (renderStatus !== 0) return renderStatus;

  const ocrStatus = run(args.python, [
    path.join(here, 'ocr-source.py'), '--manifest', manifest, '--out', blocksDir,
    '--layout', '--workers', String(args.workers), '--retries', String(args.retries),
  ]);

  let ok = 0, failed = 0;
  if (existsSync(blocksDir)) {
    for (const name of readdirSync(blocksDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(blocksDir, name), 'utf8'));
        if (Array.isArray(parsed.blocks)) ok += 1; else failed += 1;
      } catch {
        failed += 1;
      }
    }
  }
  process.stdout.write(`ocr-book: ${ok} page(s) ready, ${failed} failed -> ${blocksDir}\n`);
  return ocrStatus;
}

process.exit(main());
