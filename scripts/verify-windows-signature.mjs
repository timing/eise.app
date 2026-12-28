#!/usr/bin/env node
/**
 * Check that the Windows artifacts really carry an Authenticode signature.
 *
 * jsign 7.7 has no `verify` command (that lands in 8.0) and there is no
 * signtool.exe on macOS, so this reads the PE itself: data directory entry 4 is
 * the certificate table, and its contents are a WIN_CERTIFICATE wrapping a DER
 * PKCS#7 blob. openssl can print the signer out of that, and the RFC 3161
 * timestamp shows up as a known OID inside the same blob.
 *
 * This is a presence-and-identity check, not a trust-chain validation: it
 * answers "is this signed, by whom, and is it timestamped", which is exactly
 * what goes wrong silently. Whether Windows TRUSTS the chain is a question only
 * Windows can answer, with `signtool verify /pa /v <file>`.
 *
 *   node scripts/verify-windows-signature.mjs                 # this build's artifacts
 *   node scripts/verify-windows-signature.mjs a.exe b.exe     # specific files
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const DIST = path.resolve('electron-dist');

// 1.3.6.1.4.1.311.3.3.1, the Microsoft RFC 3161 counter-signature attribute,
// as it appears DER-encoded. Its presence is what makes a signature outlive the
// certificate: without it, every installer stops validating the day the
// certificate expires.
const RFC3161_OID = Buffer.from([0x06, 0x0a, 0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0x37, 0x03, 0x03, 0x01]);

/** Byte range of the PKCS#7 blob inside a PE file, or null when unsigned. */
function findCertificateTable(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null; // "MZ"
  const peOffset = buf.readUInt32LE(0x3c);
  if (buf.length < peOffset + 24 || buf.readUInt32LE(peOffset) !== 0x00004550) return null; // "PE\0\0"

  const optionalHeader = peOffset + 24;
  const magic = buf.readUInt16LE(optionalHeader);
  // PE32 keeps BaseOfData where PE32+ widens ImageBase, so the data directories
  // sit 16 bytes further along in the 64-bit layout.
  const dataDirectories = optionalHeader + (magic === 0x20b ? 112 : 96);
  const certEntry = dataDirectories + 4 * 8; // entry 4, eight bytes each
  if (buf.length < certEntry + 8) return null;

  // Unlike every other data directory this one holds a FILE offset, not an RVA.
  const offset = buf.readUInt32LE(certEntry);
  const size = buf.readUInt32LE(certEntry + 4);
  if (offset === 0 || size === 0 || offset + size > buf.length) return null;

  // WIN_CERTIFICATE: dwLength (4), wRevision (2), wCertificateType (2), then DER.
  return buf.subarray(offset + 8, offset + size);
}

/**
 * The common name of the LEAF certificate, which is the name Windows shows as
 * the publisher.
 *
 * Picking the first subject openssl prints would be wrong: Certum puts the
 * intermediate CA first, so that reports "Certum Code Signing 2021 CA" for
 * every artifact and would look identical whoever had signed it. The leaf is
 * the one certificate in the chain that is not the issuer of another.
 */
function signerName(der) {
  try {
    const out = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-print_certs', '-noout'], {
      input: der,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const subjects = [];
    const issuers = new Set();
    let pending = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('subject=')) pending = line.slice('subject='.length).trim();
      else if (line.startsWith('issuer=')) {
        issuers.add(line.slice('issuer='.length).trim());
        if (pending) subjects.push(pending);
        pending = null;
      }
    }
    const leaf = subjects.find(subject => !issuers.has(subject)) || subjects[0];
    if (!leaf) return '<no certificate in the chain>';
    const cn = /CN\s*=\s*([^,/\n]+)/.exec(leaf);
    return cn ? cn[1].trim() : leaf;
  } catch (err) {
    return `<openssl could not read the blob: ${err.message.split('\n')[0]}>`;
  }
}

/**
 * The artifacts THIS build produced, read from the manifest electron-builder
 * writes last. Globbing electron-dist/*.exe instead would sweep up every older
 * release still sitting there, all of them unsigned, and fail forever.
 */
function collectTargets(args) {
  if (args.length) return args.map(a => path.resolve(a));

  const manifest = path.join(DIST, 'latest.yml');
  let text;
  try {
    text = readFileSync(manifest, 'utf8');
  } catch {
    console.error(`No ${manifest}. Run the Windows build first.`);
    process.exit(1);
  }
  // A build that did not target Windows leaves the PREVIOUS build's latest.yml
  // in place, and verifying that would report a long-published release as
  // unsigned, which reads as a catastrophe rather than as "nothing was built".
  // electron-builder normalises the version through semver, which drops leading
  // zeros, so 2026.12.09 in package.json is 2026.12.9 here.
  const expected = JSON.parse(readFileSync('package.json', 'utf8')).version
    .split('.').map(Number).join('.');
  const found = /^version:\s*(\S+)\s*$/m.exec(text);
  if (found && found[1] !== expected) {
    console.error(
      `${manifest} is from version ${found[1]}, but this build is ${expected}.\n` +
      'No Windows artifacts were produced by this run. Use `electron-builder --win` ' +
      'or `-mwl`; with no platform flag electron-builder builds the host platform only.'
    );
    process.exit(1);
  }

  const names = [...text.matchAll(/^\s*-\s*url:\s*(\S+\.exe)\s*$/gm)].map(m => m[1]);
  if (!names.length) {
    console.error(`${manifest} lists no .exe artifacts.`);
    process.exit(1);
  }
  return names.map(name => path.join(DIST, name)).filter(file => statSync(file).isFile());
}

const targets = collectTargets(process.argv.slice(2));
if (!targets.length) {
  console.error(`No .exe files found in ${DIST}.`);
  process.exit(1);
}

let failures = 0;
for (const file of targets) {
  const buf = readFileSync(file);
  const der = findCertificateTable(buf);
  if (!der) {
    console.log(`FAIL  ${path.relative(process.cwd(), file)} — not signed`);
    failures++;
    continue;
  }
  const timestamped = der.includes(RFC3161_OID);
  const signer = signerName(der);
  if (!timestamped) {
    console.log(`FAIL  ${path.relative(process.cwd(), file)} — signed by ${signer}, NO RFC 3161 timestamp`);
    failures++;
    continue;
  }
  console.log(`ok    ${path.relative(process.cwd(), file)} — ${signer}, timestamped`);
}

if (failures) {
  console.error(`\n${failures} of ${targets.length} artifacts are not properly signed.`);
  process.exit(1);
}
console.log(`\nAll ${targets.length} artifacts are signed and timestamped.`);
