# Signing the Windows build

Eise's Windows installers are signed with a Certum **Code Signing in the Cloud**
(SimplySign) certificate, from this Mac, as part of the normal build. Nothing
has to be done by hand once the one-time setup below is in place.

## How it works

There is no `signtool.exe` on macOS, so electron-builder is pointed at a custom
hook instead:

```
electron-builder.yml      win.signtoolOptions.sign -> ./scripts/sign-windows.mjs
scripts/sign-windows.mjs  calls jsign, once per file, serialised
jsign                     speaks Certum's HTTPS API; the key never leaves their HSM
```

The signature is SHA-256 and carries an RFC 3161 timestamp from
`http://time.certum.pl`. The timestamp is what makes an installer keep
validating after the certificate expires; without it every download turns into
an "unknown publisher" warning on expiry day.

`scripts/verify-windows-signature.mjs` runs at the end of the build and fails it
if anything came out unsigned or untimestamped. It reads the PE certificate
table directly rather than trusting the build log.

### Why not SimplySign Desktop and PKCS#11

Certum's documented route is the SimplySign Desktop app, which exposes the cloud
key as a virtual smart card through `/usr/local/lib/libSimplySignPKCS.dylib`.
That needs a GUI app running and logged in for every build, and the dylib's
architecture has to match the JVM's, which is a known trap on Apple Silicon.
jsign 7.7 added a `CERTUMCLOUD` storetype that talks to Certum directly over
HTTPS, so none of that is involved.

## One-time setup

### 1. Get the TOTP seed

jsign authenticates to Certum by generating the six-digit code itself, so it
needs the **seed**, not a code. The seed is the `secret` parameter of the
`otpauth://` URI Certum shows when you set up an authenticator app:

```
otpauth://totp/SimplySign:you@example.com?secret=THISPART&issuer=Certum
```

The enrolment page may offer a **Decode** button next to the QR. That hands you
the URI as text and is the easiest route by far. Otherwise screenshot the QR and
decode it locally:

```bash
swift scripts/decode-qr.swift <screenshot.png>
```

That prints the URI, the seed, and the finished `CERTUM_CREDENTIALS` line. It
uses the Vision framework built into macOS, so nothing is installed and nothing
leaves the machine. Never paste the QR into an online decoder; whoever runs it
can then sign code as Eise.

Scanning the QR with the phone app as well is fine and worth doing. A TOTP seed
can live in any number of generators at once, and they all produce the same
code. You need the app for the Certum panel and at renewal.

If you only ever scanned the QR and kept no copy, the seed is gone: it cannot be
read back out of the app. Certum support can reset the seed and issue a fresh
activation, by the form in the Administration panel or on +48 91 4801 340. A
reset invalidates the old seed, so `config/certum-env.sh` and the phone app both
have to be redone together.

This seed is equivalent to a key to the certificate. It belongs in
`config/certum-env.sh`, which is gitignored; this repo is public.

### 2. Install jsign

```bash
brew install jsign
```

### 3. Create `config/certum-env.sh`

```bash
export CERTUM_CREDENTIALS="you@example.com|THESEEDFROMSTEP1"
# Only needed if the Certum account holds more than one code signing
# certificate. Common name, or a prefix of the SHA-1 fingerprint.
# export CERTUM_ALIAS="Tijmen ..."
# Only needed if the account has more than one virtual card (16 digits).
# export CERTUM_CARD="..."
```

```bash
chmod 600 config/certum-env.sh
```

### 4. Check it

```bash
npm run sign:win:check
```

The build reads `config/certum-env.sh` by itself, so there is nothing to
source. An exported `CERTUM_CREDENTIALS` still wins if one is set, which is
what CI would use.

This validates the credentials and finds jsign. It signs nothing and makes no
network call, so it cannot burn a one-time password.

## Building

```bash
npm run electron:build:win
```

Every file is signed as it is produced, and the build ends with a verification
pass listing each artifact, its signer and whether it is timestamped. To produce
deliberately unsigned artifacts for a local test, set `EISE_WIN_SIGN_SKIP=1`;
the hook refuses to run silently unsigned otherwise, because an unsigned
installer looks completely normal until it reaches a user.

## Proving the credentials before a full build

The preflight makes no network call, so the first real authentication happens on
the first signature. To test that round trip without waiting out an installer
build, sign a throwaway file:

```bash
cp ~/Library/Caches/electron-builder/winCodeSign/winCodeSign-2.6.0/rcedit-x64.exe /tmp/probe.exe
node scripts/sign-windows.mjs /tmp/probe.exe
node scripts/verify-windows-signature.mjs /tmp/probe.exe
```

That is one round trip to Certum, and the verifier names the signer and confirms
the timestamp landed.

## Checking an installer afterwards

```bash
node scripts/verify-windows-signature.mjs electron-dist/Eise-<version>-win-x64.exe
```

That reports who signed it and whether it is timestamped. It does **not** say
whether Windows trusts the chain; only Windows can answer that, with
`signtool verify /pa /v <file>` on a real machine.

## What signing does and does not fix

It removes the "unknown publisher" line from the Windows SmartScreen dialog and
replaces it with the certificate's name, which is **Tijmen Ruizendaal Holding
B.V.**, not Eise. That is the validated legal entity and it is not a signing
parameter; changing it would mean a reissued certificate naming a registered
trade name. Decided on 2026-12-28 to keep the holding name. Do not revisit it
casually after the first signed release: a reissued certificate is a new
certificate, SmartScreen reputation is bound to the certificate, and swapping
would restart the warm-up from zero.

"Eise" is not absent from the signature. It is embedded as the Authenticode
program name, with `https://eise.app` as the more-info URL, so it appears in
the UAC prompt and in the installer's filename. On a standard (OV) certificate
SmartScreen reputation still starts at zero and builds as downloads accumulate,
so the dialog itself does not disappear on the first signed release. An EV
certificate is what skips that warm-up; this is not one.

It has no effect on the in-place updater, which only ever replaces web assets
inside the user's profile and never touches the signed binary.

## When something goes wrong

**"authentication failed" or an OTP error.** Certum accepts a one-time password
once, and two authentications inside the same 30-second window both fail. jsign
caches its access token on disk for 30 minutes to avoid this, and
`scripts/sign-windows.mjs` serialises every signature so the first call warms
that cache before any other starts. If you hit it anyway, wait a full minute
rather than retrying immediately.

**jsign lists several aliases and stops.** The account holds more than one
certificate. Set `CERTUM_ALIAS` to the common name shown in that list.

**A build takes noticeably longer than before.** Each signature is a round trip
to Certum's HSM, and a Windows build signs the app executable, the uninstaller
and each installer. That is expected.
