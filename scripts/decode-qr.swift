#!/usr/bin/env swift
//
// Decode a QR code from a screenshot, locally.
//
// Written for one specific job: reading the otpauth:// URI out of the QR that
// Certum shows when enrolling the SimplySign authenticator. That URI's `secret`
// parameter is the TOTP seed, and it is the only moment the seed is visible as
// anything other than a picture. Pasting that picture into an online QR decoder
// would hand a stranger the ability to sign code as Eise, which is why this
// exists instead.
//
// Uses Vision, which ships with macOS, so there is nothing to install and
// nothing leaves the machine.
//
//   swift scripts/decode-qr.swift ~/path/to/screenshot.png
//
// For an otpauth:// payload it also prints the ready-made line for
// config/certum-env.sh. See WINDOWS_SIGNING.md.
//
// The seed is printed to the terminal, so it lands in your scrollback. Clear it
// afterwards if that bothers you.

import Foundation
import AppKit
import Vision

let paths = Array(CommandLine.arguments.dropFirst())
guard !paths.isEmpty else {
    FileHandle.standardError.write("usage: swift scripts/decode-qr.swift <image>...\n".data(using: .utf8)!)
    exit(1)
}

func payloads(in path: String) -> [String] {
    guard let image = NSImage(contentsOfFile: path),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        FileHandle.standardError.write("cannot read image: \(path)\n".data(using: .utf8)!)
        return []
    }
    let request = VNDetectBarcodesRequest()
    request.symbologies = [.qr]
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        FileHandle.standardError.write("decode failed: \(error)\n".data(using: .utf8)!)
        return []
    }
    return (request.results ?? []).compactMap { $0.payloadStringValue }
}

/// otpauth://totp/LABEL?secret=...&issuer=...
/// The secret is the seed. Everything else is cosmetic labelling for the app.
func describeOtpAuth(_ payload: String) {
    guard let components = URLComponents(string: payload),
          components.scheme?.lowercased() == "otpauth" else { return }
    let items = components.queryItems ?? []
    func value(_ name: String) -> String? {
        items.first { $0.name.lowercased() == name }?.value
    }
    guard let secret = value("secret") else {
        print("  (otpauth URI with no secret parameter, which is unexpected)")
        return
    }
    let label = components.path.hasPrefix("/")
        ? String(components.path.dropFirst())
        : components.path
    let account = label.contains(":") ? label.split(separator: ":").last.map(String.init) ?? label : label
    print("")
    print("  issuer : \(value("issuer") ?? "(none)")")
    print("  account: \(account.removingPercentEncoding ?? account)")
    print("  seed   : \(secret)")
    if let account = account.removingPercentEncoding, account.contains("@") {
        print("")
        print("  For config/certum-env.sh:")
        print("    export CERTUM_CREDENTIALS=\"\(account)|\(secret)\"")
    } else {
        print("")
        print("  For config/certum-env.sh, with your Certum account email:")
        print("    export CERTUM_CREDENTIALS=\"you@example.com|\(secret)\"")
    }
}

var found = 0
for path in paths {
    for payload in payloads(in: path) {
        found += 1
        print("\(path):")
        print("  \(payload)")
        describeOtpAuth(payload)
    }
}

if found == 0 {
    FileHandle.standardError.write("No QR code found. Try a tighter crop, or a larger screenshot.\n".data(using: .utf8)!)
    exit(2)
}
