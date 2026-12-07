// https://nuxt.com/docs/api/configuration/nuxt-config
// also trying to fix this: https://github.com/nuxt/nuxt/issues/22141

import { readFileSync } from 'node:fs';
import { sentryVitePlugin } from '@sentry/vite-plugin';

// Cloudflare Pages sets CF_PAGES_BRANCH during build
const isProduction = process.env.CF_PAGES_BRANCH === 'main';
const robotsContent = isProduction ? 'index, follow' : 'noindex, nofollow';

// Electron builds set EISE_BUILD_TARGET=electron so desktop analytics land in a
// separate site bucket instead of polluting web stats. Note that the desktop
// auto-updater swaps in the web-flavored bundle, so beacon.js also re-checks for
// Electron at runtime and overrides the site id there.
const isElectronBuild = process.env.EISE_BUILD_TARGET === 'electron';

const beaconSite = isElectronBuild
	? 'eise-electron'
	: (isProduction ? 'eise-prod' : 'eise-dev');

// Any Cloudflare build, preview branches included, talks to the deployed edge
// script. Only a genuinely local build gets localhost, because that is the only
// place something is plausibly listening on 8787.
//
// Preview branches used to inherit the localhost endpoint purely because they
// are not `main`. That baked `http://localhost:8787/a` into a public HTTPS page,
// so every preview deploy fired an analytics beacon at a loopback address on
// load and Chrome met the visitor with a permission prompt about reaching
// things on their own device. A scary dialog on a link handed to a bug reporter,
// for a request that could never have been answered anyway.
//
// Separating dev from prod stats is beaconSite's job, not the endpoint's, so
// preview data still lands in the eise-dev bucket.
const isCloudflareBuild = !!process.env.CF_PAGES_BRANCH;
const beaconEndpoint = isProduction || isElectronBuild || isCloudflareBuild
	? 'https://gallery.eise.app/a'
	: 'http://localhost:8787/a';

// Sentry release identifier: prefer Cloudflare's commit SHA, fall back to local git or package version.
const sentryRelease =
	process.env.SENTRY_RELEASE ||
	process.env.CF_PAGES_COMMIT_SHA ||
	process.env.GITHUB_SHA ||
	`local-${Date.now()}`;

// Upload source maps only when the auth token is present at build time.
// Without a token the plugin is a no-op, so local `nuxt generate` still works.
const sentryUploadEnabled = !!process.env.SENTRY_AUTH_TOKEN;

// Shared build-time cache-bust tag used for both beacon.js and runtimeConfig
// buildTimestamp (workers via useWorkerUrl). Same value everywhere so a single
// deploy invalidates them all in lockstep.
const buildTimestamp = Date.now();

// Gallery image pages are prerendered from the sitemap that `pregenerate` has
// already written, rather than from a second call to the gallery API.
//
// This route list is a floor, not the whole set: Nitro also crawls links, so
// pages reachable from /gallery/ get prerendered whether or not they are listed
// here. On 2026-12-05 that is exactly what happened, and the deploy shipped 125
// image pages against a sitemap naming none of them, because the API call in
// pregenerate had timed out. scripts/reconcile-sitemap.mjs now settles the two
// against what is actually in dist, as the last word before the files ship.
//
// Missing or empty file is not an error. `nuxt dev` prerenders nothing, and a
// bare `nuxt generate` without the npm pregenerate step still builds the site,
// just without image pages. They stay reachable either way: config/
// cloudflare_redirects.txt sends any unmatched /gallery/* to the app shell,
// which fetches the image client-side.
function prerenderedGalleryRoutes() {
	try {
		const xml = readFileSync(new URL('./public/sitemap.xml', import.meta.url), 'utf8');
		const routes = [...xml.matchAll(/<loc>https:\/\/eise\.app(\/gallery\/[^<]+)<\/loc>/g)]
			.map(m => m[1])
			.filter(r => r !== '/gallery/');
		if (routes.length) console.log(`[nuxt.config] prerendering ${routes.length} gallery image pages`);
		return routes;
	} catch {
		console.warn('[nuxt.config] no sitemap.xml yet, skipping gallery image prerender');
		return [];
	}
}

export default defineNuxtConfig({
	devtools: { enabled: true },
	hooks: {
		'nitro:config'(nitro) {
			nitro.prerender ||= {};
			nitro.prerender.routes = [...(nitro.prerender.routes || []), ...prerenderedGalleryRoutes()];
		},
	},
	app: {
		head: {
			// No sitewide rel="alternate" type="text/markdown" here: that would
			// claim one file is the Markdown twin of every page. scripts/
			// generate-markdown-routes.mjs injects a per-page one at build time,
			// pointing at that page's own .md. /llms.txt stays discoverable at
			// its conventional root path.
			meta: [
				{ name: 'robots', content: robotsContent },
				{ property: 'og:type', content: 'website' },
				{ property: 'og:site_name', content: 'Eise.app' },
				// JPEG rather than the WebP the carousel uses: every link scraper
				// handles JPEG, and at this size it costs ~250KB.
				{ property: 'og:image', content: 'https://eise.app/screenshot-og.jpg' },
				{ property: 'og:image:width', content: '1600' },
				{ property: 'og:image:height', content: '1192' },
				{ property: 'og:image:alt', content: 'Eise.app - Browser-based planetary image stacker for astrophotography' },
				{ name: 'twitter:card', content: 'summary_large_image' },
				{ name: 'twitter:image', content: 'https://eise.app/screenshot-og.jpg' },
			],
			script: [
				{
					// Query-string bust so a new deploy = new URL. Cloudflare and
					// browsers both key by query string, so returning visitors don't
					// stay on the stale copy for max-age (currently 5min per
					// config/cloudflare_headers.txt). Same buildTimestamp workers use.
					src: `/beacon.js?v=${buildTimestamp}`,
					async: true,
					defer: true,
					'data-endpoint': beaconEndpoint,
					'data-site': beaconSite,
				}
			],
		}
	},
	router: {
		options: {
			trailingSlash: false
		}
	},
	experimental: {
		// Reload the app when a route-chunk load fails (stale bundle after a deploy).
		// Fires the app:chunkError hook and triggers reload automatically.
		emitRouteChunkError: 'automatic'
	},
	runtimeConfig: {
		public: {
			buildTimestamp, // Unix timestamp in ms, shared with beacon.js script tag
			sentryRelease
		}
	},
	plugins: [
		'~/plugins/reload-on-stale-chunk.client.js',
		'~/plugins/sentry.client.js',
		'~/plugins/ffmpeg.js',
		{src: '~/plugins/opencv.js', mode: 'client'}
	],
	// see https://github.com/nuxt/nuxt/issues/22141
	routeRules: {
		'/': {
			headers: {
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Opener-Policy': 'same-origin'
			}
		}
	},
	vite: {
		optimizeDeps: {
			include: ['@ffmpeg/ffmpeg']
		},
		server: {
			headers: {
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Opener-Policy': 'same-origin'
			}
		},
		build: {
			sourcemap: true // Enable source maps for better Sentry stack traces
		},
		plugins: [
			sentryVitePlugin({
				disable: !sentryUploadEnabled,
				org: process.env.SENTRY_ORG || 'eiseapp',
				project: process.env.SENTRY_PROJECT || 'eise',
				authToken: process.env.SENTRY_AUTH_TOKEN,
				release: { name: sentryRelease },
				sourcemaps: {
					filesToDeleteAfterUpload: ['dist/**/*.map', '.output/**/*.map']
				},
				telemetry: false
			})
		]
	}/*,
	serverMiddleware: [
		'~/server/middleware/headers.ts',
	]*/
})
