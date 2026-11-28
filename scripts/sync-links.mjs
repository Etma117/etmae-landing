#!/usr/bin/env node
/**
 * Sincronizador gratuito de Smart Links para Etmae.
 * Fuentes gratuitas sin API key:
 *   1. Apple iTunes Lookup / Search API (Apple Music URL, portada HD, preview 30s, soporte UPC)
 *   2. Deezer Public API (Deezer URL, portada HD, preview 30s, ISRC automático, soporte ISRC)
 * Fuente opcional (si defines ODESLI_API_KEY en tu entorno):
 *   3. Odesli / Songlink API (Spotify, YouTube Music, YouTube, Tidal, Amazon Music, SoundCloud)
 *
 * Uso:
 *   node scripts/sync-links.mjs
 *   node scripts/sync-links.mjs --slug=anything-exe
 *   node scripts/sync-links.mjs --force
 *   node scripts/sync-links.mjs --only-missing
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TRACKS_FILE = path.join(ROOT, 'src', 'data', 'tracks.ts');
const OUTPUT_FILE = path.join(ROOT, 'src', 'data', 'smartlinks.json');

const ITUNES_ARTIST_ID = '1555746074';
const DEEZER_ARTIST_IDS = ['125584812', '281456731'];
const ODESLI_API_KEY = process.env.ODESLI_API_KEY || '';
const SONGPORT_API_KEY = process.env.SONGPORT_API_KEY || '';
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';
const ODESLI_DELAY_MS = 1200;

const PLATFORM_KEYS = [
	'spotify',
	'appleMusic',
	'deezer',
	'itunes',
	'youtube',
	'youtubeMusic',
	'tidal',
	'amazonMusic',
	'soundcloud',
];

const args = process.argv.slice(2);
const force = args.includes('--force');
const onlyMissing = args.includes('--only-missing');
const slugArg = args.find((a) => a.startsWith('--slug='))?.split('=')[1];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(str = '') {
	return str
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/\(.*?\)|\[.*?\]/g, ' ')
		.replace(/\b(extended|mix|version|radio edit|feat\.?|ft\.?)\b/g, ' ')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

function titlesMatch(expected, candidate) {
	const a = normalize(expected);
	const b = normalize(candidate);
	if (!a || !b) return false;
	if (a === b) return true;
	if (b.startsWith(a) || a.startsWith(b)) return true;
	const aNoExe = a.replace(/\bexe\b/g, '').trim();
	const bNoExe = b.replace(/\bexe\b/g, '').trim();
	if (aNoExe && (aNoExe === bNoExe || bNoExe.startsWith(aNoExe))) return true;
	return false;
}

function extractSpotifyTrackId(url = '') {
	const match = url.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-zA-Z0-9]+)/);
	return match ? match[1] : undefined;
}

async function fetchJson(url) {
	try {
		const res = await fetch(url, {
			headers: { 'User-Agent': 'etmae-smartlinks-sync/2.0' },
		});
		if (!res.ok) return null;
		return res.json();
	} catch {
		return null;
	}
}

function parseTracksFromTs(source) {
	const tracks = [];
	const blockRegex = /\{[\s\S]*?slug:\s*'([^']+)'[\s\S]*?title:\s*'([^']+)'[\s\S]*?\n\t\},/g;
	let match;
	while ((match = blockRegex.exec(source)) !== null) {
		const block = match[0];
		const getField = (name) => {
			const m = block.match(new RegExp(`${name}:\\s*'([^']*)'`));
			return m ? m[1] : undefined;
		};
		tracks.push({
			slug: match[1],
			title: match[2],
			year: getField('year'),
			code: getField('code'),
			isrc: getField('isrc'),
			upc: getField('upc'),
			spotifyUrl: getField('spotifyUrl'),
			href: getField('href'),
		});
	}
	return tracks;
}

async function loadItunesCatalog() {
	const [songsData, albumsData] = await Promise.all([
		fetchJson(`https://itunes.apple.com/lookup?id=${ITUNES_ARTIST_ID}&entity=song&limit=200`),
		fetchJson(`https://itunes.apple.com/lookup?id=${ITUNES_ARTIST_ID}&entity=album&limit=100`),
	]);
	const songs = (songsData?.results || []).filter((r) => r.wrapperType === 'track');
	const albums = (albumsData?.results || []).filter((r) => r.wrapperType === 'collection');
	return { songs, albums };
}

async function loadDeezerCatalog() {
	const tracks = [];
	for (const artistId of DEEZER_ARTIST_IDS) {
		const albumsData = await fetchJson(
			`https://api.deezer.com/artist/${artistId}/albums?limit=100`
		);
		const albums = albumsData?.data || [];
		for (const album of albums) {
			const albumTracks = await fetchJson(`https://api.deezer.com/album/${album.id}/tracks?limit=50`);
			for (const t of albumTracks?.data || []) {
				tracks.push({
					id: t.id,
					title: t.title,
					link: t.link,
					preview: t.preview,
					cover: album.cover_xl || album.cover_big,
				});
			}
		}
	}
	return tracks;
}

async function findItunesTrack(track, catalog) {
	if (track.upc) {
		const data = await fetchJson(`https://itunes.apple.com/lookup?upc=${encodeURIComponent(track.upc)}`);
		const item = data?.results?.find((r) => r.wrapperType === 'track' || r.wrapperType === 'collection');
		if (item) {
			const appleMusic = item.trackViewUrl || item.collectionViewUrl;
			return {
				appleMusic,
				itunes: appleMusic
					?.replace('https://music.apple.com/', 'https://itunes.apple.com/')
					.replace(/([?&])uo=4/, '$1app=itunes'),
				previewUrl: item.previewUrl,
				thumbnailUrl: item.artworkUrl100?.replace('100x100bb', '600x600bb'),
			};
		}
	}

	const songMatch = catalog.songs.find((r) => titlesMatch(track.title, r.trackName));
	const albumMatch = !songMatch
		? catalog.albums.find((r) => titlesMatch(track.title, r.collectionName))
		: null;
	const match = songMatch || albumMatch;
	if (!match) return null;

	const appleMusic = match.trackViewUrl || match.collectionViewUrl;
	return {
		appleMusic,
		itunes: appleMusic
			?.replace('https://music.apple.com/', 'https://itunes.apple.com/')
			.replace(/([?&])uo=4/, '$1app=itunes'),
		previewUrl: match.previewUrl,
		thumbnailUrl: match.artworkUrl100?.replace('100x100bb', '600x600bb'),
	};
}

async function getSpotifyToken() {
	if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) return null;
	const creds = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
	const res = await fetch('https://accounts.spotify.com/api/token', {
		method: 'POST',
		headers: {
			Authorization: `Basic ${creds}`,
			'Content-Type': 'application/x-www-form-urlencoded',
		},
		body: 'grant_type=client_credentials',
	});
	if (!res.ok) return null;
	const data = await res.json();
	return data.access_token || null;
}

async function searchSpotifyTrack(track, isrc, token) {
	if (!token) return null;
	const query = isrc ? `isrc:${isrc}` : `artist:Etmae track:${track.title}`;
	const res = await fetch(
		`https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=5`,
		{ headers: { Authorization: `Bearer ${token}` } }
	);
	if (!res.ok) return null;
	const data = await res.json();
	const item = data?.tracks?.items?.[0];
	return item?.external_urls?.spotify || null;
}

async function querySongport(url) {
	if (!SONGPORT_API_KEY || !url) return null;
	try {
		const res = await fetch('https://api.songport.link/v1/convert', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${SONGPORT_API_KEY}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ url }),
		});
		if (!res.ok) return null;
		const data = await res.json();
		const links = data?.links || data?.platforms || {};
		const platforms = {};
		for (const key of PLATFORM_KEYS) {
			if (typeof links[key] === 'string') platforms[key] = links[key];
			else if (links[key]?.url) platforms[key] = links[key].url;
		}
		return platforms;
	} catch {
		return null;
	}
}

async function findDeezerTrack(track, catalog) {
	if (track.isrc) {
		const item = await fetchJson(`https://api.deezer.com/track/isrc:${encodeURIComponent(track.isrc)}`);
		if (item && item.id && !item.error) {
			return {
				deezer: item.link,
				isrc: item.isrc,
				previewUrl: item.preview,
				thumbnailUrl: item.album?.cover_xl || item.album?.cover_big,
			};
		}
	}

	const match = catalog.find((r) => titlesMatch(track.title, r.title));
	if (!match) return null;

	const detail = await fetchJson(`https://api.deezer.com/track/${match.id}`);
	return {
		deezer: detail?.link || match.link,
		isrc: detail?.isrc,
		previewUrl: detail?.preview || match.preview,
		thumbnailUrl: detail?.album?.cover_xl || match.cover,
	};
}

async function queryOdesli(params) {
	if (!ODESLI_API_KEY) return null;
	const qs = new URLSearchParams({ ...params, key: ODESLI_API_KEY });
	const data = await fetchJson(`https://api.odesli.co/v1-alpha.1/links?${qs.toString()}`);
	if (!data?.linksByPlatform) return null;

	const platforms = {};
	for (const key of PLATFORM_KEYS) {
		if (data.linksByPlatform[key]?.url) {
			platforms[key] = data.linksByPlatform[key].url;
		}
	}
	return platforms;
}

async function main() {
	const tsSource = await fs.readFile(TRACKS_FILE, 'utf8');
	const allTracks = parseTracksFromTs(tsSource);

	let existing = {};
	try {
		existing = JSON.parse(await fs.readFile(OUTPUT_FILE, 'utf8'));
	} catch {
		existing = {};
	}

	const targets = allTracks.filter((t) => {
		if (slugArg) return t.slug === slugArg;
		if (onlyMissing) {
			const entry = existing[t.slug];
			return !entry || Object.keys(entry.platforms || {}).length === 0;
		}
		return true;
	});

	console.log(`Cargando catálogo público de Etmae en Apple Music y Deezer...`);
	const [itunesCatalog, deezerCatalog, spotifyToken] = await Promise.all([
		loadItunesCatalog(),
		loadDeezerCatalog(),
		getSpotifyToken(),
	]);
	console.log(
		`Catálogo encontrado -> Apple Music: ${itunesCatalog.songs.length} tracks / ${itunesCatalog.albums.length} álbumes | Deezer: ${deezerCatalog.length} tracks`
	);

	let foundCount = 0;

	for (const track of targets) {
		const prev = existing[track.slug] || {};
		const prevPlatforms = prev.platforms || {};

		if (!force && Object.keys(prevPlatforms).length > 0 && !slugArg) {
			foundCount++;
			continue;
		}

		const [itunes, deezer] = await Promise.all([
			findItunesTrack(track, itunesCatalog),
			findDeezerTrack(track, deezerCatalog),
		]);

		const isrc = track.isrc || deezer?.isrc || prev.isrc;
		const spotifyFromApi = !track.spotifyUrl
			? await searchSpotifyTrack(track, isrc, spotifyToken)
			: null;

		const seedUrl = track.spotifyUrl || spotifyFromApi || deezer?.deezer || itunes?.appleMusic;
		const songportPlatforms = await querySongport(seedUrl);

		let odesliPlatforms = null;
		if (ODESLI_API_KEY) {
			const params = track.spotifyUrl || spotifyFromApi
				? { url: track.spotifyUrl || spotifyFromApi }
				: isrc
					? { platform: 'isrc', type: 'song', id: isrc }
					: track.upc
						? { platform: 'upc', type: 'album', id: track.upc }
						: seedUrl
							? { url: seedUrl }
							: null;
			if (params) {
				await sleep(ODESLI_DELAY_MS);
				odesliPlatforms = await queryOdesli(params);
			}
		}

		const mergedPlatforms = {
			...(odesliPlatforms || {}),
			...(songportPlatforms || {}),
			...(itunes?.appleMusic ? { appleMusic: itunes.appleMusic } : {}),
			...(itunes?.itunes ? { itunes: itunes.itunes } : {}),
			...(deezer?.deezer ? { deezer: deezer.deezer } : {}),
			...(spotifyFromApi ? { spotify: spotifyFromApi } : {}),
			...(track.spotifyUrl ? { spotify: track.spotifyUrl } : {}),
			...(!force ? prevPlatforms : {}),
		};

		const spotifyTrackId = extractSpotifyTrackId(mergedPlatforms.spotify);
		const thumbnailUrl =
			(!force && prev.thumbnailUrl) || itunes?.thumbnailUrl || deezer?.thumbnailUrl;
		const previewUrl = (!force && prev.previewUrl) || itunes?.previewUrl || deezer?.previewUrl;

		const count = Object.keys(mergedPlatforms).length;
		if (count > 0) {
			foundCount++;
			existing[track.slug] = {
				...(isrc ? { isrc } : {}),
				...(spotifyTrackId ? { spotifyTrackId } : {}),
				...(thumbnailUrl ? { thumbnailUrl } : {}),
				...(previewUrl ? { previewUrl } : {}),
				platforms: mergedPlatforms,
				updatedAt: new Date().toISOString().slice(0, 10),
			};
			console.log(
				`  [OK] ${track.title} -> ${Object.keys(mergedPlatforms).join(', ')}${isrc ? ` (ISRC: ${isrc})` : ''}`
			);
		} else {
			console.log(`  [!] ${track.title} -> sin coincidencia automática`);
		}
	}

	await fs.writeFile(OUTPUT_FILE, JSON.stringify(existing, null, 2) + '\n', 'utf8');
	console.log(`\nListo: ${foundCount}/${targets.length} canciones resueltas en src/data/smartlinks.json`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
