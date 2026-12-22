#!/usr/bin/env node
/**
 * Talk to the running FluentFlow desktop app from a terminal.
 *
 *   npm run cli -- status          who is signed in, sync state, what is queued to upload
 *   npm run cli -- sync            sync now and report what went up
 *   npm run cli -- decks           each deck's due count and card states, and the streak
 *   npm run cli -- limits "Spanish" [--reviews 100] [--new 0]
 *                                  show or set a deck's daily limits (or "unlimited")
 *   npm run cli -- logs [-n 50] [--errors | --warnings]
 *                                  the page's recent console output
 *   npm run cli -- reload          reload the window (picks up a refreshed web build)
 *   npm run cli -- app             shell version, web build, data folder
 *   npm run cli -- examples "Da, želim." --language bs [--meaning "Yes, I do."]
 *                                  what the model writes for a card now (saves nothing)
 *   npm run cli -- omnivoice [--token-stdin] [--check]
 *                                  the OmniVoice server and whether a token is set;
 *                                  --token-stdin saves the token piped in, --check
 *                                  asks the server for one clip
 *
 * Add --json to any command for the raw answer.
 *
 * It connects to the control socket the app opens in its data folder (see
 * `src/control.js`), so the app has to be running. Set
 * FLUENTFLOW_CONTROL_SOCKET to point it at a different one.
 */

import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { controlSocketPath, sendControlRequest } = require('./src/control.js');

const COMMANDS = ['status', 'sync', 'decks', 'limits', 'logs', 'reload', 'app', 'examples', 'omnivoice', 'ping'];

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const command = argv.find((arg) => !arg.startsWith('-')) ?? 'help';

if (command === 'help' || argv.includes('--help') || argv.includes('-h')) {
  printHelp();
  process.exit(0);
}
if (!COMMANDS.includes(command)) {
  console.error(`Unknown command "${command}".\n`);
  printHelp();
  process.exit(2);
}

try {
  const socketPath = await findSocket();
  const result = await sendControlRequest(socketPath, command, await commandArgs(), {
    timeoutMs: command === 'omnivoice' && argv.includes('--check') ? 200_000 : undefined,
  });
  if (json) console.log(JSON.stringify(result, null, 2));
  else print(command, result);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

async function commandArgs() {
  if (command === 'examples') return examplesArgs();
  if (command === 'limits') return limitsArgs();
  if (command === 'omnivoice') return omniVoiceArgs();
  if (command !== 'logs') return {};
  const index = argv.findIndex((arg) => arg === '-n' || arg === '--limit');
  return {
    limit: index >= 0 ? Number(argv[index + 1]) : 50,
    level: argv.includes('--errors') ? 'error' : argv.includes('--warnings') ? 'warning' : undefined,
  };
}

/** The token comes from stdin, never the command line, where `ps` would show it. */
async function omniVoiceArgs() {
  const args = { check: argv.includes('--check') };
  if (argv.includes('--token-stdin')) {
    if (process.stdin.isTTY) throw new Error('Pipe the token in, e.g. `pbpaste | npm run cli -- omnivoice --token-stdin`.');
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    args.token = input.trim();
  }
  return args;
}

/** `limits <deck> [--new <n>] [--reviews <n>]`; "unlimited" lifts a limit. */
function limitsArgs() {
  const rest = argv.slice(argv.indexOf(command) + 1);
  const args = {};
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--new' || arg === '--reviews') {
      const value = rest[++i];
      args[arg.slice(2)] = value === 'unlimited' ? null : /^\d+$/.test(value ?? '') ? Number(value) : String(value);
    } else if (!arg.startsWith('--')) words.push(arg);
  }
  args.deck = words.join(' ');
  return args;
}

/** `examples <word> --language <bs|es> [--meaning <text>]`, flags in any order. */
function examplesArgs() {
  const rest = argv.slice(argv.indexOf(command) + 1);
  const args = {};
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--language' || arg === '--meaning') args[arg.slice(2)] = rest[++i];
    else if (!arg.startsWith('--')) words.push(arg);
  }
  args.word = words.join(' ');
  return args;
}

/** The packaged app's data folder first, then the development shell's. */
function candidateSockets() {
  if (process.env.FLUENTFLOW_CONTROL_SOCKET) return [process.env.FLUENTFLOW_CONTROL_SOCKET];
  const home = os.homedir();
  const base =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
        : process.env.XDG_CONFIG_HOME ?? path.join(home, '.config');
  return ['FluentFlow', path.join('@fluentflow', 'desktop')].map((name) => controlSocketPath(path.join(base, name)));
}

async function findSocket() {
  const candidates = candidateSockets();
  for (const socketPath of candidates) {
    try {
      await sendControlRequest(socketPath, 'ping', {}, { timeoutMs: 3000 });
      return socketPath;
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT'].includes(error.code)) throw error;
    }
  }
  throw new Error(
    'FluentFlow is not running, or it is a build from before the CLI existed.\n' +
      `Looked for: ${candidates.join(', ')}`,
  );
}

function print(name, result) {
  switch (name) {
    case 'status':
      return printStatus(result);
    case 'sync':
      printStatus(result);
      if (result.before) {
        const sent = ['decks', 'cards', 'reviews']
          .map((kind) => `${result.before[kind] - (result.pending?.[kind] ?? 0)} ${kind}`)
          .join(', ');
        console.log(`\nUploaded: ${sent}`);
      }
      return;
    case 'decks':
      return printDecks(result);
    case 'limits':
      console.log(`${result.deck}: ${result.newCardsPerDay ?? 'unlimited'} new, ${result.maxReviewsPerDay ?? 'unlimited'} reviews per day`);
      return;
    case 'logs':
      if (result.length === 0) console.log('No console output yet.');
      for (const line of result) {
        const tag = line.level === 'error' ? 'ERROR' : line.level === 'warning' ? 'WARN ' : 'info ';
        console.log(`${line.at.slice(11, 19)} ${tag} ${line.message}${line.source ? `  (${line.source})` : ''}`);
      }
      return;
    case 'app':
      return printApp(result);
    case 'omnivoice':
      console.log(`Server    ${result.server ?? 'not set'}`);
      console.log(`Token     ${result.token ? 'set' : 'not set'}`);
      if (result.check) {
        console.log(
          `Check     ${result.check.ok ? `ok, ${result.check.bytes} bytes of audio` : `failed${result.check.status ? ` (HTTP ${result.check.status})` : ''}: ${result.check.error}`}`,
        );
      }
      return;
    case 'examples':
      console.log(`Source    ${result.source}${result.attempts ? ` (${result.attempts} attempt${result.attempts === 1 ? '' : 's'})` : ''}`);
      if (result.error) console.log(`Note      ${result.error}`);
      result.examples.forEach((example, index) => {
        console.log(`\n  ${example}`);
        if (result.translations?.[index]) console.log(`  → ${result.translations[index]}`);
      });
      return;
    default:
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  }
}

function printStatus(status) {
  const user = status.user;
  console.log(`Account   ${user ? (user.anonymous ? 'local only (not signed in)' : user.email ?? user.id) : 'none'}`);
  const sync = status.sync;
  const state = sync.error ? `${sync.state}: ${sync.error}` : sync.state;
  console.log(`Sync      ${state}${sync.lastSyncedAt ? `, last synced ${ago(sync.lastSyncedAt)}` : ''}`);
  if (!status.pending) console.log('Pending   unknown: the app is still loading its database');
  else {
    const { decks, cards, reviews, settings } = status.pending;
    const parts = [`${decks} decks`, `${cards} cards`, `${reviews} reviews`];
    if (settings.length > 0) parts.push(`settings (${settings.join(', ')})`);
    console.log(`Pending   ${decks + cards + reviews + settings.length === 0 ? 'nothing' : parts.join(', ')}`);
  }
  if (status.syncMeta?.epoch) {
    console.log(`Server    collection ${status.syncMeta.epoch.slice(0, 8)}…, cursor ${status.syncMeta.cursor ?? '-'}`);
  }
  console.log(`Decks     ${status.deckCount}`);
  if (status.app) printApp(status.app, true);
}

function printApp(info, brief = false) {
  const active = info.webBundle?.active;
  const build = !active
    ? 'web build unknown'
    : `${active.kind === 'bundled' ? 'built-in' : 'downloaded'} web build${active.commit ? ` ${active.commit.slice(0, 7)}` : ''}`;
  console.log(`App       ${info.version} (Electron ${info.electron}), ${build}`);
  if (brief) return;
  console.log(`Data      ${info.userData}`);
  console.log(`Window    ${info.windowOpen ? info.pageUrl : 'closed'}`);
  const bundle = info.webBundle;
  if (bundle) {
    const waiting = bundle.pending ? `, ${bundle.pending.commit?.slice(0, 7) ?? 'a newer build'} ready on reload` : '';
    console.log(`Updates   ${bundle.source ?? 'off'}: ${bundle.state ?? 'unchecked'}${waiting}${bundle.message ? ` (${bundle.message})` : ''}`);
  }
}

function printDecks(result) {
  const rows = result.decks.map((deck) => [
    deck.name,
    deck.language,
    String(deck.due),
    String(deck.overLimit ?? '-'),
    String(deck.new),
    String(deck.learning),
    String(deck.mastered),
  ]);
  const header = ['Deck', 'Lang', 'Due', 'Over limit', 'New', 'Learning', 'Mastered'];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  const line = (cells) => cells.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ');
  console.log(line(header));
  for (const row of rows) console.log(line(row));
  console.log(`\n${result.due} cards waiting today (${result.today}), ${result.reviewedToday} reviewed so far.`);
  if (result.streak) console.log(`Streak ${result.streak.current} days${result.streak.studiedToday ? ', kept up today' : ''} (best ${result.streak.longest}).`);
}

function ago(iso) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

function printHelp() {
  console.log(`Talk to the running FluentFlow desktop app.

  npm run cli -- status     account, sync state, what is waiting to upload
  npm run cli -- sync       sync now
  npm run cli -- decks      due counts, card states and the streak
  npm run cli -- limits "Spanish" [--reviews 100] [--new 0]
                            show or set a deck's daily limits
  npm run cli -- logs       recent console output  [-n 50] [--errors | --warnings]
  npm run cli -- reload     reload the window
  npm run cli -- app        shell version, web build and data folder
  npm run cli -- examples "Da, želim." --language bs [--meaning "Yes, I do."]
                            what the model writes for a card now; saves nothing
  npm run cli -- omnivoice  OmniVoice server and token  [--token-stdin] [--check]

Add --json for the raw answer.`);
}
