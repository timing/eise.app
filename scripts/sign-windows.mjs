#!/usr/bin/env node
/**
 * Authenticode signing for the Windows build, done from macOS.
 *
 * electron-builder calls this once per file it wants signed (see
 * `win.signtoolOptions.sign` in electron-builder.yml). There is no signtool.exe
 * on a Mac, so the actual signing is handed to jsign, which implements
 * Authenticode in Java and talks to Certum's cloud HSM over HTTPS.
 *
 * Why CERTUMCLOUD and not PKCS#11: the key lives in Certum's HSM, and the
 * documented way to reach it is SimplySign Desktop, which exposes a virtual
 * smart card through /usr/local/lib/libSimplySignPKCS.dylib. That route needs a
 * GUI app running and logged in for every build, and the dylib's architecture
 * has to match the JVM's. jsign 7.7 added a direct CERTUMCLOUD storetype that
 * speaks Certum's HTTPS API itself, so none of that is needed.
 *
 * Credentials come from the environment and are passed to jsign by NAME, not by
 * value, so the TOTP seed never appears in the process list:
 *
 *   CERTUM_CREDENTIALS   "<certum-account-email>|<totp-seed>"
 *                        The seed is the `secret` parameter of the otpauth://
 *                        URI Certum shows when you set up the authenticator
 *                        app. It is NOT the six-digit code, and it is NOT the
 *                        SimplySign password. If you only ever scanned the QR
 *                        code, re-run the authenticator setup in the Certum
 *                        panel and copy the secret out of the link this time.
 *   CERTUM_ALIAS         optional; certificate common name, or a prefix of its
 *                        SHA-1 fingerprint. Only needed if the account holds
 *                        more than one code signing certificate.
 *   CERTUM_CARD          optional; 16-digit virtual card number. Only needed if
 *                        the account has more than one card.
 *   JSIGN                optional; path to the jsign binary or to a jsign jar.
 *
 * Usage outside electron-builder:
 *   node scripts/sign-windows.mjs --check            preflight, signs nothing
 *   node scripts/sign-windows.mjs path/to/file.exe   sign one file in place
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TIMESTAMP_URL = 'http://time.certum.pl';
const DIGEST = 'SHA-256';
const DEFAULT_NAME = 'Eise';
const DEFAULT_URL = 'https://eise.app';

/**
 * Certum rejects a one-time password it has already seen, and two
 * authentications inside the same 30 second window both fail. jsign avoids that
 * by caching its access token on disk, but the cache is only populated once the
 * FIRST signature has completed: two files signed concurrently would each
 * authenticate from cold, inside the same window, and one of them would lose.
 * electron-builder signs x64 and arm64 from the same process, so this chain is
 * what keeps every call strictly after the previous one.
 */
let signQueue = Promise.resolve();

function serialize(task) {
  const result = signQueue.then(task, task);
  // Keep the chain alive after a failure, otherwise one bad file would reject
  // every subsequent signature with the same error.
  signQueue = result.then(() => {}, () => {});
  return result;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(REPO_ROOT, 'config', 'certum-env.sh');

/**
 * Pull CERTUM_* out of config/certum-env.sh when the environment does not
 * already carry them.
 *
 * `source config/certum-env.sh` only affects the shell it runs in, so running
 * it in one terminal and `npm run electron:build:win` in another fails with
 * "credentials are not set" while the file sits right there, correctly filled
 * in. Loading it here removes that whole class of confusion.
 *
 * The file is PARSED, not executed: it holds a seed that can sign code as Eise,
 * and running it as a shell script to read two variables is more power than
 * this needs. A real environment variable still wins, so CI can override.
 */
let envFileLoaded = false;

function loadEnvFile() {
  if (envFileLoaded) return;
  envFileLoaded = true;
  if (process.env.CERTUM_CREDENTIALS) return;
  if (!existsSync(ENV_FILE)) return;

  let found = false;
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?(CERTUM_[A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1];
    // Strip one layer of matching quotes; anything else is taken literally.
    const value = match[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (!value || process.env[name]) continue;
    process.env[name] = value;
    found = true;
  }
  if (found) console.log(`  credentials loaded from ${path.relative(process.cwd(), ENV_FILE)}`);
}

function readCredentials() {
  loadEnvFile();
  const raw = process.env.CERTUM_CREDENTIALS;
  if (!raw || !raw.trim()) {
    throw new Error(
      'CERTUM_CREDENTIALS is not set, so the Windows build cannot be signed.\n' +
      '  Expected "<certum-account-email>|<totp-seed>".\n' +
      '  The seed is the `secret` value in the otpauth:// link from Certum, not the\n' +
      '  six-digit code and not the SimplySign password.\n' +
      `  Put it in ${path.relative(process.cwd(), ENV_FILE)}, which is read automatically,\n` +
      '  or export it. To build deliberately unsigned artifacts, set EISE_WIN_SIGN_SKIP=1.'
    );
  }
  const [email, ...rest] = raw.split('|');
  const seed = rest.join('|');
  if (!email.includes('@') || !seed) {
    throw new Error(
      'CERTUM_CREDENTIALS is malformed. Expected "<certum-account-email>|<totp-seed>", ' +
      `got ${rest.length === 0 ? 'no "|" separator' : 'an empty seed'}.`
    );
  }
  return { email, seed };
}

/**
 * jsign as a native launcher if Homebrew put one on PATH, otherwise a jar run
 * through java. Resolved once and reused, because probing PATH per file would
 * be a subprocess per signature for no gain.
 */
let cachedRunner = null;

async function resolveJsign() {
  if (cachedRunner) return cachedRunner;

  const override = process.env.JSIGN;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`JSIGN points at ${override}, which does not exist.`);
    }
    cachedRunner = override.endsWith('.jar')
      ? { command: 'java', prefix: ['-jar', override], label: `java -jar ${override}` }
      : { command: override, prefix: [], label: override };
    return cachedRunner;
  }

  const onPath = await which('jsign');
  if (onPath) {
    cachedRunner = { command: onPath, prefix: [], label: onPath };
    return cachedRunner;
  }

  throw new Error(
    'jsign was not found. It is what actually produces the Authenticode signature;\n' +
    '  there is no signtool.exe on macOS.\n' +
    '    brew install jsign\n' +
    '  or download jsign-<version>.jar and point JSIGN at it.'
  );
}

async function which(binary) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { out += chunk; process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(command)} exited with ${code}`));
    });
  });
}

/**
 * Sign one file in place.
 *
 * `--replace` matters: electron-builder hands back files that may already carry
 * a signature (Electron ships some signed stubs, and a rebuilt artifact can be
 * re-signed), and without it jsign would append a second signature rather than
 * supersede the first.
 */
async function signFile(file, { name = DEFAULT_NAME, site = DEFAULT_URL } = {}) {
  readCredentials(); // Validate before spawning anything, for a clearer failure.
  const jsign = await resolveJsign();

  const args = [
    ...jsign.prefix,
    '--storetype', 'CERTUMCLOUD',
    // By name, not by value: the seed would otherwise be visible in `ps`.
    '--storepass', 'env:CERTUM_CREDENTIALS',
    '--alg', DIGEST,
    // Without this jsign defaults to the legacy Authenticode timestamp protocol.
    '--tsmode', 'RFC3161',
    '--tsaurl', TIMESTAMP_URL,
    '--replace',
    '--name', name,
    '--url', site,
  ];
  if (process.env.CERTUM_ALIAS) args.push('--alias', process.env.CERTUM_ALIAS);
  if (process.env.CERTUM_CARD) args.push('--keystore', process.env.CERTUM_CARD);
  args.push(file);

  console.log(`  signing ${path.basename(file)}`);
  await run(jsign.command, args);
}

/**
 * The electron-builder hook. `configuration.path` is the file to sign; `name`
 * and `site` are the product name and homepage, which become the description
 * and URL Windows shows in the UAC prompt.
 */
export async function sign(configuration) {
  if (process.env.EISE_WIN_SIGN_SKIP === '1') {
    console.warn(
      `  NOT SIGNING ${path.basename(configuration.path)} (EISE_WIN_SIGN_SKIP=1). ` +
      'These artifacts must not be published.'
    );
    return;
  }
  return serialize(() => signFile(configuration.path, {
    name: configuration.name || DEFAULT_NAME,
    site: configuration.site || DEFAULT_URL,
  }));
}

export default sign;

async function preflight() {
  const problems = [];
  try {
    const { email } = readCredentials();
    console.log(`  credentials: ${email} (seed present)`);
  } catch (err) {
    problems.push(err.message);
  }
  try {
    const jsign = await resolveJsign();
    console.log(`  jsign: ${jsign.label}`);
    await run(jsign.command, [...jsign.prefix, '--version']).catch(() => {});
  } catch (err) {
    problems.push(err.message);
  }
  if (problems.length) {
    console.error('\nNot ready to sign:\n' + problems.map(p => `- ${p}`).join('\n'));
    process.exitCode = 1;
  } else {
    console.log('\nReady to sign. Nothing was signed by this check.');
  }
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help') {
    console.log('usage: node scripts/sign-windows.mjs [--check | <file>...]');
  } else if (args[0] === '--check') {
    await preflight();
  } else {
    for (const file of args) {
      await serialize(() => signFile(path.resolve(file)));
    }
  }
}
