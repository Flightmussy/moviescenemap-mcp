# Movie Scene Map MCP server

[![Movie Scene Map MCP server](https://glama.ai/mcp/servers/Flightmussy/moviescenemap-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Flightmussy/moviescenemap-mcp)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-flightmussy-moviescenemap-mcp-f592f3df/badge.svg)](https://www.tensorblock.co/mcp/servers/github-flightmussy-moviescenemap-mcp-f592f3df)

A [Model Context Protocol](https://modelcontextprotocol.io) server for the
Movie Scene Map atlas (called FilmMap until 1 September 2026): real filming
locations of films and television series, and the real places video games,
anime and manga are set in, with coordinates, fame ranking, per-place
production lists and the source behind every claim. The counts move with every
release; the live figures are on https://moviescenemap.com and in
`get_statistics`.

It is already running. Point a client at the hosted endpoint; there is no
install, no signup and no API key:

```
https://moviescenemap.com/mcp
```

The older address, `https://thefilmmap.com/mcp`, keeps answering for clients
configured before the rename. Streamable HTTP, stateless, POST-only (a `GET`
returning 405 is correct).

It is listed in the [official MCP registry](https://registry.modelcontextprotocol.io/v0/servers?search=com.moviescenemap)
as `com.moviescenemap/filming-locations`. The older entry, `com.thefilmmap/filming-locations`,
is marked deprecated there and names this one.

**Plain addresses.** Since 1.7.0 the server also answers three plain GETs beside the protocol:

- its [MCP Server Card](https://moviescenemap.com/mcp/server-card) (SEP-2127), which says where the server is
  and which revisions of the protocol it speaks, at `<endpoint>/server-card`;
- the [AI Catalog](https://moviescenemap.com/.well-known/ai-catalog.json) of the domain, which points at that
  card and at the two open data files;
- a search page for readers and assistants that have only a web address to go by:
  `https://moviescenemap.com/search/?q=Skyfall`. It gives the production that bears the name with its recorded
  places, each kind of evidence under its own heading, then other productions and places. Since 1.8.0 the same
  page answers in German, Spanish, French, Italian, Japanese, Korean, Polish and Portuguese under
  `/de/search/?q=`, `/es/search/?q=`, `/fr/search/?q=`, `/it/search/?q=`, `/ja/search/?q=`, `/ko/search/?q=`,
  `/pl/search/?q=` and `/pt/search/?q=`, with the names that edition of the site shows and links to its pages.

**Protocol.** Two eras on one endpoint (since 1.4.0). The handshake revisions
2024-11-05, 2025-03-26, 2025-06-18 and 2025-11-25: a client opens with
`initialize` and its revision is echoed when it is one of these. And revision
2026-07-28, which has no handshake: every request names its version and the
client's capabilities in `params._meta`, HTTP mirrors the version, the method
and the tool's name into the headers `MCP-Protocol-Version`, `Mcp-Method` and
`Mcp-Name`, and `server/discover` lists the versions the server speaks. A
version it does not speak gets a 400 with that list (error -32022). A client of
the handshake revisions is answered as before. Every tool is annotated as read only
(`readOnlyHint` true, `destructiveHint` false, `idempotentHint` true,
`openWorldHint` false), and a successful call returns `structuredContent` beside
the same object as JSON text.

## Client configuration

```json
{
  "mcpServers": {
    "moviescenemap": {
      "type": "http",
      "url": "https://moviescenemap.com/mcp"
    }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http moviescenemap https://moviescenemap.com/mcp
```

Gemini CLI, as an extension (this repository carries a `gemini-extension.json`):

```sh
gemini extensions install https://github.com/Flightmussy/moviescenemap-mcp
```

In Claude on the web, on the desktop and on a phone it is in the connector directory under the
name Movie Scene Map.

## Tools

| Tool | What it does |
| --- | --- |
| `where_was_it_filmed` | Give a title, get the places it was shot at, each with its evidence |
| `what_was_filmed_here` | The inverse, and the question this atlas is unusual for answering: give a place, get everything recorded as made there |
| `search_productions` | Find productions by name, accent- and case-insensitive, best match first |
| `search_locations` | Find places by name, filterable by country or kind of place |
| `locations_near` | Places within a radius of a WGS84 coordinate, each with `distance_km` |
| `top_locations` | The atlas ranked, worldwide or inside one country or one kind of place |
| `list_countries` | Every country with how many filming locations it holds |
| `get_statistics` | Live aggregates: totals by medium and by kind of place, top countries, busiest places |

## Prompts and resources

Since 1.6.0 the server also offers three prompts and four resources. The eight tools are unchanged.

| Prompt | What it asks |
| --- | --- |
| `filming_locations_of_a_production` | Where one film, series, game, anime or manga was filmed or is set (argument `title`) |
| `productions_at_a_place` | Which productions are recorded at one place (argument `place`) |
| `filming_locations_nearby` | The filming locations around a town, an address or a landmark (arguments `place` and, optionally, `radius_km`) |

Each prompt is one user message that asks the question and repeats the rules for quoting the data: say where a claim comes from, keep "filmed at" and "set in" apart, and assign no scene to a place.

| Resource | What it holds |
| --- | --- |
| `moviescenemap://guide` | What the atlas holds, the kinds of evidence behind a place, and the rules for quoting it |
| `moviescenemap://statistics` | Totals by medium and by kind of place, the top countries and the busiest locations, computed when read |
| `moviescenemap://countries` | Every country with its number of locations |
| `moviescenemap://vocabulary` | The values the filters and the records use: kinds of production, kinds of place, the two relations |

## What an answer will and will not claim

This is the part worth reading before wiring it into anything that writes prose.

**Films and series are placed by [filming location (P915)](https://www.wikidata.org/wiki/Property:P915). Video games, anime and manga are filmed nowhere**, so they are placed by [narrative location (P840)](https://www.wikidata.org/wiki/Property:P840), where the story is set, and every record says which relation it carries. Repeating one as the other publishes a false claim.

**A place is not a scene.** P915 records that a production filmed at a place and stops there. Which scene was shot where is not in the data and must not be inferred from it.

**Three kinds of evidence, never merged.** Most links are Wikidata statements. Some are places named in a production's English Wikipedia *Filming* section, or a setting category its editors filed it under; those arrive in their own fields, labelled with the exact article and section they were read from. Say "per Wikipedia" when you repeat one. And since 1.3.0 some are places that only a published source names, such as a newspaper, a film office or a film archive: those arrive in `published_places` (for a production) and `filmed_here_per_published_sources` (for a place), each with its sources beside it (publisher, kind of record, link). Say "per" and the publisher when you repeat one.

**Nine languages.** Since 1.8.0 a title or a place can be written as the German, Spanish, French, Italian,
Japanese, Korean, Polish or Portuguese edition of the site shows it: `Der Pate`, `Le Parrain`, `El padrino` and
`ゴッドファーザー` all find *The Godfather*, and `Eiffelturm` finds the Eiffel Tower. Since 1.8.1 a country is found the same way
(`Deutschland`, `Japon`), and by a few common names the data does not use (`USA`, `Türkiye`, `Holland`, `Czechia`). Six tools take an optional
`language` (`de`, `es`, `fr`, `it`, `ja`, `ko`, `pl`, `pt`): each production and place of the answer then also
carries `local_name`, the name that edition shows, a production `also_known_as` where its readers know it under
further titles, and the links to pages of the site lead to that edition. Without `language` an answer is what it
was. Since 1.8.2 a name asked with a language is looked for among that language's names and the English ones
together, the best known first (in German `Rambo` is *First Blood*), and `local_name` is there for every production
and place, also where the edition shows the English name. The names are in `names-i18n.json` beside the server (7.5 MB): for each language the title of the Wikipedia
article in it, else a checked Wikidata label, exactly what the site's editions show. A copy that runs without the
file answers in English only, as 1.7.0 did. One limit: the Portuguese Wikipedia keeps the original title for most
films, so Brazilian and Portuguese release titles are known for about 5,000 productions, against 13,000 to 25,000
in each of the other languages.

**A name is matched forgivingly, a year is not.** Accents, case and punctuation are set aside, so `winters bone`
finds *Winter's Bone* and `spider man` finds *Spider-Man*. A year after a title (`dune 1984`) picks the production
of that year and no other; when that year has none, the answer says so.

**A country is a name or a two letter ISO code.** `IT` means Italy and nothing
else, `UK` is read as `GB`, and a whole country name matches only itself.

**A page link means the page exists.** The site gives a production its own page
only above a bar, so a production below it comes without a `page` field; its
places are still listed and still on the map.

**Coverage is uneven and the server says so.** Some productions are recorded only at country level and appear with countries and no coordinates. Those that cannot be placed at all are published as a work list at [moviescenemap.com/gaps/](https://moviescenemap.com/gaps/) so they can be fixed on Wikidata.

## Data

Built from [Wikidata](https://www.wikidata.org), with photographs from Wikimedia
Commons and article text linked rather than bundled. The factual records are
**CC0** and downloadable as GeoJSON and CSV from
[moviescenemap.com/data](https://moviescenemap.com/data/), also mirrored on
[GitHub](https://github.com/Flightmussy/filmmap-dataset). To cite the data, use its DOI,
which always resolves to the newest version:
[10.5281/zenodo.22000628](https://doi.org/10.5281/zenodo.22000628).

The server reads one file, `atlas-compact.json`, which is the site's own wire
format and is rebuilt on every deploy.

## Running it yourself

The server is one file. It runs on Node 18 or newer with no packages to install, and since 1.6.2 it needs nothing
else: a start that finds no data file fetches the public copy of the atlas once (about 27 MB) and keeps it.

For a client that starts the server itself, over stdio:

```json
{
  "mcpServers": {
    "moviescenemap": {
      "command": "npx",
      "args": ["-y", "github:Flightmussy/moviescenemap-mcp", "--stdio"]
    }
  }
}
```

From a clone of this repository:

```sh
node server.mjs --stdio          # stdio, for a client that starts it
PORT=8896 node server.mjs        # → http://localhost:8896/mcp
```

Or with Docker, which bakes the public copy of the atlas into the image:

```sh
docker build -t moviescenemap-mcp .
docker run -p 8896:8896 moviescenemap-mcp     # → http://localhost:8896/mcp
```

The data file is kept beside `server.mjs`, or in the system's temporary folder when that place cannot be written.
`ATLAS_JSON` names another place, or a copy you downloaded yourself from
https://moviescenemap.com/data/atlas-compact.json. A file that exists is never replaced, so delete it to get the
newest atlas. `ATLAS_URL` names another address to fetch from.

`HOST` defaults to `127.0.0.1`; the container sets `0.0.0.0` because the default
is unreachable from outside a container. `SITE_ROOT` may point at a copy of the
site's built pages, so that a production gets a `page` link only when its page
exists; without it every production gets one. On stdio the server speaks newline
delimited JSON-RPC on stdin and stdout, and its log lines go to stderr.

## Licence

MIT for the server. The dataset it serves is CC0; photographs and Wikipedia text
referenced by URL stay under their own licences.
