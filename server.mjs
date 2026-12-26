#!/usr/bin/env node
/**
 * Movie Scene Map MCP server: a remote Model Context Protocol endpoint over the
 * filming-location atlas (https://moviescenemap.com/mcp). It was named FilmMap
 * until 2026-11-05; the service and the log prefix keep the old name
 * (filmmap-mcp), because renaming them moves nothing a client sees. The GitHub
 * repository is Flightmussy/moviescenemap-mcp since 2026-11-26.
 *
 * Zero dependencies by design (the pattern is shared with the sister atlases):
 * it implements the MCP Streamable HTTP transport (stateless mode) directly —
 * JSON-RPC over POST — so the VPS needs nothing but Node ≥ 18 and the
 * atlas-compact.json the site already deploys under /data/. Read-only; no
 * sessions, no auth, CORS open (facts from Wikidata, CC0).
 *
 * Spec: modelcontextprotocol.io. TWO ERAS ON ONE ENDPOINT (the spec's "dual-era" server, since 1.4.0):
 *   - the handshake revisions 2024-11-05, 2025-03-26, 2025-06-18 and 2025-11-25: a client opens with
 *     `initialize` (its version is echoed when it is one of these, else 2025-11-25 is offered) and is answered
 *     exactly as before 1.4.0, byte for byte;
 *   - revision 2026-07-28, which has no handshake and no session: every request names its version and the
 *     client's capabilities in `params._meta`, HTTP mirrors version, method and tool name into headers, a client
 *     may ask `server/discover` first, and every result says `resultType`. See "Revision 2026-07-28" below.
 *   POST /mcp  JSON-RPC request  → application/json response
 *   POST /mcp  notification      → 202 empty
 *   POST /mcp  naming a version this server does not speak → 400, UnsupportedProtocolVersion (-32022) with the
 *              list of the versions it does speak
 *   GET/DELETE /mcp              → 405 (no server-initiated streams)
 *   GET  /mcp/server-card, /.well-known/ai-catalog.json, /search?q=…
 *                                → plain documents beside the protocol (1.7.0): the server card, the AI catalog
 *                                  and a page of search results; see "Plain addresses" below
 *
 * DIRECTORY READINESS (2026-11-05, the maker: "make it 100% proper"). Claude's
 * Connectors Directory refuses a tool without a `readOnlyHint` or
 * `destructiveHint`; every tool here now carries the full set of annotations
 * (read only, not destructive, idempotent, closed world: it reads one local
 * file). Successful calls also return `structuredContent` beside the JSON text,
 * as the 2025-06-18 revision asks of a server that has structured results.
 * `mcp/conformance.mjs` checks every rule above against a running server.
 *
 * ⚠ THE ONE RULE THIS FILE EXISTS TO PROTECT. A film or a series is placed by
 * where it was **filmed** (Wikidata P915). A video game is filmed nowhere, and
 * neither is an anime or a manga, so all three are placed by where they are
 * **set** (P840). An
 * assistant that reads one of those pins
 * as a filming location publishes a false claim, and it will only know the
 * difference if we tell it — so every record this server returns carries an
 * explicit `relation` field, every tool description says it, and the
 * `initialize` instructions say it first. Do not "simplify" that away.
 *
 * Two transports over the same dispatch (handleRpc), pick one:
 *   HTTP (default) — the hosted endpoint the VPS runs.
 *   stdio (--stdio) — newline-delimited JSON-RPC on stdin/stdout, for clients
 *     that spawn the server locally. Logs go to stderr there: anything on
 *     stdout that is not an MCP message corrupts the stream.
 *
 * Run:  ATLAS_JSON=/var/www/screenatlas/data/atlas-compact.json PORT=8896 node server.mjs
 *       ATLAS_JSON=./atlas-compact.json node server.mjs --stdio
 *       node server.mjs --stdio      (away from the site, since 1.6.2: a start that finds no data file fetches
 *                                     the public copy once and keeps it; see fetchAtlasOnce)
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.PORT || 8896)
const HOST = process.env.HOST || '127.0.0.1'
// Data file: env override, else the VPS path, else the built copy in dist/ so
// `node mcp/server.mjs` works straight out of a clone after a build, else a copy
// that lies beside this file or that an earlier start fetched (1.6.2).
const SITE_TREE = '/var/www/screenatlas'
const BESIDE_DATA = fileURLToPath(new URL('./atlas-compact.json', import.meta.url))
const TMP_DATA = join(tmpdir(), 'moviescenemap-mcp', 'atlas-compact.json')
const DATA_CANDIDATES = [
  process.env.ATLAS_JSON,
  `${SITE_TREE}/data/atlas-compact.json`,
  fileURLToPath(new URL('../dist/data/atlas-compact.json', import.meta.url)),
  BESIDE_DATA,
  TMP_DATA,
].filter(Boolean)
const exists = (p) => {
  try {
    statSync(p)
    return true
  } catch {
    return false
  }
}
let DATA = DATA_CANDIDATES.find(exists) ?? DATA_CANDIDATES[0]
const SITE_URL = 'https://moviescenemap.com'
/** The site's own icons, for clients that draw one beside the server's name
 *  (serverInfo.icons, 2025-11-25): the scalable mark and the 180 px tile. */
const SERVER_ICONS = [
  { src: `${SITE_URL}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
  { src: `${SITE_URL}/apple-touch-icon.png`, mimeType: 'image/png', sizes: ['180x180'] },
]
// 2025-11-25 asks nothing new of a stateless, read only, tools only server: its
// additions are optional (icons, a description in serverInfo) or for features
// this server does not offer (tasks, elicitation, sampling with tools, OAuth).
const PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
const LATEST = '2025-11-25'
/**
 * Revision 2026-07-28 (final on 28 July 2026; read 3 Dec 2026: the changelog, Versioning and Compatibility,
 * Streamable HTTP, Discovery, Caching). What it asks of a stateless, read only, tools only server, all of it here:
 *   - no `initialize`: a request carries `params._meta["io.modelcontextprotocol/protocolVersion"]` and
 *     `["io.modelcontextprotocol/clientCapabilities"]`; one that lacks either is refused with -32602 (HTTP 400);
 *   - HTTP: the header MCP-Protocol-Version must equal the version in `_meta`, Mcp-Method the method, and for
 *     tools/call Mcp-Name the tool's name (plain, or `=?base64?…?=`); a missing or differing header is refused
 *     with HeaderMismatch, -32020 (HTTP 400);
 *   - a version this server does not speak: UnsupportedProtocolVersion, -32022 (HTTP 400), whose `data` lists the
 *     versions it does speak. That body is what tells a client of both eras that this server is of both;
 *   - `server/discover` MUST be answered: the versions, the capabilities, the instructions;
 *   - an unknown method: -32601 with HTTP 404 (`ping` among them: this revision has none);
 *   - every result carries `resultType: "complete"`, the server's name and version in `_meta`, and for
 *     `server/discover` and `tools/list` the caching hints `ttlMs` and `cacheScope`.
 * Why (3 Dec 2026, press/verify/2026-12-03-search-after-hotfixes/README.md section 3c): the newer clients try this
 * revision first. Until 1.4.0 this server answered them 400 with a message they do not know, about one in four of
 * Claude's requests, and they fell back to `initialize`. A client that drops the fallback would not get in at all.
 */
const MODERN = new Set(['2026-07-28'])
/** Every version this server speaks, newest first: the answer to `server/discover` and to a version it does not speak. */
const SUPPORTED = [...MODERN, ...PROTOCOLS]
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
const META_SERVER = 'io.modelcontextprotocol/serverInfo'
/** How long a client may keep `server/discover` and `tools/list` (the tools change with a release of this file,
 *  the counts in their descriptions with a build of the site): an hour, for anyone (nothing here is a user's own). */
const TTL_MS = 3_600_000
const ERR_HEADER_MISMATCH = -32020
const ERR_UNSUPPORTED_VERSION = -32022
// 1.1.0 (2026-08-21): place records carry the photograph's author and licence
// when atlas-compact.json ships `photoCredits` (scripts/fetch-photo-credits.mjs).
// 1.2.0 (2026-11-05): the name Movie Scene Map, tool annotations, structuredContent,
// protocol 2025-11-25, the MCP-Protocol-Version check, and a two letter country
// argument matched as an ISO code only (see matchesCountry).
// 1.2.1 (2026-11-05): locations_near refuses a latitude or longitude out of range.
// 1.2.2 (2026-11-05): a production gets a page link only when the site has that page (livePage).
// 1.2.3 (2026-11-05): tool descriptions are plain facts, with no instruction to the model, no other tool's
// name and no dash (Claude's directory policy); that guidance lives in the instructions.
// 1.2.4 (in the source since 2026-11-29, released with the next site build at the owner's word): the count
// recorded_at_country_level_only is the productions NO source places finer than a country (it was every production
// for which Wikidata alone names only a country, three of four of which Wikipedia or a published source places);
// wikidata_country_level_only gives that older figure with its split; a countries_only note that fits the
// production; and the count of places the site holds from published sources (published_places_on_site), which no
// tool returns yet. No tool, argument or description changed. NEVER RELEASED: 1.3.0 below took its place the same day.
// 1.3.0 (in the source since 2026-11-29, released with the next site build at the owner's word; his answer to
// "should the data service also return the places that published sources name?": "yes"): where_was_it_filmed
// returns those places in published_places, each with the sources that name it (publisher, kind of record, link,
// date); what_was_filmed_here returns the productions such a source puts at the place in
// filmed_here_per_published_sources; a place carries productions_per_published_sources; get_statistics counts the
// stream. The two tools' descriptions each gained one sentence of fact, and the instructions say how to quote such
// a place ("per" its publisher). 1.2.4's fields published_places_on_site and "This tool does not return them" are
// gone with it; no client ever saw them. NEVER RELEASED on its own: 1.4.0 below carries it.
// 1.4.0 (in the source since 2026-12-03, released at the owner's word; his "Yes, prepare it" of that day): protocol
// revision 2026-07-28 beside the four handshake revisions (see MODERN above). No tool, argument or description
// changed, and a client that opens with `initialize` is answered byte for byte as by 1.3.0 except for this number.
// One answer changed for every client: a version header this server does not speak now draws
// UnsupportedProtocolVersion (-32022) with the list of versions in `data`, where it drew -32600 with the list in
// the message.
// Keep equal to "version" in mcp/server.json: the registry keys on it.
// In the source since 12 Dec 2026, for the release that ships with the next build of the site (its number is set
// then): the twelve kinds of place of the site (CATEGORIES below) in place of the eight groups, no fictional places
// (the site moved their productions onto the real places they stand on), and three levels of fame, Iconic, Known
// and Unknown, read per place from the data file (`tiers`), in the one order of places by the most famous scene
// (`ranks`); the descriptions of search_locations and top_locations say so. A production that stands on a real place
// through an invented one (Grand Theft Auto III on New York City, for Liberty City) says so in every answer that
// pairs the two (`invented_setting`, `invented_setting_note`, from the data file's `invented`).
// 1.5.0 (13 Dec 2026, the number of the release above, set with the build of that day): the area dots told as what
// they are. The instructions no longer say the whole countries and regions "carry nothing but video-game settings"
// (they carry films and series too since that build) and give their counts from the data; get_statistics counts the
// films and series recorded only as a whole area as the films page does, and says they stand on the area's dot; a
// production whose every place is an area dot carries `area_only_note`; an animated film or series is told as set,
// not filmed (`isSet`, the data file's `dr`), as its page on the site tells it. Checked against the build of 13 Dec:
// press/next-build-2026-12/search-check-2026-12-13/mcp-old-vs-new.md.
// 1.6.0 (20 Dec 2026, in the source; live at the owner's word): prompts and resources beside the eight tools, which
// are unchanged. Three prompts (where a production was filmed, what was filmed at a place, what lies near a place),
// each one user message that asks the question and repeats the two rules for quoting the data. Four resources
// (moviescenemap://guide, //statistics, //countries, //vocabulary): the instructions as a document, the two overviews
// computed from the data file when read, and the values the filters take. Both eras: the handshake revisions answer prompts/list, prompts/get, resources/list,
// resources/templates/list (empty) and resources/read, and `initialize` now declares the three capabilities; revision
// 2026-07-28 answers the same with resultType and the caching hints, and asks Mcp-Name for prompts/get (the name)
// and resources/read (the address), as its transport page says.
// 1.6.2 (26 Dec 2026): a start away from the site that finds no data file fetches the public copy once and keeps it
// (fetchAtlasOnce, below). Nothing a client sees changes: the same tools, prompts, resources and answers. On the
// site's own machine nothing changes at all, the file is there and nothing is fetched.
// The number 1.6.1 was never this file's: one directory gave it to its own rebuild of 1.6.0 on 23 Dec 2026, so the
// version after 1.6.0 is 1.6.2, and the number means the same thing everywhere.
// 1.7.0 (26 Dec 2026): three plain addresses beside the protocol, and names found more forgivingly.
// (1) GET <endpoint>/server-card answers the MCP Server Card (SEP-2127) and GET /.well-known/ai-catalog.json the AI
// Catalog that points at it: where this server is and which revisions it speaks, for a client that has only the
// domain. (2) GET /search?q=<words> answers a page of results for readers and assistants that have only a web
// address to go by. (3) A name is matched with its punctuation set aside as well ("winters bone" finds "Winter's
// Bone"), and a year after a title picks the production of that year ("dune 1984"). The kind `manga`, which the
// schema of search_productions has named all along, is no longer refused. No tool, description or field changed.
// 1.8.0 (26 Dec 2026): the eight other languages of the site. (1) A production and a place are found under the
// name the German, Spanish, French, Italian, Japanese, Korean, Polish or Portuguese edition shows ("Der Pate",
// "Le Parrain", "El padrino"), from names-i18n.json beside this file; what an English name found before, it finds
// as before. (2) Six tools take an optional `language`: the productions and places of the answer then carry
// `local_name`, the name that edition shows, and every link to a page of the site leads to that edition. Without
// it an answer is what it was. (3) GET /<language>/search?q= answers the page of results in that language.
// 1.8.1 (26 Dec 2026): a country is found by its name in the site's eight other languages ("Deutschland", "Japon")
// and by a few common names the data does not use ("USA", "Türkiye", "Holland", "Czechia"). A country that is
// none gives an empty list, as before.
// 1.8.2 (26 Dec 2026), what a check of every name and link in the eight languages found. (1) Asked with a language,
// a name is looked for among that language's names and the English ones together, the best known first: in German
// "Rambo" is First Blood (1982), which bears the name there, and no longer the less known film of 2008 whose
// English name it is. Without a language nothing changes. (2) With a language every production and place carries local_name, also where
// the edition shows the English name: the instructions said "every", and it was true only where the names differ.
// (3) The table of names is made by the page builder's own rule (mcp/build-names.mjs), which adds the few
// productions that have a page and no dot of their own.
const VERSION = '1.8.2'
const STDIO = process.argv.includes('--stdio')

// On stdio, stdout carries the protocol — every log line must go to stderr.
const log = (...a) => (STDIO ? console.error(...a) : console.log(...a))

/* ── Mirrors of src/data/locationsCore.ts — keep in sync ────────────────────
 * Duplicated rather than imported because this file runs on the VPS with no
 * build step and no TypeScript. Every value below is a copy; if one changes
 * there, change it here. The same trade the sibling atlases make.
 */
// The twelve kinds since 12 Dec 2026 (scripts/place-kinds.mjs), each with the label its card shows.
const CATEGORIES = {
  studio: { label: 'Studio', slug: 'studios' },
  landmark: { label: 'Landmark', slug: 'landmarks' },
  castle: { label: 'Castle', slug: 'castles' },
  palace: { label: 'Palace', slug: 'palaces' },
  nature: { label: 'Nature', slug: 'landscapes' },
  street: { label: 'Street', slug: 'streets' },
  square: { label: 'Square', slug: 'squares' },
  neighbourhood: { label: 'Neighbourhood', slug: 'neighbourhoods' },
  city: { label: 'City', slug: 'cities' },
  town: { label: 'Town', slug: 'towns' },
  country: { label: 'Country', slug: 'countries' },
  region: { label: 'Region', slug: 'regions' },
  // Mirrors CATEGORY_META in src/data/locationsCore.ts and was missing until
  // 2026-08-30, which cost two things: `by_category` in get_statistics is built
  // from these keys, so 31 locations were absent from a breakdown that is meant
  // to account for all of them, and search_locations rejected `fiction` as an
  // unknown category while the atlas ships 31 of them and a /fictional/ hub.
  // Gone again on 12 Dec 2026 with the fictional places themselves: the site links their productions to the real
  // places they stand on, and holds no place of that kind.
}
const CATEGORY_KEYS = Object.keys(CATEGORIES)
const CATEGORY_BY_ANY = new Map()
for (const [key, m] of Object.entries(CATEGORIES)) {
  CATEGORY_BY_ANY.set(key, key)
  CATEGORY_BY_ANY.set(m.slug, key)
}
const MEDIUM_LABEL = { film: 'film', tv: 'series', game: 'video game', anime: 'anime', manga: 'manga' }
/**
 * Fame bands, read from the data file rather than restated here.
 *
 * They used to be three literals in this line, copied from locationsCore, and
 * they were a rank cut: `rank <= 100 ? 'iconic' : …`. Two things were wrong with
 * that. The copy went stale the moment the site's bands changed, so this server
 * would have answered `iconic` for places the site called `renowned`; and a rank
 * cut moves under you every time the atlas grows, which is why the site stopped
 * using one on 2026-08-08. The band is now a language count on the best
 * production at the place, and the thresholds ride along in atlas-compact.json.
 *
 * ⚠ The fallback below is NOT the old rank shape, and must never be "restored"
 * to it. It is today's star thresholds, repeated here only for the window
 * between installing this file and shipping a data file that carries the field.
 * The old cuts were 100 / 400 / 1,200 and they were RANKS; feeding a rank
 * boundary to `tierOf`, which now receives a language count, would band every
 * location in the atlas wrong and quietly.
 */
/*
 * Three levels since 12 Dec 2026 (Iconic, Known, Unknown, under the keys iconic, renowned, deepcut): each place's
 * level travels in the data file (`tiers`, an index into TIER_ORDER), worked out on the site from the one order of
 * places by the most famous scene. The star rule below is only for a data file older than that.
 */
const TIER_ORDER = ['iconic', 'renowned', 'deepcut']
const FALLBACK_TIERS = { iconic: 85, renowned: 60, deepcut: 0 }
let tierCuts = FALLBACK_TIERS
const tierOf = (star) => (star >= tierCuts.iconic ? 'iconic' : star >= tierCuts.renowned ? 'renowned' : 'deepcut')
const starOf = (loc) => {
  let best = 0
  for (const t of loc.titles) if ((t.sitelinks ?? 0) > best) best = t.sitelinks ?? 0
  for (const t of loc.wikiTitles) if ((t.sitelinks ?? 0) > best) best = t.sitelinks ?? 0
  return best
}
const COUNTRY_DISPLAY = {
  "People's Republic of China": 'China',
  'Kingdom of the Netherlands': 'Netherlands',
  'Republic of Ireland': 'Ireland',
}
const CHAR_MAP = { ı: 'i', ø: 'o', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ł: 'l', þ: 'th', ð: 'd', ŋ: 'n' }
const slugify = (v) =>
  String(v)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[ıøđßæœłþðŋ]/g, (ch) => CHAR_MAP[ch] ?? ch)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
const COMMONS = 'https://commons.wikimedia.org/wiki/Special:FilePath/'
const ENWIKI = 'https://en.wikipedia.org/wiki/'
// Two columns store '' for "derive it from the name"; on wiki, null additionally
// means "there is no article", which is why they cannot share a sentinel.
const thickSlug = (stored, name) => stored || slugify(name)
const thickWiki = (stored, name) => (stored === null ? null : `${ENWIKI}${stored || name.replace(/ /g, '_')}`)
/**
 * Where a Wikipedia-evidence claim came from, and the link that backs it.
 *
 * ⚠ A hand copy of `wikiEvidence*` in src/data/locationsCore.ts, because this
 * server is deliberately dependency-free — it reads the published JSON and
 * imports nothing from the app. Keep the two in step; the grammar is documented
 * once, there. `#en:` / `#ja:` lead a setting category; the wiki prefix is part
 * of the test because a section heading really can begin with a bare `#`.
 */
const wikiCat = (section) =>
  /^#(en|ja):/.test(section ?? '')
    ? { wiki: section.slice(1, 3), name: section.slice(4) === '*' ? null : section.slice(4) }
    : null
/**
 * The third token shape (2026-09-09): `@de:Drehorte`, a filming locations
 * section of ANOTHER edition's article. The English names of the nine
 * editions the harvester reads; a hand copy of EDITION_NAMES in
 * src/data/locationsCore.ts.
 */
const EDITION_NAMES = {
  ja: 'Japanese', it: 'Italian', de: 'German', es: 'Spanish', fr: 'French', cs: 'Czech', pl: 'Polish', sv: 'Swedish', ko: 'Korean',
  // Seventeen more since 2026-09-13; keep in step with EDITION_NAMES in src/data/locationsCore.ts.
  ru: 'Russian', pt: 'Portuguese', fa: 'Persian', nl: 'Dutch', uk: 'Ukrainian', zh: 'Chinese', ar: 'Arabic', ca: 'Catalan',
  fi: 'Finnish', id: 'Indonesian', tr: 'Turkish', he: 'Hebrew', hu: 'Hungarian', no: 'Norwegian', da: 'Danish', ro: 'Romanian', el: 'Greek',
}
const wikiOther = (section) => {
  const m = /^@([a-z]{2}):/.exec(section ?? '')
  return m ? { wiki: m[1], section: section.slice(m[0].length) } : null
}
const fragmentOf = (section) => section.replace(/%/g, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F')
const wikiEvidencePhrase = (t) => {
  const cat = wikiCat(t.wikiSection)
  if (cat) {
    const where = cat.wiki === 'ja' ? 'Japanese Wikipedia' : 'Wikipedia'
    return cat.name ? `${where}'s "${cat.name}" category` : `${where}'s setting categories`
  }
  const other = wikiOther(t.wikiSection)
  // `lead` (2026-09-13): the prose above the first heading, so the article itself.
  if (other) return other.section === 'lead' ? `${EDITION_NAMES[other.wiki] ?? other.wiki} Wikipedia's article` : `${EDITION_NAMES[other.wiki] ?? other.wiki} Wikipedia's "${other.section.replace(/_/g, ' ')}" section`
  return t.wikiSection ? `its article's "${t.wikiSection.replace(/_/g, ' ')}" section` : 'its article'
}
const wikiEvidenceHref = (t) => {
  const cat = wikiCat(t.wikiSection)
  if (cat) {
    if (!cat.name) return cat.wiki === 'en' ? t.wiki : null
    const base = cat.wiki === 'en' ? 'https://en.wikipedia.org' : 'https://ja.wikipedia.org'
    return `${base}/wiki/${encodeURIComponent(`Category:${cat.name}`.replace(/ /g, '_'))}`
  }
  const other = wikiOther(t.wikiSection)
  if (other) {
    // The section on that edition's own article, or nothing: the English
    // article does not carry the claim.
    const article = t.wikiArticles?.[other.wiki]
    if (!article) return null
    const page = `https://${other.wiki}.wikipedia.org/wiki/${encodeURIComponent(article.replace(/ /g, '_'))}`
    return other.section === 'lead' ? page : `${page}#${fragmentOf(other.section)}`
  }
  if (!t.wiki || !t.wikiSection) return t.wiki
  // `#`, `%` and `?` cannot travel raw inside a fragment — the hand copy of
  // fragmentOf() in src/data/locationsCore.ts; keep the two in step.
  return `${t.wiki}#${fragmentOf(t.wikiSection)}`
}

/**
 * What a filled `countries_only` list means for THIS production. Until 1.2.4 one sentence stood under every such
 * list, "They are not pinned, and nothing finer is known", also above a list of places from Wikipedia in the same
 * answer and for a production a published source places. The list itself has not changed: it is what Wikidata
 * records too coarsely to put on a map.
 */
function countriesOnlyNote(t) {
  const base = 'Wikidata records the production in these places at a resolution too coarse to put on a map, so they are not pinned.'
  if (t.wikiLocations.length) return `${base} Finer places come from Wikipedia: see wiki_places.`
  if (t.publishedPlaces.length) return `${base} Finer places come from published sources: see published_places.`
  if (t.locations.length) return `${base} The places listed above are all that is recorded more finely.`
  return `${base} No source this atlas reads names anything finer.`
}

/** A game, an anime or a manga is SET here; everything else was FILMED here. The
 *  single test, and it is the one thing in this file that must never drift: all
 *  three are drawn or rendered, so none was filmed anywhere. */
const isGame = (t) => t.kind === 'game' || t.kind === 'anime' || t.kind === 'manga'
/**
 * SET here, not filmed here: a game, an anime or a manga, and since 13 Dec 2026 an animated film or series too (the
 * data file's `dr` column, 80 films and series on the build of that day). The site's own pages have told such a film
 * as set since 12 Dec ("an animated film is drawn and filmed nowhere, so this is the only kind of location it has"),
 * while this program still answered that Happy Feet was "filmed at" Antarctica and Hotel Transylvania at
 * Transylvania. One test for the claim a record makes; `isGame` stays the test of the medium (its page's address,
 * its label, the kinds a search can ask for).
 */
const isSet = (t) => isGame(t) || t.drawn === true

/** The URL segment for a production, which is per MEDIUM rather than per claim:
 *  /game/, /anime/, /manga/ and /film/ are four different namespaces. */
const pageSegment = (t) =>
  t.kind === 'game' ? 'game' : t.kind === 'anime' ? 'anime' : t.kind === 'manga' ? 'manga' : 'film'
/**
 * The claim each place record makes. A third value since 2026-08-03: an anime
 * Wikidata places nowhere, whose places are its adapted source's. An agent that
 * quotes one of these must say so, which is why the value spells it out rather
 * than hiding behind a separate boolean.
 */
const relationOf = (t) => (t.originWork ? 'set in, per its source work' : isSet(t) ? 'set in' : 'filmed at')

/**
 * The first sentence of a set-in record's note, per medium.
 *
 * ⚠ It was `This is a ${kind === 'anime' ? 'an anime, which is drawn' : 'video
 * game'}`, which read "This is a an anime" on every anime the endpoint has ever
 * returned, and called a manga a video game the day manga shipped. An article
 * and a clause do not survive being interpolated into one frame; each medium
 * gets its own sentence.
 */
const setInIntro = (t) =>
  t.kind === 'game'
    ? 'This is a video game, which is rendered rather than filmed.'
    : t.kind === 'anime'
      ? 'This is an anime, which is drawn.'
      : t.kind === 'manga'
        ? 'This is a manga, which is drawn.'
        : t.kind === 'tv'
          ? 'This is an animated series, which is drawn.'
          : 'This is an animated film, which is drawn.'

/** The caveat that has to travel with a source-work record, wherever it lands. */
const sourceNote = (t) =>
  t.originWork
    ? `Wikidata records no setting for "${t.name}". Every place listed for it is where its source, ` +
      `"${t.originWork}", is recorded as set. That is a statement about the source, not about this ` +
      `production, and an adaptation is free to move its story. Say "per its source work" when you quote one.`
    : null

/* ── Dataset (reload when the deployed file changes; stat at most 1/min) ──── */
let locations = []
let titles = []
let descriptions = { locations: {}, titles: {} }
/**
 * The invented places behind a production's real ones (`invented` of the data file, 12 Dec 2026), by production:
 * [{ id, name, on, also? }]. Since that day an invented place is no row of the data: Grand Theft Auto III is linked
 * to New York City, where it was linked to Liberty City. Until then placeBrief said of such a place "never report
 * New York City as the recorded setting, because that is not what the statement says", and that is still true, so
 * every answer that pairs such a production with such a place says so (inventedNote).
 */
let invented = {}
/** The counts of the area dots the instructions give (areaFigures), worked out once per loaded data file. */
let areaFiguresCache = null
/** Commons file name (as stored in the `img` column) → { by, lic, url }.
 *  Absent from data files built before 2026-08-21; every lookup tolerates that. */
let photoCredits = {}
let countryCount = 0
let loadedMtime = 0
let lastStat = 0

/**
 * Which pages exist. The site builds a production page only above a bar
 * (`filmHasPage` in src/data/guide.ts: enough places or Wikipedia editions, plus
 * the pages it keeps), while this file carries every production; until 1.2.1 every
 * production was given a `page` link, and about 2 % of them answered 404 (16 of
 * 842 distinct links in mcp/deep-check.mjs, e.g. /film/the-amazing-mr-blunden/).
 * So a link is given only when the page is in the deployed tree, which is read
 * only and mounted for this service (ReadOnlyPaths in the unit). The tree and
 * atlas-compact.json ship together, so the cache is dropped on every reload.
 * Where no tree is found (a container built from the GitHub copy) links are
 * given as before.
 */
const SITE_ROOT = [
  process.env.SITE_ROOT,
  '/var/www/screenatlas',
  fileURLToPath(new URL('../dist/', import.meta.url)),
].filter(Boolean).find((p) => exists(join(p, 'index.html')))
const pageSeen = new Map()
/** The page's URL if the deployed tree holds it, else null. `path` is like "film/skyfall". */
function livePage(path) {
  if (!SITE_ROOT) return `${SITE_URL}/${path}/`
  let ok = pageSeen.get(path)
  if (ok === undefined) {
    ok = exists(join(SITE_ROOT, path, 'index.html'))
    pageSeen.set(path, ok)
  }
  return ok ? `${SITE_URL}/${path}/` : null
}

/* ── The names of the eight other editions (1.8.0) ──────────────────────────────────────────────────────────────
 * The site has nine languages, and until 1.7.0 this server knew a production and a place under the English name
 * only: "Der Pate", "Le Parrain", "El padrino", "ゴッドファーザー" all answered "not found" (17 of 17 local titles
 * asked on the live endpoint on 26 Dec 2026). names-i18n.json (mcp/build-names.mjs makes it from the tables the
 * editions are built from) holds, by Wikidata id, the name each edition SHOWS where it is another than the English
 * one, the second names of productions, the countries, and the wording of the search page. It is read from
 * NAMES_JSON, else beside the data file, else beside this file. A copy that runs without it answers as 1.7.0 did.
 */
const EDITIONS = ['de', 'es', 'fr', 'it', 'ja', 'ko', 'pl', 'pt']
const NUM_LOCALE = { de: 'de-DE', es: 'es-ES', fr: 'fr-FR', it: 'it-IT', ja: 'ja-JP', ko: 'ko-KR', pl: 'pl-PL', pt: 'pt-BR' }
const NAMES_BESIDE = fileURLToPath(new URL('./names-i18n.json', import.meta.url))
/** `language` as an input of the tools that return productions and places: their names as the edition of that
 *  language shows them, and links to that edition's pages. Without it a name is still FOUND in every language. */
const LANGUAGE_INPUT = true
const LANGUAGE_TOOLS = new Set(['where_was_it_filmed', 'search_productions', 'what_was_filmed_here', 'search_locations', 'locations_near', 'top_locations'])
let editionNames = null
let localTitleByN = new Map()
let localTitleByK = new Map()
let localPlaceByN = new Map()
let localPlaceByK = new Map()
/** A country's name in the eight other languages to its ISO code, lower case (1.8.1). */
let localCountryIso = new Map()
/** The language the answer in the making was asked for (a tool call, a page of results), else null. Every tool is
 *  one synchronous function, so one variable set before it runs and cleared after it cannot leak into another. */
let answerLang = null
/** Country name to ISO code, from the places; made when the first page in a language is asked for. */
let isoOfCountry = null

function attachEditionNames() {
  editionNames = null
  isoOfCountry = null
  localTitleByN = new Map()
  localTitleByK = new Map()
  localPlaceByN = new Map()
  localPlaceByK = new Map()
  localCountryIso = new Map()
  for (const t of titles) t.ln = null
  for (const loc of locations) loc.ln = null
  const file = [process.env.NAMES_JSON, join(dirname(DATA), 'names-i18n.json'), NAMES_BESIDE].filter(Boolean).find((p) => exists(p))
  if (!file) return log('filmmap-mcp: no names-i18n.json found, names are matched in English only')
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    return console.error(`filmmap-mcp: ${file} could not be read (${e.message}); names are matched in English only`)
  }
  if (!parsed || typeof parsed.titles !== 'object' || typeof parsed.places !== 'object')
    return console.error(`filmmap-mcp: ${file} is not the table of names; names are matched in English only`)
  const put = (map, key, item) => {
    if (!key) return
    const had = map.get(key)
    if (!had) map.set(key, [item])
    else if (!had.includes(item)) had.push(item)
  }
  const attach = (table, byQid, byN, byK) => {
    let count = 0
    for (const lang of EDITIONS) {
      for (const [qid, held] of Object.entries(table?.[lang] ?? {})) {
        const item = byQid.get(qid)
        if (!item) continue
        for (const name of Array.isArray(held) ? held : [held]) {
          if (typeof name !== 'string' || !name) continue
          const n = norm(name)
          const k = loose(name)
          ;(item.ln ??= []).push([n, k, lang])
          put(byN, n, item)
          put(byK, k, item)
          count++
        }
      }
    }
    return count
  }
  const nt = attach(parsed.titles, new Map(titles.map((t) => [t.qid, t])), localTitleByN, localTitleByK)
  const np = attach(parsed.places, new Map(locations.map((l) => [l.qid, l])), localPlaceByN, localPlaceByK)
  for (const lang of EDITIONS)
    for (const [iso, name] of Object.entries(parsed.countries?.[lang] ?? {})) {
      const n = typeof name === 'string' ? norm(name).trim() : ''
      if (n && !localCountryIso.has(n)) localCountryIso.set(n, iso.toLowerCase())
    }
  editionNames = parsed
  log(`filmmap-mcp: ${nt} names of productions and ${np} names of places in ${EDITIONS.length} more languages from ${file}`)
}
/** The name an edition shows for a production ('titles') or a place ('places'), where it is another than the English one. */
function editionName(table, qid, lang) {
  const held = editionNames?.[table]?.[lang]?.[qid]
  const name = Array.isArray(held) ? held[0] : held
  return typeof name === 'string' && name ? name : null
}
/** The further titles an edition's readers know a production by (its second names, 11 Dec 2026): what Spain and
 *  Spanish America, or Brazil and Portugal, call a film the edition shows under its original title. */
function editionSecondNames(qid, lang) {
  const held = editionNames?.titles?.[lang]?.[qid]
  return Array.isArray(held) ? held.slice(1).filter((n) => typeof n === 'string' && n) : []
}
/** While an answer is made for a language: `local_name`, the name its edition shows where that is another than the
 *  English one, and for a production `also_known_as`, its second names in that language. */
function editionNameField(table, item) {
  if (!answerLang || !editionNames) return {}
  // Always there since 1.8.2: the edition's own name, else the English one, which is what its pages show then.
  const name = editionName(table, item.qid, answerLang) ?? item.name
  const also = table === 'titles' ? editionSecondNames(item.qid, answerLang) : []
  return { local_name: name, ...(also.length ? { also_known_as: also } : {}) }
}
/** What a caller gave as `language`: one of the eight editions, by its first two letters ("pt-BR" is pt), else null
 *  (English, an unknown language and nothing at all are answered as before). */
function askedLanguage(v) {
  const l = String(v ?? '').trim().toLowerCase().slice(0, 2)
  return EDITIONS.includes(l) ? l : null
}
/** The sections every edition has under its own prefix, page for page (26 Dec 2026: the nine trees hold the same
 *  30,596 film, 841 series, 2,168 game, 409 anime, 380 manga and 40,819 place pages). */
const EDITION_SECTIONS = new Set(['film', 'series', 'game', 'anime', 'manga', 'locations', 'places', 'scenes'])
/** The same answer with every link to a page of the site led to the edition of `lang`. Files, the data service and
 *  links to other sites stay as they are. */
function inEdition(value, lang) {
  if (typeof value === 'string') {
    if (!value.startsWith(`${SITE_URL}/`)) return value
    const rest = value.slice(SITE_URL.length + 1)
    if (rest.startsWith('#')) return `${SITE_URL}/${lang}/${rest}`
    return EDITION_SECTIONS.has(rest.split('/')[0]) && rest.endsWith('/') ? `${SITE_URL}/${lang}/${rest}` : value
  }
  if (Array.isArray(value)) return value.map((v) => inEdition(v, lang))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = inEdition(v, lang)
    return out
  }
  return value
}
/** How well a production or a place answers a query, its names in the editions counted (1.8.0). The English name
 *  scores as nameScore gives it. A name of the language asked for scores the same. A name of another language
 *  scores half a step lower, and only when the words are the name or its beginning: "pate" must not bring up every
 *  title of every language that has those letters somewhere, but with German asked for it finds "Der Pate". */
function scoreInEditions(item, q, qKey, lang) {
  let best = nameScore(item._n, item._k, q, qKey)
  if (!item.ln || best >= 6) return best
  for (const [n, k, l] of item.ln) {
    const s = nameScore(n, k, q, qKey)
    if (s < 0) continue
    if (l === lang) {
      if (s > best) best = s
    } else if ((s >= 3 || !LANGUAGE_INPUT) && s - 0.5 > best) best = s - 0.5
  }
  return best
}
/** A bare name and no address of a page: an argument with a hyphen and no space is taken for a slug ("first-blood",
 *  "the-godfather-q11"), and a slug keeps coming first. */
const looksLikeSlug = (arg) => /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(String(arg ?? '').trim().toLowerCase())
/** Asked in a language (1.8.2): the item that bears the name there. Those are the items whose name in the language
 *  is the words asked (the name its edition shows, or a second name) TOGETHER with the items whose English name is
 *  the words asked, because English titles are used in every language: in Spanish "The Godfather" still means the
 *  film the edition lists as "El padrino", not the game that keeps its English name there. `better` puts the best
 *  known first, so in German "Rambo" is First Blood (1982), which bears the name there and is the better known of
 *  the two. Null when none bears it: the caller goes on as before. */
function bearsNameIn(list, byN, byK, arg, lang, better) {
  if (!editionNames || !lang || looksLikeSlug(arg)) return null
  const pick = (key, at, map) => {
    if (!key) return null
    const found = new Set()
    for (const item of map.get(key) ?? []) if (item.ln.some((x) => x[2] === lang && x[at] === key)) found.add(item)
    for (const item of list) if ((at === 0 ? item._n : item._k) === key) found.add(item)
    return found.size ? [...found].sort(better)[0] : null
  }
  return pick(norm(arg), 0, byN) || pick(loose(arg), 1, byK)
}
/** A production by a name an edition shows or its readers know: the name as written, then with punctuation aside,
 *  then followed by its year. The most widely covered namesake wins, as with the English names. */
function findTitleByEditionName(arg) {
  if (!editionNames) return null
  const top = (list) => (list?.length ? [...list].sort((a, b) => b.sitelinks - a.sitelinks)[0] : null)
  const key = loose(arg)
  const m = /^(.+) ((?:18|19|20)\d\d)$/.exec(key)
  return (
    top(localTitleByN.get(norm(arg))) ||
    (key && top(localTitleByK.get(key))) ||
    (m && top((localTitleByK.get(m[1]) ?? []).filter((t) => String(t.year) === m[2]))) ||
    null
  )
}
function findPlaceByEditionName(arg) {
  if (!editionNames) return null
  const top = (list) => (list?.length ? [...list].sort((a, b) => a.rank - b.rank)[0] : null)
  const key = loose(arg)
  return top(localPlaceByN.get(norm(arg))) || (key && top(localPlaceByK.get(key))) || null
}

function loadData() {
  pageSeen.clear()
  areaFiguresCache = null
  const raw = JSON.parse(readFileSync(DATA, 'utf8'))
  const idx = (cols) => Object.fromEntries(cols.map((n, i) => [n, i]))

  const lc = idx(raw.locations.columns)
  locations = raw.locations.rows.map((r, i) => {
    const name = r[lc.name]
    const rawCountry = r[lc.country] ?? null
    const img = r[lc.img]
    // Row order is the pre-drop fame order; `ranks` is recomputed after the
    // drawn-prose drop and shipped alongside, so it is the one to trust when
    // present. Falling back to the row index keeps an older data file working.
    const rank = raw.ranks?.[i] ?? i + 1
    return {
      qid: r[lc.id],
      name,
      category: r[lc.cat],
      lon: r[lc.lon],
      lat: r[lc.lat],
      country: rawCountry ? COUNTRY_DISPLAY[rawCountry] ?? rawCountry : null,
      iso: r[lc.iso] ?? null,
      // 500, not 640: Special:FilePath snaps the width UP to a size it keeps,
      // and 640 lands on 960 — three times the bytes for the same picture. The
      // ladder is 250, 330, 500, 960, 1280 (measured 2026-08-18). See the note
      // on commonsThumb in src/data/locationsCore.ts.
      img: img ? `${COMMONS}${img}?width=500` : null,
      // The stored file name, kept verbatim because it is the key into
      // `photoCredits` — rebuilding it from the URL would mean un-encoding
      // what the pipeline encoded, and the two would drift on the first odd
      // character.
      imgKey: img ?? null,
      wiki: thickWiki(r[lc.wiki], name),
      slug: thickSlug(r[lc.slug], name),
      titleIdx: r[lc.t],
      titles: [],
      // The Wikipedia-evidence column — absent from pre-2026-08-02 files.
      wikiTitleIdx: lc.wt !== undefined ? r[lc.wt] : [],
      wikiTitles: [],
      /**
       * ⚠ The invented place, and the real one whose coordinates it borrows.
       *
       * This server was returning Los Santos at 34.05, -118.24 with nothing
       * saying those are Los Angeles's coordinates and that Los Santos does not
       * exist — a two-hop claim presented as one hop, which the site's own rule
       * forbids and every other surface obeys. It went unnoticed while eleven
       * pins used the route; the 2026-08-03 fix took it to 29 and brought the
       * whole Grand Theft Auto series with it, so an assistant asking this
       * server where GTA V is set got a straight answer of "Los Angeles" with
       * no invented city in sight.
       */
      via: lc.via !== undefined ? (r[lc.via] ?? null) : null,
      titleCount: r[lc.n],
      rank,
      // Set below, once the titles are attached — the band is a fact about them.
      tier: 'deepcut',
    }
  })

  const tc = idx(raw.titles.columns)
  // The series side table `sx` indexes into — absent in older files.
  const seriesTable = (raw.titles.series?.rows ?? []).map((r) => {
    const sc = idx(raw.titles.series.columns)
    return { name: r[sc.name], slug: r[sc.slug], members: r[sc.n] ?? 0 }
  })
  titles = raw.titles.rows.map((r) => {
    const name = r[tc.name]
    return {
      qid: r[tc.id],
      name,
      year: r[tc.year] ?? null,
      endYear: r[tc.end] ?? null,
      kind: r[tc.kind],
      wiki: thickWiki(r[tc.wiki], name),
      slug: thickSlug(r[tc.slug], name),
      sitelinks: r[tc.sl],
      // An animated film or series (`dr`, in the data file since 12 Dec 2026): drawn, so its places are where it is
      // set. Absent from an older file, where nothing is told as drawn that was not before.
      drawn: tc.dr !== undefined ? r[tc.dr] === 1 || r[tc.dr] === true : false,
      locationIdx: r[tc.l],
      locations: [],
      regions: (r[tc.r] ?? []).map((n) => COUNTRY_DISPLAY[n] ?? n),
      wikiLocationIdx: tc.wl !== undefined ? r[tc.wl] : [],
      wikiLocations: [],
      // The source-work route. Null on all but a handful of anime; when it is
      // set, EVERY entry in `locations` came from that work. See relationOf.
      originWork: tc.os !== undefined ? (r[tc.os] ?? null) : null,
      originWiki:
        tc.os === undefined || r[tc.os] === null
          ? null
          : (tc.ow === undefined ? null : r[tc.ow]) || String(r[tc.os]).replace(/ /g, '_'),
      // '*' means the links came from several sections, so there is no single
      // anchor — null, and never a guess of "Filming". See Title.wikiSection.
      wikiSection:
        tc.ws === undefined || r[tc.ws] === null || r[tc.ws] === '*'
          ? null
          : r[tc.ws] || 'Filming',
      // The article title per other edition (`wa`, 2026-09-09), so a
      // `@de:Drehorte` claim can link the section it cites.
      wikiArticles: tc.wa !== undefined ? (r[tc.wa] ?? null) : null,
      series: tc.sx === undefined ? [] : (r[tc.sx] ?? []).map((i) => seriesTable[i]).filter(Boolean),
      // The real places a drawn work's setting was modelled on (`ml`). This server returns none of them; the
      // column is read only so that a published source's pin on such a pair is not counted as a new place below.
      modelLocationIdx: tc.ml !== undefined ? (r[tc.ml] ?? []) : [],
      // The places a published source names for this production that no other evidence carries, each with the
      // sources that name it: [{ loc, sources }] (set below).
      publishedPlaces: [],
    }
  })

  tierCuts = raw.fameTiers
    ? {
        iconic: raw.fameTiers.iconic.minStar,
        renowned: raw.fameTiers.renowned.minStar,
        deepcut: raw.fameTiers.deepcut.minStar,
      }
    : FALLBACK_TIERS
  locations.forEach((loc, i) => {
    loc.titles = loc.titleIdx.map((i) => titles[i]).filter(Boolean)
    loc.wikiTitles = loc.wikiTitleIdx.map((i) => titles[i]).filter(Boolean)
    // The productions a published source puts here and no other evidence does: [{ title, sources }] (set below).
    loc.publishedTitles = []
    // The site's own level of the place when the file carries it (12 Dec 2026), as its rank.
    loc.tier = TIER_ORDER[raw.tiers?.[i]] ?? tierOf(starOf(loc))
  })
  for (const t of titles) {
    t.locations = t.locationIdx.map((i) => locations[i]).filter(Boolean)
    t.wikiLocations = t.wikiLocationIdx.map((i) => locations[i]).filter(Boolean)
  }

  /**
   * The places published sources name (the block `verified` of the data file: newspapers, film offices, archives,
   * city filming permits, single sentences of Wikipedia; scripts/build-data-files.mjs writes it, and the rule here
   * is `applyVerified` in src/data/verified.ts). Until 1.2.4 this server never read the block, so a production the
   * site places through such a source was counted by get_statistics as one no source can place, and
   * where_was_it_filmed said of it "nothing finer is known": Pietà, which the Korean Film Archive places, answered
   * so on 29 Nov 2026. 1.2.4 counted the places; since 1.3.0 the tools return them (the owner's "yes" of 29 Nov
   * 2026), each with the sources that name it. The block holds no quoted sentence (the data file is offered as CC0
   * and a sentence is its publisher's words) and no source whose terms a CC0 file cannot pass on (some cities'
   * filming permits): what is returned is the publisher, the kind of record, its link and its date, which are facts.
   */
  const rowOfPlace = new Map(locations.map((l, i) => [l.qid, i]))
  const titleOfQid = new Map(titles.map((t) => [t.qid, t]))
  const verifiedSources = raw.verified?.sources ?? []
  const pairAt = new Map()
  for (const pin of raw.verified?.pins ?? []) {
    const t = titleOfQid.get(pin.work)
    const li = rowOfPlace.get(pin.place)
    if (!t || li === undefined) continue
    // A pair another evidence stream already carries is that stream's place, as on the site. `over` marks a pair
    // whose Wikipedia link is a refused one, which the data file no longer holds.
    if (t.locationIdx.includes(li) || (t.wikiLocationIdx.includes(li) && !pin.over) || t.modelLocationIdx.includes(li)) continue
    const sources = (pin.src ?? []).map((i) => verifiedSources[i]).filter(Boolean)
    const pair = `${pin.work}|${pin.place}`
    const had = pairAt.get(pair)
    // The same pair on a second line of the file: one place, with every source that names it, each once.
    if (had) {
      for (const s of sources) if (!had.includes(s)) had.push(s)
      continue
    }
    pairAt.set(pair, sources)
    t.publishedPlaces.push({ loc: locations[li], sources })
    locations[li].publishedTitles.push({ title: t, sources })
  }
  // In the order every other list of this server has: a production's places by fame, a place's productions by how
  // widely Wikipedia covers them.
  for (const t of titles) if (t.publishedPlaces.length > 1) t.publishedPlaces.sort((a, b) => a.loc.rank - b.loc.rank)
  for (const loc of locations) if (loc.publishedTitles.length > 1) loc.publishedTitles.sort((a, b) => (b.title.sitelinks || 0) - (a.title.sitelinks || 0))

  // The two forms a name is matched in (nameScore): as written with accents and case aside, and with its
  // punctuation aside as well. Made once here, read by every search.
  for (const t of titles) {
    t._n = norm(t.name)
    t._k = loose(t.name)
  }
  for (const loc of locations) {
    loc._n = norm(loc.name)
    loc._k = loose(loc.name)
  }

  // The names the eight other editions show, attached to the rows just made (1.8.0).
  attachEditionNames()

  descriptions = raw.descriptions ?? { locations: {}, titles: {} }
  invented = raw.invented ?? {}
  photoCredits = raw.photoCredits ?? {}
  // Counted from the decoded rows, never from the file's own `countries` field.
  // That field counts RAW country names; `loc.country` above has already been
  // through COUNTRY_DISPLAY, which folds `Kingdom of the Netherlands` into
  // `Netherlands`. Preferring the field made this server answer 162 where the
  // site answers 161, for the same one country under two Wikidata labels.
  countryCount = new Set(locations.map((l) => l.country).filter(Boolean)).size
  log(
    `filmmap-mcp: loaded ${locations.length} locations and ${titles.length} productions from ${DATA}`,
  )
}
function freshData() {
  const now = Date.now()
  if (now - lastStat < 60_000) return
  lastStat = now
  try {
    const m = statSync(DATA).mtimeMs
    if (m !== loadedMtime) {
      loadedMtime = m
      loadData()
    }
  } catch (e) {
    console.error('filmmap-mcp: stat/reload failed:', e.message)
  }
}
/* First start away from the site (1.6.2). A clone of the public repository, a container built without the data, or
 * a client that starts the server itself has no data file, and until 1.6.0 such a start ended in an error before
 * the first answer. The public copy (about 27 MB, the facts are CC0) is fetched once and kept: where ATLAS_JSON
 * points when that is set, else beside this file, else in the system's temporary folder when neither can be
 * written. A file that exists is never replaced, so a pinned copy stays pinned; delete it to get the newest.
 * ATLAS_URL names another address to fetch from. The site's own machine never fetches: there the deploy puts the
 * file in place, and a missing file must stay an error that is seen. */
const ATLAS_URL = process.env.ATLAS_URL || `${SITE_URL}/data/atlas-compact.json`
async function fetchAtlasOnce() {
  log(`filmmap-mcp: no data file found, fetching ${ATLAS_URL} once (about 27 MB)`)
  const res = await fetch(ATLAS_URL, {
    // `connection: close`: nothing stays open after the answer, so the process can end by itself when this fails.
    headers: {
      'user-agent': `moviescenemap-mcp/${VERSION} (first start, fetching the data file)`,
      connection: 'close',
    },
    signal: AbortSignal.timeout(180_000),
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`${ATLAS_URL} answered ${res.status}`)
  }
  const body = Buffer.from(await res.arrayBuffer())
  // An error page or half a file must never be kept: the whole body has to be the atlas.
  const parsed = JSON.parse(body.toString('utf8'))
  if (!Array.isArray(parsed?.locations?.rows) || !Array.isArray(parsed?.titles?.rows))
    throw new Error('what was fetched is not the atlas')
  for (const target of [process.env.ATLAS_JSON, BESIDE_DATA, TMP_DATA].filter(Boolean)) {
    try {
      mkdirSync(dirname(target), { recursive: true })
      const part = `${target}.${process.pid}.part`
      writeFileSync(part, body)
      renameSync(part, target)
      log(`filmmap-mcp: kept the data file at ${target} (${body.length} bytes)`)
      return target
    } catch (e) {
      log(`filmmap-mcp: could not keep the data file at ${target}: ${e.message}`)
    }
  }
  throw new Error('no place to keep the data file')
}
let dataReady = true
if (!exists(DATA) && !exists(SITE_TREE)) {
  try {
    DATA = await fetchAtlasOnce()
  } catch (e) {
    console.error(
      `filmmap-mcp: no data file, and fetching it failed (${e?.message || e}). Download ${ATLAS_URL} and name the file in ATLAS_JSON.`,
    )
    // No process.exit() here: while the fetch's connection is still closing, Node on Windows ends in an assertion
    // (exit 127) instead. The start is skipped at the foot of this file and the process ends with exit code 1.
    process.exitCode = 1
    dataReady = false
  }
}
if (dataReady) {
  loadedMtime = statSync(DATA).mtimeMs
  loadData()
}

/* ── Helpers ──────────────────────────────────────────────────────────────── */
function norm(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
}
/** A name with its punctuation set aside as well (1.7.0): apostrophes go, every other run of signs is one space,
 *  so "Winter's Bone" and "winters bone" are the same words and "Spider-Man" is "spider man". */
function loose(s) {
  return norm(s)
    .replace(/['’‘ʼ`´]/g, '')
    // \p{M} stays (1.8.0): outside Latin a mark is part of a letter (the voicing of a kana, a Thai tone), and the
    // accents of Latin letters are gone already.
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
}
/** How well a name answers a query (1.7.0). The three tiers of before on the name as written (accents and case
 *  aside): the same, begins with, contains. Between them the same three with punctuation aside, and those match
 *  whole words only: "e t" must not find every title that has an e before a t. */
function nameScore(n, key, q, qKey) {
  if (n === q) return 6
  if (qKey && key === qKey) return 5
  if (n.startsWith(q)) return 4
  if (qKey && `${key} `.startsWith(`${qKey} `)) return 3
  if (n.includes(q)) return 2
  if (qKey && ` ${key} `.includes(` ${qKey} `)) return 1
  return -1
}
/** The country names the loaded data holds, rebuilt when a reload swaps `locations`. */
let countryNameSet = null
let countryNameSrc = null
function countryNames() {
  if (countryNameSrc !== locations) {
    countryNameSet = new Set(locations.map((l) => norm(l.country)))
    countryNameSrc = locations
  }
  return countryNameSet
}
/** Common two letter names that are not the ISO code. */
const ISO_ALIAS = { uk: 'gb' }
/** Common names of a country that the data does not use, to its ISO code (1.8.1): "USA" found nothing, and so
 *  did the name Turkey gave itself. Kept short on purpose: names that are a country's beyond doubt. */
const COUNTRY_ALIAS = {
  usa: 'us',
  'u.s.': 'us',
  'u.s.a.': 'us',
  'united states of america': 'us',
  turkiye: 'tr',
  holland: 'nl',
  czechia: 'cz',
  britain: 'gb',
  'great britain': 'gb',
  uae: 'ae',
}
function matchesCountry(loc, want) {
  if (!want) return true
  const w = norm(want).trim()
  // A two letter argument is an ISO 3166 code and never a fragment of a name.
  // Until 2026-11-05 it was matched inside names too: "IT" took in the United
  // Kingdom and Haiti, "US" Australia, Russia and Cyprus, "FI" Fiji, "UK" Ukraine.
  if (/^[a-z]{2}$/.test(w)) return norm(loc.iso) === (ISO_ALIAS[w] ?? w)
  // A whole name matches itself only ("Niger" is not "Nigeria", "Guinea" is not
  // "Papua New Guinea"); anything else matches as a fragment of a name.
  if (countryNames().has(w)) return norm(loc.country) === w
  // 1.8.1: a common name the data does not use, or the country's name in one of the site's other languages.
  const iso = COUNTRY_ALIAS[w] ?? localCountryIso.get(w)
  if (iso) return norm(loc.iso) === iso
  return norm(loc.country).includes(w)
}
function categoryOf(arg) {
  if (!arg) return null
  return CATEGORY_BY_ANY.get(String(arg).toLowerCase().trim()) ?? undefined // undefined = unknown
}
function clampInt(v, def, max) {
  const n = Number.isFinite(Number(v)) ? Math.floor(Number(v)) : def
  return Math.max(1, Math.min(max, n))
}
function yearLabel(t) {
  if (!t.year) return null
  if (t.kind !== 'tv') return String(t.year)
  return t.endYear ? `${t.year}–${t.endYear}` : `${t.year}–`
}
/** A place, as it appears inside a production's answer and in lists. */
function placeBrief(loc) {
  return {
    name: loc.name,
    ...editionNameField('places', loc),
    slug: loc.slug,
    category: loc.category,
    category_label: CATEGORIES[loc.category]?.label ?? loc.category,
    /**
     * How much of a place this pin actually is. `region` is the one an
     * assistant must never round up to a location: it is a whole country or
     * state standing in for itself (an area dot: since 13 Dec 2026 it carries
     * films and series recorded only at that level as well as games set there),
     * and its coordinate is a centroid rather than somewhere anything happened.
     */
    precision:
      loc.category === 'city' || loc.category === 'town' || loc.category === 'neighbourhood'
        ? 'town level'
        : loc.category === 'region' || loc.category === 'country'
          ? 'whole country or region, centroid only'
          : loc.via
            ? 'invented place, on borrowed coordinates'
            : 'exact site',
    country: loc.country,
    latitude: loc.lat,
    longitude: loc.lon,
    /* The invented place and what it stands on. See the `via` note at the
     * decode: without these two fields the coordinates below read as this
     * place's own, and they are not. */
    ...(loc.via
      ? {
          fictional: true,
          stands_on: loc.via,
          fictional_note:
            `"${loc.name}" does not exist. Wikidata records it as based on, or inside, ${loc.via}, ` +
            `and the coordinates here are ${loc.via}'s. Say that it is a fictional place standing on ` +
            `${loc.via}; never report it as somewhere a visitor can go, and never report ${loc.via} as ` +
            `the recorded setting, because that is not what the statement says.`,
        }
      : {}),
    productions: loc.titleCount,
    // A place only a published source reaches has no statement, so `productions` is 0 for it: this says what it has.
    ...(loc.publishedTitles.length ? { productions_per_published_sources: loc.publishedTitles.length } : {}),
    fame_rank: loc.rank,
    fame_tier: loc.tier,
    page: `${SITE_URL}/locations/${loc.slug}/`,
  }
}
/**
 * A published source, as it stands beside the place or the production it names: who published it, what kind of
 * record it is, where to read it. `recorded_as` is the spot in the record's own words (a permit's address, an
 * archive's line), in the record's language. No sentence is quoted: the data file carries none.
 */
function sourceBrief(s) {
  return {
    publisher: s.publisher,
    kind:
      s.kind === 'permit'
        ? s.list
          ? 'film office record'
          : 'city filming permit'
        : s.kind === 'archive'
          ? 'film archive record'
          : // A sentence of Wikipedia that was read one by one and entered as a source (37 of 4,836 sources on
            // 29 Nov 2026, most of them the production's article in another language edition).
            /^https:\/\/[a-z-]+\.wikipedia\.org\//.test(s.url ?? '')
            ? 'Wikipedia article'
            : 'published page',
    url: s.url,
    ...(s.date ? { date: s.date } : {}),
    ...(s.lang ? { language: s.lang } : {}),
    ...(s.where ? { recorded_as: s.where } : {}),
    ...((s.n ?? 1) > 1 ? { records: s.n } : {}),
  }
}
/** What every answer that lists such places or productions says of them. ⚠ Never "not from Wikipedia": a few of
 *  these sources ARE a Wikipedia article, read one by one (see sourceBrief); each source says what it is. */
const PUBLISHED_SOURCES_WORDS = 'published sources (newspapers and trade papers, film offices, film archives, city filming permits, and a few sentences of Wikipedia read one by one)'
function placeFull(loc) {
  const credit = loc.imgKey ? photoCredits[loc.imgKey] : null
  return {
    ...placeBrief(loc),
    description: descriptions.locations[loc.qid] ?? null,
    image: loc.img,
    /* Who took the photograph and under which licence, from Wikimedia Commons.
     * Most of these licences make naming the author a condition of reuse, so
     * anything that reprints `image` should reprint these two beside it. Null
     * when Commons records none, or when the data file predates the field. */
    image_by: credit?.by ?? null,
    image_licence: credit?.lic ?? null,
    image_licence_url: credit?.url ?? null,
    image_page: loc.imgKey ? `https://commons.wikimedia.org/wiki/File:${loc.imgKey}` : null,
    wikipedia: loc.wiki,
    wikidata: `https://www.wikidata.org/wiki/${loc.qid}`,
    map: `${SITE_URL}/#loc=${loc.slug}`,
  }
}
/** A production, as it appears inside a place's answer and in lists. */
/** What a production's pairing with a real place must carry where it stands there through an invented place. */
function inventedNote(t, loc) {
  const made = (invented[t.qid] ?? []).filter((e) => e.on === loc.qid)
  if (!made.length) return {}
  const names = made.map((e) => `"${e.name}"`).join(' and ')
  const one = made.length === 1
  return {
    invented_setting: made.map((e) => e.name),
    invented_setting_note: made.some((e) => e.also)
      ? `"${t.name}" is also set in ${names}, ${one ? 'a place that does not exist' : 'places that do not exist'} and that Wikidata ties to ${loc.name}. ` +
        `${loc.name} itself is recorded as a setting as well. Name ${one ? 'the invented place' : 'the invented places'} as invented.`
      : `Wikidata does not record ${loc.name} as the setting of "${t.name}". It records ${names}, ${one ? 'a place that does not exist' : 'places that do not exist'}, ` +
        `which it ties to ${loc.name}; the site shows the work on ${loc.name} for that reason alone. Say that it is set in the invented ${names}, ` +
        `shown on ${loc.name}; never report ${loc.name} as the recorded setting, because that is not what the statement says.`,
  }
}
function titleBrief(t) {
  return {
    name: t.name,
    ...editionNameField('titles', t),
    slug: t.slug,
    kind: t.kind,
    kind_label: MEDIUM_LABEL[t.kind] ?? t.kind,
    relation: relationOf(t),
    year: yearLabel(t),
    located_places: t.locations.length,
    ...(t.series.length ? { series: t.series.map((s) => s.name) } : {}),
    ...pageField(t),
  }
}
/** `{ page }` when the production has a page on the site, else nothing. */
function pageField(t) {
  const url = livePage(`${pageSegment(t)}/${t.slug}`)
  return url ? { page: url } : {}
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}
/** Resolve a production from a slug (preferred) or an exact/near name. */
function findTitle(arg) {
  const want = norm(arg)
  const asSlug = want.replace(/\s+/g, '-')
  return (
    // 1.8.2: asked in a language, the production that bears the name in that language, before everything else.
    (answerLang && bearsNameIn(titles, localTitleByN, localTitleByK, arg, answerLang, (a, b) => b.sitelinks - a.sitelinks)) ||
    titles.find((t) => t.slug === asSlug) ||
    titles.find((t) => t._n === want) ||
    // Slugs carry a Q-id when a name has a namesake ("arthur-q627438"), so an
    // exact slug lookup misses on the plain name. Fall back to the most widely
    // covered namesake rather than to nothing.
    titles.filter((t) => t.slug.startsWith(`${asSlug}-q`)).sort((a, b) => b.sitelinks - a.sitelinks)[0] ||
    findTitleLoosely(arg) ||
    // 1.8.0: a name one of the eight other editions shows, or a second name its readers know.
    findTitleByEditionName(arg)
  )
}
/** What the exact ways above did not find (1.7.0): the same name with its punctuation set aside, then a title
 *  followed by its year ("dune 1984", "dune-1984", "Dune (1984)"), which picks the production of that year and
 *  nothing else. The most widely covered namesake wins, as above. */
function findTitleLoosely(arg) {
  const key = loose(arg)
  if (!key) return null
  const byKey = (k) => titles.filter((t) => t._k === k).sort((a, b) => b.sitelinks - a.sitelinks)
  const same = byKey(key)[0]
  if (same) return same
  const m = /^(.+) ((?:18|19|20)\d\d)$/.exec(key)
  return (m && byKey(m[1]).find((t) => String(t.year) === m[2])) || null
}
function findLocation(arg) {
  const want = norm(arg)
  const asSlug = want.replace(/\s+/g, '-')
  return (
    // 1.8.2: asked in a language, the place that bears the name in that language, before everything else.
    (answerLang && bearsNameIn(locations, localPlaceByN, localPlaceByK, arg, answerLang, (a, b) => a.rank - b.rank)) ||
    locations.find((l) => l.slug === asSlug) ||
    locations.find((l) => l._n === want) ||
    locations.filter((l) => l.slug.startsWith(`${asSlug}-q`)).sort((a, b) => a.rank - b.rank)[0] ||
    // 1.7.0: the same name with its punctuation set aside ("st johns" for "St. John's").
    (loose(arg) && locations.filter((l) => l._k === loose(arg)).sort((a, b) => a.rank - b.rank)[0]) ||
    // 1.8.0: the name one of the eight other editions shows ("Eiffelturm", "Torre Eiffel").
    findPlaceByEditionName(arg) ||
    null
  )
}
const CATEGORY_ENUM_DESC =
  'Kind of place, as a key or a slug: ' + CATEGORY_KEYS.map((k) => `${k} (${CATEGORIES[k].label})`).join(', ')
/**
 * An area dot (13 Dec 2026): a place of the kind Country or Region, which stands for a whole country, state, district
 * or region and sits at its centre. The site calls these the `region` resolution (resolutionOf in
 * src/data/locationsCore.ts) and the page builder tests the same thing (isAreaDot in scripts/prerender.mjs).
 */
const isAreaDot = (loc) => loc.category === 'region' || loc.category === 'country'
/** The places of a list that are not area dots: an exact site, a street, a town. */
const exactOf = (list) => list.filter((l) => !isAreaDot(l))
/** How many places are area dots rather than filming locations. */
const regionCount = () => locations.reduce((n, l) => n + (isAreaDot(l) ? 1 : 0), 0)
/**
 * Recorded only at the level of a whole area: no exact place in the Wikidata statements, none in Wikipedia's
 * places, no place from a published source, and at least one area named. The rule of the films page
 * (filmsHub in scripts/prerender.mjs: `unpinned`, then no exact Wikipedia place, then `areaNamesOf`).
 */
const areaOnly = (t) =>
  !exactOf(t.locations).length && !exactOf(t.wikiLocations).length && !t.publishedPlaces.length && (t.locations.some(isAreaDot) || t.regions.length > 0)
/** The names of the areas a production is recorded at, the dots first, then the countries Wikidata gives as text. */
const areaNamesOf = (t) => [...new Set([...t.locations.filter(isAreaDot).map((l) => l.name), ...t.regions])]
/** The counts the instructions give about the area dots, from the loaded data file. */
function areaFigures() {
  if (areaFiguresCache) return areaFiguresCache
  let countries = 0
  let regions = 0
  for (const l of locations) {
    if (l.category === 'country') countries++
    else if (l.category === 'region') regions++
  }
  areaFiguresCache = { countries, regions }
  return areaFiguresCache
}
/**
 * The sentence a production's answer carries when every place listed for it is an area dot (13 Dec 2026). Without it
 * "California" for Blazing Saddles read like any filming location; only `precision` said otherwise.
 */
function areaOnlyNote(t) {
  if (!t.locations.length || !areaOnly(t)) return {}
  const names = areaNamesOf(t)
  const one = names.length === 1
  return {
    area_only_note:
      `The record of "${t.name}" names only ${one ? 'a whole country, state, district or region' : 'whole countries, states, districts or regions'}: ${names.join(', ')}. ` +
      `${one ? 'Its dot sits at the centre of the area and stands for the area' : 'Each dot sits at the centre of its area and stands for that area'} as a whole, so no exact place where it was ` +
      `${isSet(t) ? 'set' : 'filmed'} is recorded in this data. The site's page can also name places from sentences of the places' own ` +
      `Wikipedia articles, which this data does not carry.`,
  }
}

/* ── Tools ────────────────────────────────────────────────────────────────── */
const TOOLS = [
  {
    name: 'where_was_it_filmed',
    title: 'Where a film, series or game was filmed',
    // {{FILMS}} / {{LOCATIONS}} are substituted from the loaded dataset on every
    // tools/list rather than baked in, because a baked number goes stale on the
    // next data refresh and every client that connects is then told a wrong
    // figure. The sibling atlas learned this the expensive way.
    description:
      'Returns every place recorded for a film, series, game, anime or manga, with coordinates, plus the countries recorded too coarsely to place. Covers {{FILMS}} productions across {{LOCATIONS}} places. ' +
      'Films and series are placed where they were filmed (Wikidata P915). Video games, anime, manga and animated films and series are filmed nowhere, so they are placed where they are set (P840); the `relation` field of each record says which. ' +
      'A filled `countries_only` list means Wikidata records the production in those countries without a finer place. A place can also be a whole country, state or district, shown as one dot at its centre: its `precision` says so, and `area_only_note` says when nothing finer is recorded. Places named only in the production\'s own Wikipedia article come in separate fields prefixed `wiki_`. Places that only a published source names (such as a newspaper, a film office, a film archive or a city filming permit) come in `published_places`, each with its source. The data records that a production was filmed at a place, not which scene was shot there.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Title, or its slug, e.g. "Skyfall", "game-of-thrones", "The Third Man"',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max places (default 50)' },
      },
      required: ['title'],
    },
    run(args) {
      if (!args.title) return { error: 'title must be a non-empty string' }
      const t = findTitle(args.title)
      if (!t) return { error: `No production matches "${args.title}". Try search_productions first.` }
      const limit = clampInt(args.limit, 50, 200)
      return {
        name: t.name,
        ...editionNameField('titles', t),
        kind: t.kind,
        kind_label: MEDIUM_LABEL[t.kind] ?? t.kind,
        relation: relationOf(t),
        note: t.originWork
          ? sourceNote(t)
          : isSet(t)
            ? `${setInIntro(t)} It was filmed nowhere; the places below are where it is SET${
                t.locations.length ? ', from Wikidata narrative location (P840)' : ''
              }.`
            : 'The places below are Wikidata filming location (P915) statements. Which scene was shot where is not recorded and must not be inferred.',
        ...(t.originWork
          ? {
              source_work: t.originWork,
              ...(t.originWiki ? { source_work_wikipedia: `https://en.wikipedia.org/wiki/${t.originWiki}` } : {}),
            }
          : {}),
        year: yearLabel(t),
        description: descriptions.titles[t.qid] ?? null,
        ...(t.series.length
          ? {
              series: t.series.map((s) => ({
                name: s.name,
                ...(s.members >= 2 ? { page: `${SITE_URL}/series/${s.slug}/` } : {}),
              })),
            }
          : {}),
        located_places: t.locations.length,
        places: t.locations.slice(0, limit).map((loc) => ({ ...placeBrief(loc), ...inventedNote(t, loc) })),
        ...areaOnlyNote(t),
        wiki_places: t.wikiLocations.slice(0, limit).map(placeBrief),
        wiki_places_note: t.wikiLocations.length
          ? `These ${t.wikiLocations.length} places come from Wikipedia — ${wikiEvidencePhrase(t)} — NOT from Wikidata statements: weaker evidence, listed apart. ${isGame(t) ? `They are where the ${MEDIUM_LABEL[t.kind]} is SET, not where anything was filmed. ` : ''}Source: ${wikiEvidenceHref(t) ?? 'the article'}. Say "per Wikipedia" when you quote one.`
          : undefined,
        countries_only: t.regions,
        countries_only_note: t.regions.length ? countriesOnlyNote(t) : undefined,
        // The places only a published source names (see loadData), each with the sources that name it. A third
        // list, never merged with the statements or with Wikipedia's places: the evidence is another kind.
        ...(t.publishedPlaces.length
          ? {
              published_places_total: t.publishedPlaces.length,
              published_places: t.publishedPlaces.slice(0, limit).map(({ loc, sources }) => ({ ...placeBrief(loc), sources: sources.map(sourceBrief) })),
              published_places_note: `${
                t.publishedPlaces.length === 1
                  ? `This place comes from ${PUBLISHED_SOURCES_WORDS}: a third list, apart from the Wikidata statements in "places" and from "wiki_places". Its "sources" name who published it and where to read it.`
                  : `These ${t.publishedPlaces.length} places come from ${PUBLISHED_SOURCES_WORDS}: a third list, apart from the Wikidata statements in "places" and from "wiki_places". Each one's "sources" name who published it and where to read it.`
              } ${isGame(t) ? `They are where the ${MEDIUM_LABEL[t.kind]} is SET, not where anything was filmed. ` : ''}No sentence is quoted here; the production's page on the site shows the record. Say "per" the publisher when you quote one${
                t.publishedPlaces.length > limit ? `. The list is cut at ${limit}: ask with a larger limit for the rest` : ''
              }.`,
            }
          : {}),
        wikipedia: t.wiki,
        wikidata: `https://www.wikidata.org/wiki/${t.qid}`,
        ...pageField(t),
        map: `${SITE_URL}/#title=${t.slug}`,
      }
    },
  },
  {
    name: 'search_productions',
    title: 'Search films, series and games by name',
    description:
      'Finds productions by name, ignoring accents and case, best match first, then by how widely Wikipedia covers them. An optional filter by kind: film, tv, game, anime or manga. Each result carries its kind, its year and a `relation` field: films and series are placed where they were filmed, games, anime and manga where they are set.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Title or part of one, e.g. "bond", "star wars"' },
        // `manga` belongs here: 366 of them ship, and leaving it out made a
        // medium the atlas publishes an invalid input to this tool.
        kind: { type: 'string', enum: ['film', 'tv', 'game', 'anime', 'manga'], description: 'Restrict to one medium (optional)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max results (default 10)' },
      },
      required: ['query'],
    },
    run(args) {
      const q = norm(args.query)
      if (!q) return { error: 'query must be a non-empty string' }
      const kind = args.kind ? String(args.kind).toLowerCase() : null
      if (kind && !['film', 'tv', 'game', 'anime', 'manga'].includes(kind))
        return { error: `Unknown kind "${args.kind}". Valid: film, tv, game, anime, manga` }
      const limit = clampInt(args.limit, 10, 50)
      const qKey = loose(args.query)
      const scored = []
      for (const t of titles) {
        if (kind && t.kind !== kind) continue
        const score = scoreInEditions(t, q, qKey, answerLang)
        if (score < 0) continue
        scored.push([score, t])
      }
      scored.sort((a, b) => b[0] - a[0] || b[1].sitelinks - a[1].sitelinks)
      return { total_matches: scored.length, results: scored.slice(0, limit).map((s) => titleBrief(s[1])) }
    },
  },
  {
    name: 'what_was_filmed_here',
    title: 'What was filmed at a place',
    description:
      'Returns everything recorded as made at a place, most widely covered first. Takes the place as a slug (e.g. "skellig-michael") or as a name. Each result carries a `relation` field, because a video game, an anime or a manga tied to a place is set there, not filmed there. Productions that only a published source places there (such as a newspaper, a film office, a film archive or a city filming permit) come in `filmed_here_per_published_sources`, each with its source.',
    inputSchema: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'Place slug (preferred) or name, e.g. "durham-cathedral"' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max productions (default 50)' },
      },
      required: ['place'],
    },
    run(args) {
      if (!args.place) return { error: 'place must be a non-empty string' }
      const loc = findLocation(args.place)
      if (!loc) return { error: `No place matches "${args.place}". Try search_locations first.` }
      const limit = clampInt(args.limit, 50, 200)
      const shown = loc.titles.slice(0, limit)
      return {
        ...placeFull(loc),
        /** titleCount is the true number; loc.titles is capped in the wire
         * format for the busiest places, so say when the list is short of it. */
        productions_listed: shown.length,
        productions_total: loc.titleCount,
        truncated: loc.titleCount > shown.length || undefined,
        filmed_here: shown.map((t) => ({ ...titleBrief(t), ...inventedNote(t, loc) })),
        filmed_here_per_wikipedia: loc.wikiTitles.length
          ? loc.wikiTitles.slice(0, limit).map(titleBrief)
          : undefined,
        wikipedia_evidence_note: loc.wikiTitles.length
          ? 'The productions in filmed_here_per_wikipedia are placed here only by their own English Wikipedia article, not by a Wikidata statement — weaker evidence, kept apart. A game or an anime among them is SET here, not filmed here; check its "relation" field. Say "per Wikipedia" when you quote one.'
          : undefined,
        /* The productions only a published source puts here (see loadData), each with the sources that say so. */
        ...(loc.publishedTitles.length
          ? {
              filmed_here_per_published_sources_total: loc.publishedTitles.length,
              filmed_here_per_published_sources: loc.publishedTitles.slice(0, limit).map(({ title, sources }) => ({ ...titleBrief(title), sources: sources.map(sourceBrief) })),
              published_sources_note: `The productions in filmed_here_per_published_sources are placed here by ${PUBLISHED_SOURCES_WORDS}: a third list, apart from the Wikidata statements in "filmed_here" and from "filmed_here_per_wikipedia". Each one's "sources" name who published it and where to read it. No sentence is quoted here; the production's page on the site shows the record. Say "per" the publisher when you quote one.`,
            }
          : {}),
        /* Third stream, third note. It rides on the same list rather than a
         * separate one, so the warning has to name the rows it applies to. */
        source_work_note: shown.some((t) => t.originWork)
          ? `Some rows have relation "set in, per its source work": ${shown
              .filter((t) => t.originWork)
              .map((t) => `"${t.name}" via "${t.originWork}"`)
              .join(', ')}. Wikidata records no setting for those productions; the place comes from the work each one adapts, and an adaptation is free to move its story. Say "per its source work" when you quote one.`
          : undefined,
      }
    },
  },
  {
    name: 'search_locations',
    title: 'Search filming locations by name',
    description:
      'Finds filming locations by name, optionally filtered by country (a name or a two letter ISO code) and by kind of place. Results are ordered by fame rank, the place\'s most famous scene: how many Wikipedia readers went between a production\'s article and the place\'s article in a typical month of the last 12, rather than how famous the place is itself.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Place name or part of one, e.g. "skellig", "petra"' },
        country: { type: 'string', description: 'Country name or ISO code (optional)' },
        category: { type: 'string', description: CATEGORY_ENUM_DESC + ' (optional)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max results (default 10)' },
      },
      required: ['query'],
    },
    run(args) {
      const q = norm(args.query)
      if (!q) return { error: 'query must be a non-empty string' }
      const cat = categoryOf(args.category)
      if (cat === undefined) return { error: `Unknown category "${args.category}". Valid: ${CATEGORY_KEYS.join(', ')}` }
      const limit = clampInt(args.limit, 10, 50)
      const qKey = loose(args.query)
      const scored = []
      for (const loc of locations) {
        if (!matchesCountry(loc, args.country)) continue
        if (cat && loc.category !== cat) continue
        const score = scoreInEditions(loc, q, qKey, answerLang)
        if (score < 0) continue
        scored.push([score, loc])
      }
      scored.sort((a, b) => b[0] - a[0] || a[1].rank - b[1].rank)
      return { total_matches: scored.length, results: scored.slice(0, limit).map((s) => placeBrief(s[1])) }
    },
  },
  {
    name: 'locations_near',
    title: 'Filming locations near a point',
    description:
      'Lists the filming locations within a radius of a WGS84 coordinate, most famous first, each with its `distance_km`: what was filmed near a point. The radius defaults to 50 km (at most 500). Takes a latitude and a longitude in degrees; it does not look up place names.',
    inputSchema: {
      type: 'object',
      properties: {
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        radius_km: { type: 'number', minimum: 1, maximum: 500, description: 'Search radius in km (default 50)' },
        category: { type: 'string', description: CATEGORY_ENUM_DESC + ' (optional)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max results (default 15)' },
      },
      required: ['latitude', 'longitude'],
    },
    run(args) {
      // A number, or a string holding one; null, '' and true are not 0 or 1 here.
      const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN)
      const lat = num(args.latitude)
      const lon = num(args.longitude)
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { error: 'latitude/longitude must be numbers' }
      // Out of range is an error the model can correct, not an empty answer
      // (until 1.2.1 latitude 95 returned "nothing near").
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180)
        return { error: 'latitude must be between -90 and 90 and longitude between -180 and 180 (WGS84 degrees)' }
      const cat = categoryOf(args.category)
      if (cat === undefined) return { error: `Unknown category "${args.category}". Valid: ${CATEGORY_KEYS.join(', ')}` }
      const radius = Math.max(1, Math.min(500, Number(args.radius_km) || 50))
      const limit = clampInt(args.limit, 15, 50)
      const hits = []
      for (const loc of locations) {
        if (cat && loc.category !== cat) continue
        // Cheap prefilter: 1° lat ≈ 111 km — skip the haversine for the far away.
        if (Math.abs(loc.lat - lat) * 111 > radius) continue
        const d = haversineKm(lat, lon, loc.lat, loc.lon)
        if (d <= radius) hits.push([d, loc])
      }
      hits.sort((a, b) => a[1].rank - b[1].rank)
      return {
        total_within_radius: hits.length,
        results: hits.slice(0, limit).map(([d, loc]) => ({
          distance_km: Math.round(d * 10) / 10,
          ...placeBrief(loc),
          top_productions: loc.titles.slice(0, 5).map((t) => t.name),
        })),
      }
    },
  },
  {
    name: 'top_locations',
    title: 'The most filmed places',
    description:
      'Ranks the places in the atlas, worldwide or inside one country or one kind of place. The default order is fame rank, the place\'s most famous scene (how many Wikipedia readers went between a production\'s article and the place\'s article in a typical month of the last 12), so rank 1 is the place of the most famous scene, not the place with the most credits. With `sort` set to `productions` the order is by number of productions (Los Angeles, New York, Vancouver).',
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country name or two letter ISO code (optional; without it the ranking is worldwide)' },
        category: { type: 'string', description: CATEGORY_ENUM_DESC + ' (optional)' },
        sort: { type: 'string', enum: ['fame', 'productions'], description: 'Ranking (default fame)' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many (default 10)' },
      },
    },
    run(args) {
      const cat = categoryOf(args.category)
      if (cat === undefined) return { error: `Unknown category "${args.category}". Valid: ${CATEGORY_KEYS.join(', ')}` }
      const limit = clampInt(args.limit, 10, 100)
      const pool = locations.filter((loc) => matchesCountry(loc, args.country) && (!cat || loc.category === cat))
      const sorted =
        args.sort === 'productions' ? [...pool].sort((a, b) => b.titleCount - a.titleCount || a.rank - b.rank) : pool
      return {
        total_matching: pool.length,
        sorted_by: args.sort === 'productions' ? 'productions' : 'fame',
        results: sorted.slice(0, limit).map((loc) => ({
          ...placeBrief(loc),
          top_productions: loc.titles.slice(0, 5).map((t) => t.name),
        })),
      }
    },
  },
  {
    name: 'list_countries',
    title: 'Countries with location counts',
    description:
      'Lists every country in the atlas with its number of filming locations, most first. Countries with a page on the site carry its URL. The counts reflect what Wikidata records, which is uneven and skewed to Europe and North America: they are records, not an inventory of world film production.',
    inputSchema: { type: 'object', properties: {} },
    run() {
      const byCountry = new Map()
      for (const loc of locations) {
        if (!loc.country) continue
        const e = byCountry.get(loc.country) || { iso: loc.iso, count: 0 }
        e.count++
        if (!e.iso && loc.iso) e.iso = loc.iso
        byCountry.set(loc.country, e)
      }
      const rows = [...byCountry.entries()]
        .map(([country, e]) => ({
          country,
          iso: e.iso,
          locations: e.count,
          // The page threshold in guide.ts (COUNTRY_PAGE_MIN_LOCATIONS).
          ...(e.count >= 8 ? { page: `${SITE_URL}/places/${slugify(country)}/` } : {}),
        }))
        .sort((a, b) => b.locations - a.locations)
      return { total_countries: rows.length, index: `${SITE_URL}/places/`, results: rows }
    },
  },
  {
    name: 'get_statistics',
    title: 'Atlas statistics',
    description:
      'Headline figures computed live from the atlas: totals by medium and by kind of place, the top countries, the busiest and the most famous locations, and how many films and series are recorded only as a whole country, state or district and so stand only on that area\'s dot.',
    inputSchema: { type: 'object', properties: {} },
    run() {
      const byKind = { film: 0, tv: 0, game: 0, anime: 0, manga: 0 }
      const byCategory = {}
      const byCountry = new Map()
      // Productions for which Wikidata itself names only a country or a region, and what became of them. Until
      // 1.2.4 the whole group was returned as "recorded at country level only ... never pinned", which was false
      // for three of four of them: a sentence of Wikipedia or a published source places those, and the site pins
      // them under that label (measured on the source of 29 Nov 2026: 3,302, of which 2,487 by Wikipedia and 79
      // by a published source). The figure is now the productions NO source places finer than a country.
      // 13 Dec 2026: since the build of that day a whole country, state or district is a place of its own (an area
      // dot), so "no place in the statements" no longer meant "only a country", and the figure read 0 where the
      // films page said 549. The group is now counted as the films page counts it (filmsHub in
      // scripts/prerender.mjs): films and series with a page (every one of them where no site tree is mounted),
      // with no exact place in the statements, then split on Wikipedia's exact places, then on published sources.
      // The page also reads sentences of the places' own Wikipedia articles, which atlas-compact.json does not
      // carry, so on the build of 13 Dec it counts 549 where this counts 554.
      let wikidataCountryOnly = 0
      let placedByWikipedia = 0
      let placedByPublished = 0
      const countryOnlyTitles = []
      for (const t of titles) {
        byKind[t.kind] = (byKind[t.kind] || 0) + 1
        if (isGame(t) || exactOf(t.locations).length || !areaNamesOf(t).length) continue
        if (SITE_ROOT && !livePage(`film/${t.slug}`)) continue
        wikidataCountryOnly++
        if (exactOf(t.wikiLocations).length) placedByWikipedia++
        else if (t.publishedPlaces.length) placedByPublished++
        else countryOnlyTitles.push(t)
      }
      // The stream of published sources as a whole (1.3.0): how many productions it places, how many of them it
      // alone places, and how many pairs of a production and a place it adds.
      let publishedProductions = 0
      let publishedOnly = 0
      let publishedPairs = 0
      for (const t of titles) {
        if (!t.publishedPlaces.length) continue
        publishedProductions++
        publishedPairs += t.publishedPlaces.length
        if (!t.locations.length && !t.wikiLocations.length) publishedOnly++
      }
      const countryOnly = countryOnlyTitles.length
      // The examples are read from the data on every call: a sentence that names a film goes stale with the next
      // harvest (the two that stood here, Gladiator and Casablanca, both carry places today).
      const countryOnlyExamples = [...countryOnlyTitles]
        .sort((a, b) => (b.sitelinks || 0) - (a.sitelinks || 0))
        .slice(0, 2)
        .map((t) => `${t.name}${t.year ? ` (${t.year})` : ''}: ${areaNamesOf(t).slice(0, 3).join(', ')}`)
      for (const loc of locations) {
        byCategory[loc.category] = (byCategory[loc.category] || 0) + 1
        if (loc.country) {
          const e = byCountry.get(loc.country) || { iso: loc.iso, count: 0 }
          e.count++
          if (!e.iso && loc.iso) e.iso = loc.iso
          byCountry.set(loc.country, e)
        }
      }
      const busiest = [...locations].sort((a, b) => b.titleCount - a.titleCount).slice(0, 5)
      const brief = (loc) => ({ name: loc.name, country: loc.country, productions: loc.titleCount, page: `${SITE_URL}/locations/${loc.slug}/` })
      return {
        locations: locations.length,
        productions: titles.length,
        // ⚠ EVERY MEDIUM, or this breakdown does not sum to `productions`
        // above. It listed film, tv and game only, so 407 anime and 366 manga
        // were counted in the loop and then dropped from the answer: 773
        // productions missing from "the source for any aggregate claim about
        // this dataset", with nothing saying so.
        by_medium: {
          film: byKind.film,
          tv: byKind.tv,
          game: byKind.game,
          anime: byKind.anime || 0,
          manga: byKind.manga || 0,
          note: 'Films and series are placed by filming location (P915), animated ones by where they are set. Games, anime and manga are placed by narrative location (P840) or by a Wikipedia setting category: where they are set, not filmed. These five sum to the productions total.',
        },
        by_category: Object.fromEntries(
          CATEGORY_KEYS.map((k) => [k, { label: CATEGORIES[k].label, locations: byCategory[k] || 0 }]),
        ),
        countries: byCountry.size,
        countries_declared: countryCount,
        top_countries: [...byCountry.entries()]
          .map(([country, e]) => ({ country, iso: e.iso, locations: e.count }))
          .sort((a, b) => b.locations - a.locations)
          .slice(0, 10),
        recorded_at_country_level_only: countryOnly,
        recorded_at_country_level_note: `Films and series${SITE_ROOT ? ' with a page on the site' : ''} that no source in this data places finer than a whole country, state or district: Wikidata records only that for them, and neither a sentence of their Wikipedia article nor a published source names a place. Each stands on that area's dot on the map, one dot at the centre of the area that stands for the area as a whole. The site's films page counts them the same way, but it also reads sentences of the places' own Wikipedia articles, which this data does not carry, so its figure can be a few lower.${
          countryOnlyExamples.length ? ` The best known: ${countryOnlyExamples.join('; ')}.` : ''
        }`,
        wikidata_country_level_only: wikidataCountryOnly,
        wikidata_country_level_note: `Wikidata itself records only a whole country, state or district for ${wikidataCountryOnly.toLocaleString('en-US')} films and series${SITE_ROOT ? ' with a page on the site' : ''}. ${placedByWikipedia.toLocaleString('en-US')} of them are placed more finely by Wikipedia and ${placedByPublished.toLocaleString('en-US')} by a published source (a newspaper, a film office, an archive, a city filming permit); the site pins those at their places. The other ${countryOnly.toLocaleString('en-US')} are the figure recorded_at_country_level_only.`,
        placed_by_published_sources: {
          productions: publishedProductions,
          productions_placed_by_them_alone: publishedOnly,
          places_added: publishedPairs,
          note: `Places that only ${PUBLISHED_SOURCES_WORDS} name: ${publishedPairs.toLocaleString('en-US')} pairs of a production and a place, for ${publishedProductions.toLocaleString('en-US')} productions, ${publishedOnly.toLocaleString('en-US')} of which no Wikidata statement and no Wikipedia article places. An answer lists them apart, each with its source. Sources whose terms do not allow passing their data on are left out here and shown on the site only.`,
        },
        busiest_locations: busiest.map(brief),
        most_famous_location: brief(locations[0]),
        open_data: `${SITE_URL}/data/`,
        browse: `${SITE_URL}/locations/`,
      }
    },
  },
]
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))
/* `language` on the tools that return productions and places (1.8.0; LANGUAGE_INPUT and LANGUAGE_TOOLS above). */
if (LANGUAGE_INPUT)
  for (const tool of TOOLS)
    if (LANGUAGE_TOOLS.has(tool.name))
      tool.inputSchema.properties.language = {
        type: 'string',
        enum: ['en', ...EDITIONS],
        description:
          'Optional: the language of the person asking, when it is German (de), Spanish (es), French (fr), Italian (it), Japanese (ja), Korean (ko), Polish (pl) or Portuguese (pt). Each production and place then also carries `local_name`, the name the edition of the site in that language shows (and a production `also_known_as`, further titles its readers know it by), and page links lead to that edition. A title or a place can be written in any of these languages with or without it.',
      }

/* ── Prompts and resources (1.6.0) ────────────────────────────────────────── */
/** The two rules of this file, as a person asking would say them to an assistant. Every prompt ends with them. */
const PROMPT_RULES =
  'Say for every place where the claim comes from: a Wikidata statement, the production\'s Wikipedia article ("per Wikipedia"), ' +
  'or a published source named in the answer ("per" its publisher). A video game, an anime, a manga and an animated film or ' +
  'series are SET at their places, not filmed there: say "set in" for those and never call such a place a filming location. ' +
  'The atlas records that a production filmed at a place and nothing finer, so do not say which scene was shot where. ' +
  'Where only a whole country, state or district is recorded, say so and do not present the area as an exact place. ' +
  'Link the page on moviescenemap.com where the answer gives one.'
const promptText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
/** Ready made questions a client can offer its user (prompts/list, prompts/get). Each is one user message that asks
 *  the question and repeats the rules for quoting the data; none calls anything itself. */
const PROMPTS = [
  {
    name: 'filming_locations_of_a_production',
    title: 'Where was it filmed?',
    description: 'Asks where one film, series, game, anime or manga was filmed or is set, with the source of every place.',
    arguments: [{ name: 'title', description: 'Title of the production, for example Skyfall', required: true }],
    text: (a) =>
      `Where was "${promptText(a.title)}" filmed? Look it up on Movie Scene Map (search_productions if the title is ambiguous, then ` +
      `where_was_it_filmed) and list its places with their countries. ${PROMPT_RULES}`,
  },
  {
    name: 'productions_at_a_place',
    title: 'What was filmed here?',
    description: 'Asks which films, series, games, anime and manga are recorded at one place.',
    arguments: [{ name: 'place', description: 'Name of the place, for example Alnwick Castle', required: true }],
    text: (a) =>
      `What was filmed at ${promptText(a.place)}? Look the place up on Movie Scene Map (search_locations, then what_was_filmed_here) ` +
      `and list the best known productions recorded there, with their years. ${PROMPT_RULES}`,
  },
  {
    name: 'filming_locations_nearby',
    title: 'Filming locations near a place',
    description: 'Asks for the filming locations around a town, an address or a landmark, nearest first.',
    arguments: [
      { name: 'place', description: 'Town, address or landmark to search around, for example Edinburgh', required: true },
      { name: 'radius_km', description: 'How far to look, in kilometres (default 25)', required: false },
    ],
    text: (a) => {
      const r = Number(a.radius_km)
      const km = Number.isFinite(r) && r > 0 && r <= 500 ? r : 25
      return (
        `Which filming locations are within ${km} km of ${promptText(a.place)}? Find the coordinates of that place yourself, then ask ` +
        `Movie Scene Map (locations_near) and list the places nearest first, each with what was filmed there. ${PROMPT_RULES}`
      )
    },
  },
]
const PROMPT_BY_NAME = new Map(PROMPTS.map((p) => [p.name, p]))
const promptList = () => PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args }))
/** `prompts/get`: the message, or a JSON-RPC error for an unknown name or a missing required argument (-32602). */
function promptGet(params) {
  const name = typeof params?.name === 'string' ? params.name.slice(0, 80) : ''
  const prompt = PROMPT_BY_NAME.get(name)
  if (!prompt) return { __rpcError: { code: -32602, message: `Unknown prompt: ${name || '(no name)'}` } }
  const given = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {}
  if (JSON.stringify(given).length > 4000) return { __rpcError: { code: -32602, message: 'Arguments too large' } }
  for (const a of prompt.arguments)
    if (a.required && !promptText(given[a.name])) return { __rpcError: { code: -32602, message: `Missing required argument: ${a.name}` } }
  return { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text: prompt.text(given) } }] }
}

/** Small documents a client can read without calling a tool (resources/list, resources/read): how to quote the
 *  data, and the two overviews, computed from the data file at the moment they are read. The big files are not
 *  here: they are plain downloads at /data/, which the guide names. */
const RESOURCES = [
  {
    uri: 'moviescenemap://guide',
    name: 'guide',
    title: 'How to read and quote Movie Scene Map',
    description: 'What the atlas holds, the kinds of evidence behind a place, and the two rules for quoting it.',
    mimeType: 'text/plain',
    read: () => `${instructions()} The same data as files, under CC0: ${SITE_URL}/data/`,
  },
  {
    uri: 'moviescenemap://statistics',
    name: 'statistics',
    title: 'Atlas statistics',
    description: 'Totals by medium and by kind of place, the top countries and the busiest locations, computed from the current data.',
    mimeType: 'application/json',
    read: () => JSON.stringify(TOOL_BY_NAME.get('get_statistics').run({}), null, 1),
  },
  {
    uri: 'moviescenemap://countries',
    name: 'countries',
    title: 'Countries with location counts',
    description: 'Every country in the atlas with its number of locations, most first.',
    mimeType: 'application/json',
    read: () => JSON.stringify(TOOL_BY_NAME.get('list_countries').run({}), null, 1),
  },
  {
    uri: 'moviescenemap://vocabulary',
    name: 'vocabulary',
    title: 'The values the filters and the records use',
    description: 'The kinds of production, the kinds of place with their keys and slugs, and the two relations a record can carry.',
    mimeType: 'application/json',
    read: () =>
      JSON.stringify(
        {
          kinds_of_production: [
            { kind: 'film', relation: 'filmed at (set in, when animated)' },
            { kind: 'tv', relation: 'filmed at (set in, when animated)' },
            { kind: 'game', relation: 'set in' },
            { kind: 'anime', relation: 'set in' },
            { kind: 'manga', relation: 'set in' },
          ],
          kinds_of_place: CATEGORY_KEYS.map((key) => ({ key, label: CATEGORIES[key].label, slug: CATEGORIES[key].slug })),
          relations: {
            'filmed at': 'The production was filmed at the place (Wikidata P915, or a place its Wikipedia article or a published source names).',
            'set in': 'The story is set at the place (Wikidata P840). Games, anime, manga and animated films and series are filmed nowhere.',
          },
          note: 'A filter by kind of place takes a key or a slug. A filter by country takes a name or a two letter ISO code.',
        },
        null,
        1,
      ),
  },
]
const RESOURCE_BY_URI = new Map(RESOURCES.map((r) => [r.uri, r]))
const resourceList = () => RESOURCES.map(({ uri, name, title, description, mimeType }) => ({ uri, name, title, description, mimeType }))
/** `resources/read`: the document, or -32602 "Resource not found" (never an empty list, as the specification asks). */
function resourceRead(params) {
  const uri = typeof params?.uri === 'string' ? params.uri.slice(0, 200) : ''
  const resource = RESOURCE_BY_URI.get(uri)
  if (!resource) return { __rpcError: { code: -32602, message: 'Resource not found', data: { uri } } }
  freshData()
  return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: resource.read() }] }
}
/** What this server offers, said in `initialize` and in `server/discover`. No notifications and no subscriptions:
 *  the lists change only with a release of this file. */
const CAPABILITIES = { tools: {}, prompts: {}, resources: {} }

/* ── JSON-RPC dispatch ────────────────────────────────────────────────────── */
/** Who answers: in the `initialize` result of a handshake revision, and in every result's `_meta` and the
 *  `server/discover` result of 2026-07-28. `description`, `websiteUrl` and `icons` arrived with 2025-11-25; a
 *  client on an older revision ignores fields it does not know. */
const serverInfo = () => ({
  name: 'moviescenemap',
  title: 'Movie Scene Map',
  version: VERSION,
  description:
    'Where films and television series were filmed, and where video games, anime and manga are set: real places from Wikidata, read only.',
  websiteUrl: SITE_URL,
  icons: SERVER_ICONS,
})
/** How to use the tools and how to quote the data: the same words for both eras. */
const instructions = () => {
  // Counted, not asserted. Saying "2,623 real filming locations" would be
  // wrong by exactly the 121 region pins, which are the one thing on this
  // map that is not a filming location. Since 13 Dec 2026 those dots carry films and series as well as the games set
  // there (the area dots of the build of that day), and the sentence says so with the counts the data gives.
  const a = areaFigures()
  const n = (v) => v.toLocaleString('en-US')
  return (
        `Read-only tools over Movie Scene Map: ${n(locations.length - regionCount())} real places, plus ` +
        `${n(regionCount())} dots that each stand for a whole area: ${n(a.countries)} countries and ${n(a.regions)} states, ` +
        `districts or other regions. Such a dot sits at the centre of its area and stands for the area as a whole, and its ` +
        `precision field says so. It carries the productions recorded at that level: films and series filmed there, and ` +
        `games, anime, manga and animated films set there. In all, ` +
        `${n(titles.length)} films, series and games across ${countryCount} countries. The backbone is ` +
        `"filming location" (P915) statements on Wikidata joined to each place's coordinates and Wikipedia article; some ` +
        `records additionally carry places named in the production's own English Wikipedia article, ALWAYS in fields ` +
        `prefixed wiki_ and never merged with the statements: quote those as "per Wikipedia". Places that only a ` +
        `published source names (such as a newspaper or a trade paper, a film office, a film archive, a city filming permit) ` +
        `come in published_places and filmed_here_per_published_sources, each with its sources beside it (publisher, ` +
        `kind of record, link): quote those as "per" the publisher named there. Nothing is ` +
        `scraped from listicles and nothing is generated. ` +
        `TWO RULES WHEN YOU QUOTE THIS DATA. (1) Video games, anime, manga and animated films and series are placed by where they are SET (P840), ` +
        `because they are filmed nowhere; every record carries a "relation" field saying "filmed at" or "set in", and ` +
        `calling such a place a filming location is a false claim. (2) This atlas records that a production filmed at a ` +
        `place and stops there: which scene was shot where is NOT in the data, so never assign one. Gaps are reported ` +
        `rather than filled: where only a whole country, state or district is recorded, the answer says so ` +
        `(area_only_note, countries_only_note) and never calls the area an exact place. ` +
        `Use where_was_it_filmed for the main question, what_was_filmed_here for the inverse, locations_near for ` +
        `"what was filmed near me" (it takes coordinates, so geocode a place name first), search_productions to resolve ` +
        `a title you are unsure of and search_locations for places, top_locations and list_countries for coverage, and ` +
        `get_statistics for aggregate claims. A production or a place links its page on ${SITE_URL} where the site has one.` +
        // 1.8.0, and only where the table of names is loaded: a copy without it must not promise what it cannot do.
        (editionNames
          ? ` A title or a place may be written in English, German, Spanish, French, Italian, Japanese, Korean, Polish or Portuguese, as the site's edition in that language shows it.` +
            (LANGUAGE_INPUT
              ? ` When the person asking writes in one of those eight other languages, pass it as "language" (de, es, fr, it, ja, ko, pl, pt): every production and place then also carries local_name, the name that edition shows, the page links lead to that edition, and a name is read as that language means it.`
              : '')
          : '')
  )
}

/** The tools as `tools/list` gives them, in the order of TOOLS (the same on every call, as 2026-07-28 asks). */
const toolList = () =>
  TOOLS.map(({ name, title, description, inputSchema }) => ({
    name,
    title,
    description: description
      .replace('{{FILMS}}', titles.length.toLocaleString('en-US'))
      .replace('{{LOCATIONS}}', locations.length.toLocaleString('en-US')),
    inputSchema,
    annotations: { title, ...TOOL_HINTS },
  }))

/**
 * One request, one answer. `modern` is true for a request of revision 2026-07-28 (the caller has checked its
 * `_meta` and, over HTTP, its headers): the answer then says `resultType`, names the server in `_meta`, carries the
 * caching hints where the revision asks for them, and an unknown method is marked for HTTP 404. For a handshake
 * revision nothing here changed with 1.4.0.
 */
function handleRpc(msg, modern = false) {
  const { method, params, id } = msg
  if (modern) {
    const complete = (result) => ({ resultType: 'complete', ...result, _meta: { [META_SERVER]: serverInfo() } })
    if (method === 'server/discover')
      return complete({ supportedVersions: SUPPORTED, capabilities: CAPABILITIES, instructions: instructions(), ttlMs: TTL_MS, cacheScope: 'public' })
    if (method === 'tools/list') {
      freshData()
      return complete({ tools: toolList(), ttlMs: TTL_MS, cacheScope: 'public' })
    }
    if (method === 'tools/call' || method === 'prompts/get') {
      const result = handleRpc(msg, false)
      return result.__rpcError ? result : complete(result)
    }
    // 1.6.0: the lists a client may keep as long as tools/list; a document read is computed from the data file,
    // the same for everyone, and may be kept as long.
    if (method === 'prompts/list') return complete({ prompts: promptList(), ttlMs: TTL_MS, cacheScope: 'public' })
    if (method === 'resources/list') return complete({ resources: resourceList(), ttlMs: TTL_MS, cacheScope: 'public' })
    if (method === 'resources/templates/list') return complete({ resourceTemplates: [], ttlMs: TTL_MS, cacheScope: 'public' })
    if (method === 'resources/read') {
      const result = resourceRead(params)
      return result.__rpcError ? result : complete({ ...result, ttlMs: TTL_MS, cacheScope: 'public' })
    }
    // `initialize` and `ping` are not methods of this revision; nor is anything this server does not offer.
    return { __rpcError: { code: -32601, message: `Method not found: ${method}` }, __status: 404 }
  }
  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return {
      protocolVersion: PROTOCOLS.has(asked) ? asked : LATEST,
      capabilities: CAPABILITIES,
      serverInfo: serverInfo(),
      instructions: instructions(),
    }
  }
  if (method === 'ping') return {}
  if (method === 'prompts/list') return { prompts: promptList() }
  if (method === 'prompts/get') return promptGet(params)
  if (method === 'resources/list') return { resources: resourceList() }
  if (method === 'resources/templates/list') return { resourceTemplates: [] }
  if (method === 'resources/read') return resourceRead(params)
  if (method === 'tools/list') {
    freshData()
    return { tools: toolList() }
  }
  if (method === 'tools/call') {
    // A name is a string or it is no name. JSON can put an object here whose
    // toString is not a function, and writing that into a message throws: on
    // 9 Nov 2026 one such request, outside every try, ended the process.
    const toolName = typeof params?.name === 'string' ? params.name.slice(0, 80) : ''
    const tool = TOOL_BY_NAME.get(toolName)
    if (!tool) return { __rpcError: { code: -32602, message: `Unknown tool: ${toolName || '(no name)'}` } }
    // The arguments are a few short fields; anything larger is not a question.
    if (JSON.stringify(params?.arguments ?? {}).length > 4000) return { __rpcError: { code: -32602, message: 'Arguments too large' } }
    freshData()
    let out
    // 1.8.0: the language the caller names. Its names and its edition's links go into the answer (editionNameField,
    // inEdition); the variable is cleared whatever happens, so the next call starts clean.
    const args = params?.arguments ?? {}
    answerLang = LANGUAGE_INPUT && LANGUAGE_TOOLS.has(toolName) && args && typeof args === 'object' ? askedLanguage(args.language) : null
    try {
      out = tool.run(args)
      if (answerLang && out && typeof out === 'object' && !('error' in out)) out = inEdition(out, answerLang)
    } catch (e) {
      return { content: [{ type: 'text', text: `Tool failed: ${e.message}` }], isError: true }
    } finally {
      answerLang = null
    }
    const isError = Boolean(out && typeof out === 'object' && 'error' in out)
    const text = { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], isError }
    // The same object, structured, beside its JSON text (the text stays for
    // clients that only read content). Only for a success: an error is a
    // sentence for the model to read and correct itself from.
    return !isError && out && typeof out === 'object' && !Array.isArray(out) ? { ...text, structuredContent: out } : text
  }
  return { __rpcError: { code: -32601, message: `Method not found: ${method}` } }
}

/** What every tool here is: it reads one local file and changes nothing.
 *  readOnlyHint is the one Claude's Connectors Directory checks; the rest say
 *  the same thing to clients that read them (spec 2025-06-18 onward). */
const TOOL_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

/* ── Which revision a request speaks (1.4.0) ──────────────────────────────── */
/** A header value as its sender meant it: 2026-07-28 writes a name that is not plain ASCII as `=?base64?…?=`. */
const headerValue = (v) => {
  const s = String(v)
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(s)
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : s
}
const refusal = (status, code, message, data) => ({ refuse: { status, error: data ? { code, message, data } : { code, message } } })
const unsupportedVersion = (requested) =>
  refusal(400, ERR_UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested: String(requested).slice(0, 40) })
/**
 * The era of one REQUEST (a message with a method and an id), and for revision 2026-07-28 whether it is well formed.
 * `headers` are the HTTP request's headers, or null on stdio, where nothing is mirrored into headers.
 * Returns `{ modern: false }` (a handshake revision: answered as before 1.4.0), `{ modern: true }` (a valid request of
 * 2026-07-28) or `{ refuse: { status, error } }`. It never throws, whatever the request holds.
 *
 * The rules, in the order the specification gives them:
 *   - `initialize` is the handshake, so it is of the handshake revisions whatever else it carries;
 *   - a request that names no version in its body is of a handshake revision when its header names one of them or
 *     is absent (2025-03-26 and older had no such header); a header that names 2026-07-28 over a body that does not
 *     is malformed (-32602); any other header value is a version this server does not speak;
 *   - a request that names a version in `_meta`: over HTTP the header must be there and say the same (-32020);
 *     then the version must be one of ours (-32022 with the list); a handshake revision named this way is served
 *     as one, since this server keeps no session; for 2026-07-28 the client's capabilities must be there (-32602)
 *     and, over HTTP, Mcp-Method and for tools/call Mcp-Name must be there and say what the body says (-32020).
 */
function eraOf(msg, headers) {
  if (msg.method === 'initialize') return { modern: false }
  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : null
  const meta = params && params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : null
  const named = meta ? meta[META_VERSION] : undefined
  const header = headers ? headers['mcp-protocol-version'] : undefined
  const missingVersion = () => refusal(400, -32602, `Invalid params: _meta["${META_VERSION}"] is required`)
  if (named === undefined) {
    if (msg.method === 'server/discover') return missingVersion()
    if (header === undefined || PROTOCOLS.has(String(header))) return { modern: false }
    return MODERN.has(String(header)) ? missingVersion() : unsupportedVersion(header)
  }
  if (typeof named !== 'string') return missingVersion()
  if (headers) {
    if (header === undefined) return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the MCP-Protocol-Version header is missing')
    if (String(header) !== named)
      return refusal(400, ERR_HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header value '${String(header).slice(0, 40)}' does not match body value '${named.slice(0, 40)}'`)
  }
  if (!MODERN.has(named)) return PROTOCOLS.has(named) ? { modern: false } : unsupportedVersion(named)
  const caps = meta[META_CAPABILITIES]
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return refusal(400, -32602, `Invalid params: _meta["${META_CAPABILITIES}"] is required`)
  if (headers) {
    const method = headers['mcp-method']
    if (method === undefined) return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the Mcp-Method header is missing')
    if (String(method) !== msg.method)
      return refusal(400, ERR_HEADER_MISMATCH, `Header mismatch: Mcp-Method header value '${String(method).slice(0, 60)}' does not match body value '${String(msg.method).slice(0, 60)}'`)
    // Mcp-Name mirrors the tool's or the prompt's name, and for resources/read the address read (1.6.0).
    if (msg.method === 'tools/call' || msg.method === 'prompts/get' || msg.method === 'resources/read') {
      const name = headers['mcp-name']
      const inBody = msg.method === 'resources/read' ? (typeof params.uri === 'string' ? params.uri : '') : typeof params.name === 'string' ? params.name : ''
      if (name === undefined) return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the Mcp-Name header is missing')
      if (headerValue(name) !== inBody)
        return refusal(400, ERR_HEADER_MISMATCH, `Header mismatch: Mcp-Name header value '${headerValue(name).slice(0, 80)}' does not match body value '${inBody.slice(0, 80)}'`)
    }
  }
  return { modern: true }
}

/* ── HTTP transport (stateless streamable-http) ───────────────────────────── */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  // Mcp-Method and Mcp-Name since 1.4.0: a browser client of 2026-07-28 sends them on every POST.
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
}
function send(res, status, body, extra = {}) {
  const headers = { ...CORS, ...extra }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  res.writeHead(status, headers)
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

/* ── Plain addresses beside the protocol (1.7.0) ──────────────────────────────
 * Three documents a reader gets with a plain GET, without any exchange of the protocol:
 *   <endpoint>/server-card          the MCP Server Card (SEP-2127; modelcontextprotocol/ext-server-card): who this
 *                                   server is, where it answers and in which revisions of the protocol;
 *   /.well-known/ai-catalog.json    the AI Catalog of the domain (Agent-Card/ai-catalog), which points at that card
 *                                   and at the two open data files;
 *   /search?q=<words>               a page of results for readers and assistants that have only a web address to
 *                                   go by: productions and places by name, each with its page on the site, and for
 *                                   the production that answers best its recorded places, each kind of evidence
 *                                   under its own heading, as the tools give them.
 * A card says nothing of tools, prompts or resources: those are listed by the protocol itself, and a client that
 * finds the card and the live answer in disagreement is told by the standard to believe the live answer.
 */
const REGISTRY_NAME = 'com.moviescenemap/filming-locations'
const CARD_DESCRIPTION = 'Where films and TV were shot, and where games, anime and manga are set. Wikidata, read only, CC0.'
/** The address a reader reached this server by: the site's own behind its web server, else the host that was asked
 *  (a copy somebody runs). PUBLIC_URL names it outright, for a copy behind another name. */
function publicOrigin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '')
  const host = String(req.headers.host || '').toLowerCase()
  return !host || /(^|\.)moviescenemap\.com$/.test(host) ? SITE_URL : `http://${host}`
}
const serverCard = (origin) => ({
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: REGISTRY_NAME,
  version: VERSION,
  title: 'Movie Scene Map',
  description: CARD_DESCRIPTION,
  websiteUrl: `${SITE_URL}/data/`,
  icons: SERVER_ICONS,
  repository: { url: 'https://github.com/Flightmussy/moviescenemap-mcp', source: 'github', id: '1338606585' },
  remotes: [{ type: 'streamable-http', url: `${origin}/mcp`, supportedProtocolVersions: SUPPORTED }],
})
const aiCatalog = (origin) => ({
  specVersion: '1.0',
  entries: [
    {
      identifier: 'urn:air:moviescenemap.com:filming-locations:mcp',
      displayName: 'Movie Scene Map',
      type: 'application/mcp-server-card+json',
      url: `${origin}/mcp/server-card`,
      version: VERSION,
    },
    {
      identifier: 'urn:air:moviescenemap.com:filming-locations:dataset',
      displayName: 'Filming Locations of the World: the places',
      description: 'Every place of the atlas with its coordinates, its kind and the productions recorded at it. CC0.',
      type: 'application/geo+json',
      url: `${SITE_URL}/data/filming-locations.geojson`,
    },
    {
      identifier: 'urn:air:moviescenemap.com:productions:dataset',
      displayName: 'Filming Locations of the World: the productions',
      description: 'Every film, series, game, anime and manga of the atlas with its places and where each is recorded. CC0.',
      type: 'text/csv',
      url: `${SITE_URL}/data/productions.csv`,
    },
  ],
})
/** What the standard asks of a hosted card: open to browsers, an hour's cache, an entity tag that is honoured. */
const DOC_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Cache-Control': 'public, max-age=3600',
}
function sendDoc(req, res, doc, type) {
  const text = JSON.stringify(doc, null, 2) + '\n'
  const etag = `"${createHash('sha256').update(text).digest('hex').slice(0, 24)}"`
  const headers = { ...DOC_HEADERS, ETag: etag }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers)
    return res.end()
  }
  const asked = String(req.headers['if-none-match'] ?? '').split(',').map((s) => s.trim().replace(/^W\//, ''))
  if (asked.includes(etag)) {
    res.writeHead(304, headers)
    return res.end()
  }
  res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) })
  res.end(req.method === 'HEAD' ? undefined : text)
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const PAGE_STYLE =
  'body{font:16px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;background:#0b1020;color:#ece9e0}' +
  'a{color:#f2c14e}h1{font-size:1.5rem}h2{font-size:1.2rem;margin-top:2rem}h3{font-size:1rem;margin-bottom:.2rem}ul,ol{padding-left:1.2rem}li{margin:.25rem 0}' +
  '.note{color:#aaa79d}input{font:inherit;padding:.4rem .6rem;width:55%}button{font:inherit;padding:.4rem .9rem}'
const SEARCH_CAP = 20
/** One production in full: its page, and its recorded places under the kind of evidence each has. */
function productionDetail(t) {
  const page = pageField(t).page
  const place = (loc, tail = '') =>
    `<li><a href="${SITE_URL}/locations/${esc(loc.slug)}/">${esc(loc.name)}</a>` +
    `${loc.country && loc.country !== loc.name ? `, ${esc(loc.country)}` : ''}` +
    `${isAreaDot(loc) ? ' (the whole area, no exact place)' : ''}${tail}</li>`
  const more = (n) => (n > SEARCH_CAP ? `<p class="note">The first ${SEARCH_CAP} of ${n.toLocaleString('en-US')}.${page ? ' Its page has them all.' : ''}</p>` : '')
  let h = `<h2>${esc(t.name)}${t.year ? ` (${esc(yearLabel(t))})` : ''}, ${esc(MEDIUM_LABEL[t.kind] ?? t.kind)}</h2>`
  h += page
    ? `<p><a href="${esc(page)}">Its page on Movie Scene Map</a></p>`
    : '<p class="note">This production has no page of its own on the site. What is recorded for it stands here.</p>'
  if (t.originWork) h += `<p>${esc(sourceNote(t))}</p>`
  else if (isSet(t)) h += `<p>${esc(setInIntro(t))} The places below are where it is set, not where anything was filmed.</p>`
  if (t.locations.length)
    h +=
      `<h3>${isSet(t) ? 'Set in' : 'Filmed at'}, per Wikidata (${t.locations.length})</h3>` +
      `<ul>${t.locations.slice(0, SEARCH_CAP).map((l) => place(l)).join('')}</ul>${more(t.locations.length)}`
  if (t.wikiLocations.length)
    h +=
      `<h3>Named in Wikipedia, weaker evidence (${t.wikiLocations.length})</h3>` +
      `<p class="note">From ${esc(wikiEvidencePhrase(t))}, not from a Wikidata statement.</p>` +
      `<ul>${t.wikiLocations.slice(0, SEARCH_CAP).map((l) => place(l)).join('')}</ul>${more(t.wikiLocations.length)}`
  if (t.publishedPlaces.length)
    h +=
      `<h3>Named by a published source (${t.publishedPlaces.length})</h3>` +
      `<ul>${t.publishedPlaces
        .slice(0, SEARCH_CAP)
        .map(({ loc, sources }) => place(loc, sources[0]?.publisher ? `, per ${esc(sources[0].publisher)}` : ''))
        .join('')}</ul>${more(t.publishedPlaces.length)}`
  if (t.regions.length) h += `<p>Recorded only as a whole country or region: ${esc(t.regions.join(', '))}.</p>`
  if (!t.locations.length && !t.wikiLocations.length && !t.publishedPlaces.length && !t.regions.length)
    h += '<p>No place is recorded for it.</p>'
  return h
}
function searchPage(asked) {
  const q = String(asked ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const doc = (title, body) =>
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<meta name="robots" content="noindex,follow"><title>${esc(title)}</title><style>${PAGE_STYLE}</style></head><body>` +
    `<p><a href="${SITE_URL}/">Movie Scene Map</a></p>${body}` +
    `<form action="/search/" method="get"><label>Search a film, a series, a game or a place <input name="q" value="${esc(q)}" maxlength="120"></label> <button>Search</button></form>` +
    '<p class="note">Movie Scene Map records where films and series were filmed and where video games, anime and manga are set, built from Wikidata. ' +
    'A place is not a scene: which scene was shot where is not recorded. ' +
    `The same data is free to download at <a href="${SITE_URL}/data/">${SITE_URL}/data/</a> and answers assistants as an MCP server at ${SITE_URL}/mcp.</p></body></html>`
  if (!q)
    return doc(
      'Search | Movie Scene Map',
      '<h1>Search Movie Scene Map</h1><p>Put a name after <code>?q=</code> in this address, for example <a href="/search/?q=Skyfall">/search/?q=Skyfall</a>, or use the box.</p>',
    )
  const { prods, places } = searchHits(q, null)
  // One production is given in full: the one that bears the name asked for (the most widely covered of its
  // namesakes), else what the tools make of the words (a slug, a title followed by its year), else the first found.
  const best = prods[0] && prods[0][0] >= 5 ? prods[0][1] : (findTitle(q) ?? prods[0]?.[1] ?? null)
  const rest = prods.map((p) => p[1]).filter((t) => t !== best)
  const line = (t) => {
    const page = pageField(t).page
    const name = page ? `<a href="${esc(page)}">${esc(t.name)}</a>` : esc(t.name)
    const n = t.locations.length + t.wikiLocations.length + t.publishedPlaces.length
    return `<li>${name}${t.year ? ` (${esc(yearLabel(t))})` : ''}, ${esc(MEDIUM_LABEL[t.kind] ?? t.kind)}: ${n ? `${n} recorded ${n === 1 ? 'place' : 'places'}` : 'no exact place recorded'}${page ? '' : `, <a href="/search/?q=${encodeURIComponent(t.slug)}">see them</a>`}</li>`
  }
  let body = `<h1>Search results for &#34;${esc(q)}&#34;</h1>`
  if (!best && !rest.length && !places.length)
    body += '<p>Nothing on Movie Scene Map answers to that name. A film or a series is here only when Wikidata, Wikipedia or a published source records where it was filmed.</p>'
  if (best) body += productionDetail(best)
  if (rest.length)
    body +=
      `<h2>${best ? 'Other productions' : 'Productions'} (${rest.length.toLocaleString('en-US')})</h2>` +
      `<ol>${rest.slice(0, SEARCH_CAP).map(line).join('')}</ol>` +
      (rest.length > SEARCH_CAP ? `<p class="note">The first ${SEARCH_CAP}, the most widely known first. Add a word to narrow the list.</p>` : '')
  if (places.length)
    body +=
      `<h2>Places (${places.length.toLocaleString('en-US')})</h2>` +
      `<ol>${places
        .slice(0, SEARCH_CAP)
        .map(([, loc]) => {
          const n = loc.titleCount + loc.publishedTitles.length
          return `<li><a href="${SITE_URL}/locations/${esc(loc.slug)}/">${esc(loc.name)}</a>${loc.country && loc.country !== loc.name ? `, ${esc(loc.country)}` : ''} (${esc(CATEGORIES[loc.category]?.label ?? loc.category)}): ${n.toLocaleString('en-US')} ${n === 1 ? 'production' : 'productions'}</li>`
        })
        .join('')}</ol>` +
      (places.length > SEARCH_CAP ? `<p class="note">The first ${SEARCH_CAP}, the most famous first.</p>` : '')
  return doc(`Search results for "${q}" | Movie Scene Map`, body)
}
/** What a search finds, the best first: productions by how widely Wikipedia covers them, places by fame. The names
 *  the editions show count too (scoreInEditions); `lang` is the language the page or the caller asked in, or null. */
function searchHits(q, lang) {
  const qn = norm(q)
  const qk = loose(q)
  const prods = []
  const places = []
  for (const t of titles) {
    const s = scoreInEditions(t, qn, qk, lang)
    if (s >= 0) prods.push([s, t])
  }
  for (const loc of locations) {
    const s = scoreInEditions(loc, qn, qk, lang)
    if (s >= 0) places.push([s, loc])
  }
  prods.sort((a, b) => b[0] - a[0] || b[1].sitelinks - a[1].sitelinks)
  places.sort((a, b) => b[0] - a[0] || a[1].rank - b[1].rank)
  return { prods, places }
}

/* ── The search page in an edition's language (1.8.0) ───────────────────────────────────────────────────────────
 * /de/search/?q=, /ja/search/?q= and so on: the page of /search/ for a reader or an assistant that asks in one of
 * the eight other languages. Names are the ones that edition shows, links lead to that edition's pages, and the
 * wording is the edition's own: every heading and sentence but a handful is a string of the site's tables
 * (mcp/build-names.mjs says which), so the page says a thing the way the edition's pages say it. A count stands
 * after its label ("Orte: 3"), because one plural form does not serve every language.
 */
/** Whether the search page can be given in `lang`: the table of names is loaded and holds that edition's wording. */
const speaks = (lang) => Boolean(editionNames?.strings?.[lang])
function searchPageIn(lang, asked) {
  const q = String(asked ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const S = editionNames.strings[lang]
  const E = editionNames.strings.en ?? {}
  const s = (key, vars = {}) => String(S[key] ?? E[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m))
  // A string that is a label in the site's tables may stand without its stop; as a sentence here it gets one.
  const full = lang === 'ja' ? '。' : '.'
  const stop = (t) => (/[.。!?]$/.test(t) ? t : t + full)
  const colon = lang === 'ja' ? '：' : lang === 'fr' ? ' : ' : ': '
  const num = (n) => n.toLocaleString(NUM_LOCALE[lang])
  const home = `${SITE_URL}/${lang}`
  const nameOf = (table, item) => editionName(table, item.qid, lang) ?? item.name
  if (!isoOfCountry) {
    isoOfCountry = new Map()
    for (const l of locations) if (l.country && l.iso && !isoOfCountry.has(l.country)) isoOfCountry.set(l.country, l.iso)
  }
  const countryOf = (name, iso) => editionNames.countries?.[lang]?.[iso ?? isoOfCountry.get(name)] ?? name
  const kindOf = (t) => s(`kind.${t.kind}`)
  const catOf = (loc) => S[`cat.${loc.category}`] ?? E[`cat.${loc.category}`] ?? CATEGORIES[loc.category]?.label ?? loc.category
  const pageOf = (t) => {
    const page = pageField(t).page
    return page ? inEdition(page, lang) : null
  }
  const doc = (title, body) =>
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex,follow"><title>${esc(title)}</title><style>${PAGE_STYLE}</style></head><body>` +
    `<p><a href="${home}/">Movie Scene Map</a></p>${body}` +
    `<form action="/${lang}/search/" method="get"><label>${esc(s('label'))} <input name="q" value="${esc(q)}" maxlength="120"></label> <button>${esc(s('button'))}</button></form>` +
    `<p class="note">${esc(stop(s('about')))} ${esc(stop(s('scene')))} ${esc(stop(s('data')))} ` +
    `<a href="${home}/data/">${home}/data/</a> · ${SITE_URL}/mcp</p></body></html>`
  if (!q) {
    const [before, after = ''] = s('hint').split('{example}')
    return doc(
      `${s('searchTitle')} | Movie Scene Map`,
      `<h1>${esc(s('searchTitle'))}</h1><p>${esc(before)}<a href="/${lang}/search/?q=Skyfall">/${lang}/search/?q=Skyfall</a>${esc(after)}</p>`,
    )
  }
  const { prods, places } = searchHits(q, lang)
  // As on the English page: the production that bears the name is given in full, else what the tools make of the
  // words (a slug, a title with its year, a name of another edition), else the first found. The words are read in
  // this page's language, as a tool reads them that is asked with it (1.8.2).
  let best = prods[0] && prods[0][0] >= 5 ? prods[0][1] : null
  if (!best) {
    answerLang = lang
    try {
      best = findTitle(q) ?? prods[0]?.[1] ?? null
    } finally {
      answerLang = null
    }
  }
  const rest = prods.map((p) => p[1]).filter((t) => t !== best)
  const place = (loc, tail = '') => {
    const name = nameOf('places', loc)
    const country = loc.country ? countryOf(loc.country, loc.iso) : ''
    return (
      `<li><a href="${home}/locations/${esc(loc.slug)}/">${esc(name)}</a>${country && country !== name ? `, ${esc(country)}` : ''}` +
      `${isAreaDot(loc) ? ` (${esc(s('wholeArea'))})` : ''}${tail}</li>`
    )
  }
  const showing = (n) => (n > SEARCH_CAP ? `<p class="note">${esc(s('showing', { n: SEARCH_CAP, total: num(n) }))}</p>` : '')
  const list = (items, each) => `<ul>${items.slice(0, SEARCH_CAP).map(each).join('')}</ul>${showing(items.length)}`
  const detail = (t) => {
    const name = nameOf('titles', t)
    const page = pageOf(t)
    // Under the name the edition shows: the titles its readers know it by, then the English name, kind and year.
    const under = [...editionSecondNames(t.qid, lang), ...(name !== t.name ? [t.name] : []), kindOf(t), ...(t.year ? [yearLabel(t)] : [])]
    let h = `<h2>${esc(name)}</h2><p class="note">${under.map(esc).join(' · ')}</p>`
    h += page ? `<p><a href="${esc(page)}">${esc(s('fullPage'))}</a></p>` : `<p class="note">${esc(s('noPage'))}</p>`
    // What is set somewhere is never called filmed there, in any language: the edition's own sentence says so.
    if (!t.originWork && isSet(t) && t.locations.length) h += `<p>${esc(stop(s(t.kind === 'game' ? 'gameNote' : 'drawnNote')))}</p>`
    if (t.locations.length)
      h +=
        `<h3>${esc(t.originWork ? `${s('sourceSet')} · ${t.originWork}` : `${s(isSet(t) ? 'whereSet' : 'filmingLocations')} · Wikidata`)} (${num(t.locations.length)})</h3>` +
        list(t.locations, (l) => place(l))
    if (t.wikiLocations.length)
      h +=
        `<h3>${esc(s('namedInWikipedia'))} (${num(t.wikiLocations.length)})</h3><p class="note">${esc(stop(s('weaker')))}</p>` +
        list(t.wikiLocations, (l) => place(l))
    if (t.publishedPlaces.length)
      h +=
        `<h3>${esc(s('published'))} (${num(t.publishedPlaces.length)})</h3>` +
        list(t.publishedPlaces, ({ loc, sources }) => place(loc, sources[0]?.publisher ? ` (${esc(sources[0].publisher)})` : ''))
    if (t.regions.length) h += `<p>${esc(s('countryLevel'))}${colon}${esc(t.regions.map((r) => countryOf(r)).join(', '))}${full}</p>`
    if (!t.locations.length && !t.wikiLocations.length && !t.publishedPlaces.length && !t.regions.length) h += `<p>${esc(stop(s('noPlace')))}</p>`
    return h
  }
  const line = (t) => {
    const name = nameOf('titles', t)
    const page = pageOf(t)
    const n = t.locations.length + t.wikiLocations.length + t.publishedPlaces.length
    return (
      `<li>${page ? `<a href="${esc(page)}">${esc(name)}</a>` : esc(name)}${name !== t.name ? ` (${esc(t.name)})` : ''}, ${esc(kindOf(t))}` +
      `${t.year ? ` · ${esc(yearLabel(t))}` : ''} · ${n ? `${esc(s('places'))}${colon}${num(n)}` : esc(s('noExact'))}` +
      `${page ? '' : `, <a href="/${lang}/search/?q=${encodeURIComponent(t.slug)}">${esc(s('seeThem'))}</a>`}</li>`
    )
  }
  let body = `<h1>${esc(s('results', { q }))}</h1>`
  if (!best && !rest.length && !places.length) body += `<p>${esc(stop(s('nothing')))}</p>`
  if (best) body += detail(best)
  if (rest.length)
    body += `<h2>${esc(s(best ? 'other' : 'productions'))} (${num(rest.length)})</h2><ol>${rest.slice(0, SEARCH_CAP).map(line).join('')}</ol>${showing(rest.length)}`
  if (places.length)
    body +=
      `<h2>${esc(s('places'))} (${num(places.length)})</h2>` +
      `<ol>${places
        .slice(0, SEARCH_CAP)
        .map(([, loc]) => {
          const name = nameOf('places', loc)
          const country = loc.country ? countryOf(loc.country, loc.iso) : ''
          const n = loc.titleCount + loc.publishedTitles.length
          return (
            `<li><a href="${home}/locations/${esc(loc.slug)}/">${esc(name)}</a>${country && country !== name ? `, ${esc(country)}` : ''} ` +
            `(${esc(catOf(loc))}) · ${esc(s('productions'))}${colon}${num(n)}</li>`
          )
        })
        .join('')}</ol>${showing(places.length)}`
  return doc(`${s('results', { q })} | Movie Scene Map`, body)
}
function sendSearch(req, res, lang = null) {
  let q = ''
  try {
    q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
  } catch {
    q = ''
  }
  const html = lang ? searchPageIn(lang, q) : searchPage(q)
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Language': lang ?? 'en',
    'Content-Length': Buffer.byteLength(html),
    // A page of results is no page to index, and it must not be framed or scripted.
    'X-Robots-Tag': 'noindex, follow',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : html)
}

const server = createServer((req, res) => {
  const url = (req.url || '').split('?')[0]
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    // The older place some clients still ask for the card at is answered too; the standard names the first.
    if (url === '/mcp/server-card' || url === '/server-card' || url === '/.well-known/mcp/server-card.json')
      return sendDoc(req, res, serverCard(publicOrigin(req)), 'application/mcp-server-card+json')
    if (url === '/.well-known/ai-catalog.json') return sendDoc(req, res, aiCatalog(publicOrigin(req)), 'application/ai-catalog+json')
    if ((url === '/search' || url === '/search/') && req.method !== 'OPTIONS') return sendSearch(req, res)
    // 1.8.0: the same page in the language of an edition, where the table of names is there to speak it.
    const edition = /^\/(de|es|fr|it|ja|ko|pl|pt)\/search\/?$/.exec(url)
    if (edition && req.method !== 'OPTIONS' && speaks(edition[1])) return sendSearch(req, res, edition[1])
  }
  if (url !== '/mcp' && url !== '/') return send(res, 404, { error: 'not found — MCP endpoint is /mcp' })
  if (req.method === 'OPTIONS') return send(res, 204, undefined)
  if (req.method !== 'POST')
    return send(
      res,
      405,
      { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed — POST JSON-RPC to this endpoint' }, id: null },
      { Allow: 'POST, OPTIONS' },
    )

  let body = ''
  let overflow = false
  req.on('data', (chunk) => {
    body += chunk
    if (body.length > 65536) {
      overflow = true
      req.destroy()
    }
  })
  req.on('end', () => {
    if (overflow) return
    let msg
    try {
      msg = JSON.parse(body)
    } catch {
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
    }
    if (Array.isArray(msg))
      return send(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Batching is not supported (protocol 2025-06-18)' },
        id: null,
      })
    if (!msg || msg.jsonrpc !== '2.0')
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

    const hasId = msg.id !== undefined && msg.id !== null
    const isNotification = typeof msg.method === 'string' && !hasId
    const isResponse = msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)
    // A message that asks for no answer: a client names its revision in the MCP-Protocol-Version header (2025-06-18
    // onward), and a server MUST answer 400 to one it does not speak. No header means a client older than the
    // header: served as before. (2026-07-28 defines no header rules for a notification beyond that.)
    const header = req.headers['mcp-protocol-version']
    if ((isNotification || isResponse) && header !== undefined && msg.method !== 'initialize' && !SUPPORTED.includes(String(header)))
      return send(res, 400, { jsonrpc: '2.0', error: unsupportedVersion(header).refuse.error, id: null })
    if (isNotification || isResponse) return send(res, 202, undefined)
    if (typeof msg.method !== 'string' || !hasId)
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

    // A request: which revision it speaks and, for 2026-07-28, whether its `_meta` and its headers are in order.
    const era = eraOf(msg, req.headers)
    if (era.refuse) return send(res, era.refuse.status, { jsonrpc: '2.0', error: era.refuse.error, id: msg.id })

    const t0 = Date.now()
    // Whatever a request holds, it gets an answer: an error inside the
    // dispatch is a JSON-RPC internal error, never the end of the process.
    let result
    try {
      result = handleRpc(msg, era.modern)
    } catch (e) {
      log(`filmmap-mcp: ${String(msg.method).slice(0, 40)} failed: ${e?.message || e}`)
      return send(res, 200, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: msg.id ?? null })
    }
    const took = Date.now() - t0
    // The revision is named after a request of 2026-07-28, so the journal shows how many clients have moved.
    log(`filmmap-mcp: ${msg.method}${typeof msg.params?.name === 'string' ? ' ' + msg.params.name.slice(0, 80) : ''} (${took}ms)${era.modern ? ' 2026-07-28' : ''}`)
    // 2026-07-28 answers an unknown method with HTTP 404 beside the JSON-RPC error (`__status`); every other
    // JSON-RPC error of a request that was understood travels with 200, as before.
    if (result && result.__rpcError) return send(res, result.__status ?? 200, { jsonrpc: '2.0', error: result.__rpcError, id: msg.id })
    return send(res, 200, { jsonrpc: '2.0', result, id: msg.id })
  })
})
// ---- stdio transport (newline-delimited JSON-RPC on stdin/stdout) -----------
// Clients that spawn the server locally speak this instead of HTTP. Glama's
// build harness runs `mcp-proxy -- node server.mjs --stdio`, so without this the
// server cannot be containerised, scored or released there at all — it was
// HTTP-only until 2026-08-30, and that, not the listing, was the real blocker.
// Same dispatch and the same id rule as the POST branch above: a notification
// (no id, or a null one) draws no reply.
function writeStdio(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}
function handleStdioLine(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return writeStdio({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
  }
  if (Array.isArray(msg))
    return writeStdio({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Batching is not supported (protocol 2025-06-18)' },
      id: null,
    })
  if (!msg || msg.jsonrpc !== '2.0')
    return writeStdio({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

  const hasId = msg.id !== undefined && msg.id !== null
  const isNotification = typeof msg.method === 'string' && !hasId
  const isResponse = msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)
  if (isNotification || isResponse) return
  if (typeof msg.method !== 'string' || !hasId)
    return writeStdio({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

  // Which revision the request speaks (1.4.0). On stdio nothing is mirrored into headers, so only the body is
  // read: a client of both eras probes with `server/discover` and reads the answer.
  const era = eraOf(msg, null)
  if (era.refuse) return writeStdio({ jsonrpc: '2.0', error: era.refuse.error, id: msg.id })

  const t0 = Date.now()
  let result
  try {
    result = handleRpc(msg, era.modern)
  } catch (e) {
    log(`filmmap-mcp: ${String(msg.method).slice(0, 40)} failed: ${e?.message || e}`)
    return writeStdio({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: msg.id ?? null })
  }
  log(`filmmap-mcp: ${msg.method}${typeof msg.params?.name === 'string' ? ' ' + msg.params.name.slice(0, 80) : ''} (${Date.now() - t0}ms)${era.modern ? ' 2026-07-28' : ''}`)
  if (result && result.__rpcError) return writeStdio({ jsonrpc: '2.0', error: result.__rpcError, id: msg.id })
  writeStdio({ jsonrpc: '2.0', result, id: msg.id })
}
function serveStdio() {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) handleStdioLine(line)
    }
  })
  process.stdin.on('end', () => process.exit(0))
  log(`filmmap-mcp: serving stdio (${locations.length} locations)`)
}

if (!dataReady) {
  // Nothing to serve: the line above says why (1.6.2).
} else if (STDIO) serveStdio()
else server.listen(PORT, HOST, () => log(`filmmap-mcp: listening on http://${HOST}:${PORT}/mcp`))
