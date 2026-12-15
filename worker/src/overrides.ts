import type { NormalizedAddon } from "./types.js";

/**
 * Curated per-addon probe settings, keyed by the addon's uuid.
 * Everything here is public: never put a secret, a user's config or a configured base URL in it.
 */
export interface AddonOverride {
  /** For humans reading this file; the probe ignores it. */
  name: string;
  /**
   * A secret-free config path segment anyone can generate on the addon's configure page, inserted before `/manifest.json` when probing.
   * It lets the probe content-check a `configurationRequired` addon; it is never pushed to Gatus.
   */
  testConfig?: string;
  /**
   * Pin the addon as needs-configuration (liveness-only) when its unconfigured answers can't be told from broken ones, such as a silent `{"streams":[]}`.
   * The pin wins over any content verdict; its value is the reason shown on the status page.
   */
  needsConfig?: string;
  /**
   * Check only that the addon's manifest is reachable, for an addon whose content our server can't judge, such as one whose upstream blocks the server's region.
   * The probe requests nothing past the manifest; its value is the reason shown on the status page.
   */
  livenessOnly?: string;
  /**
   * Fixed test IDs for an addon whose scope no ID source covers, or that lacks too many of the titles they rotate through; the first of each type its stream resource advertises is probed before any other source.
   * A subtitles-only addon is asked for them as they are, so a series ID names its episode, and answering no subtitles for every one of them is DOWN: name only titles its niche must carry.
   */
  testIds?: Array<{ type: string; id: string }>;
  /** The addon translates or generates its subtitles on request without its manifest saying so, so the probe fetches only files it says are ready; the value says why. */
  translatesSubtitles?: string;
  /** The addon answers the same streams for every title by design (a status board), so a stream repeated across titles isn't a placeholder; the value says why. */
  sameStreamsForEveryTitle?: string;
  /** The addon's stream URLs point at a private network its users reach through their ISP, so a private host counts as a playable source the worker never requests; the value says why. */
  privateNetworkStreams?: string;
  /** The addon's streams are optional or empty by design, though nothing in its manifest or listing says so, so empty streams for its own IMDb or TMDB titles judge it on its catalogs; its value is the reason shown on the status page. */
  streamsOptional?: string;
}

export const OVERRIDES: Readonly<Record<string, AddonOverride>> = {
  "51779ee8-ad7c-4dd1-ba5f-1c38d7b3aae0": {
    name: "Kast Alldebrid",
    needsConfig: "streams need the user's own AllDebrid key",
  },
  "575ac53b-8df3-45f0-af83-941a349e4202": {
    name: "Aradeb",
    needsConfig: "streams need an addon access key and a debrid key",
  },
  "90148804-2804-45fa-83b4-c47055bc8caf": {
    name: "Overseerr Requests",
    needsConfig: "needs the user's TMDB key and Overseerr instance",
  },
  "f01aac54-bd8a-4bbd-a475-3b3c059fa3e5": {
    name: "Statusio",
    needsConfig: "shows debrid account status only for configured tokens",
  },
  "93116a0f-f255-4f25-b4c5-19ae0990d35b": {
    name: "Freedom Media | Live TV",
    needsConfig: "streams need a subscription key",
  },
  "89aebd22-4b94-469b-bb87-3672de725bec": {
    name: "Flix-Streams",
    needsConfig: "streams need an account or supporter token",
  },
  "7183ea01-50fd-45a7-93eb-27f7217e0117": {
    name: "Binge Brakes",
    needsConfig: "answers only for the series its user restricts",
  },
  "0b353caa-05b1-40f2-aa72-a6d86b116ddf": {
    name: "Custom Watch Order",
    needsConfig: "the catalog lists only a user's own watch orders",
  },
  "17f12bc3-545c-42e1-95a3-be183febecb7": {
    name: "DCBI Addon",
    needsConfig: "streams need a config from the configure page",
  },
  "4772b642-1209-4b94-925b-88f01a3aa6d2": {
    name: "AIOCatalogs",
    needsConfig: "has no catalogs until the user adds some",
  },
  "5a74174e-9b3b-4580-b201-404d7c9efd72": {
    name: "stremio-serializd",
    needsConfig: "catalogs need a Serializd username",
  },
  "68b1752b-973d-4be9-9685-fa8b8db253c8": {
    name: "MediaLib",
    needsConfig: "catalogs need the user's MediaLib ID",
  },
  "b29db3ec-6b91-492d-84bd-c1da1c14a6e3": {
    name: "MediaFusion | ElfHosted",
    needsConfig: "this instance streams only through a configured debrid or Usenet provider",
  },
  "aa29281b-b458-4d05-ab56-6bd416c8fb87": {
    name: "Shared Debrid Notifier",
    needsConfig: "the listed URL is the route template for a user's own token, gist and session",
  },
  "953cc0f0-6d7e-4141-bd3c-0a32f48571c8": {
    name: "TOP Posters Addon Wrapper",
    needsConfig: "the listed install wraps no addons until its user picks some",
  },
  "64368278-71cf-498f-ab7d-62455bd6090d": {
    name: "Stremio Status",
    sameStreamsForEveryTitle: "it shows the same addon status cards on every title",
  },
  "673ec48b-7b98-4039-a87f-28223f598928": {
    name: "Watchario",
    needsConfig: "streams come from sources linked to the user's Watchario account",
  },
  "47c623dd-5a03-425e-aff9-41505675a7b9": {
    name: "M_Rulz Scraper (Telugu)",
    needsConfig: "routes exist only under a personal token",
  },
  "a0b1a7cf-5cbf-45be-bd9c-175ee0497897": {
    name: "Pina Preload",
    needsConfig: "preloads episodes only into the user's own debrid account",
  },
  "f7040460-5276-4f38-98f3-0e590b8c0f21": {
    name: "Nebula Sports",
    // Its listed shared manifest says it ended, which reads as an error, though anyone can make a working private one without an account or payment.
    needsConfig: "streams need a free private manifest from its configure page",
  },
  "74cfec2c-fc0c-4d24-89cd-b60985a9d99c": {
    name: "40th PROJECT",
    // Dragon Ball's other IMDb ID, tt0088509, has only season-0 episodes on Cinemeta, so Stremio would request a special neither addon has.
    testIds: [
      { type: "series", id: "tt0280249" },
      { type: "series", id: "tt0121220" },
    ],
  },
  "8e0cc578-49c1-4f20-9770-439143a716b8": {
    name: "SelectaVision",
    testIds: [
      { type: "series", id: "tt0121220" },
      { type: "series", id: "tt0280249" },
    ],
  },
  "6eec9b00-3cbd-46b1-a4b7-31d8005e4f58": {
    name: "Sublatino - dAV1ron",
    needsConfig: "translates with the user's own DeepL, Gemini or OpenAI key",
  },
  "b8fd7678-96a1-4b74-92c2-d1bbc290cc61": {
    name: "SubMaker | ElfHosted",
    translatesSubtitles: "it translates subtitles with the AI key in its config",
  },
  "040fae05-26db-4171-8156-e20e0eeb217c": {
    name: "Strelingo - Dual Language Subtitles",
    testConfig: encodeURIComponent(JSON.stringify({ mainLang: "eng", transLang: "spa" })),
  },
  "318f5c9c-4836-40ae-9918-54dc9e341893": {
    name: "Anime Catalogs",
    testConfig: encodeURIComponent(
      JSON.stringify({
        search: "on",
        "myanimelist_top-airing": "on",
        "anilist_trending-now": "on",
      }),
    ),
  },
  "30360210-4bec-4dc0-b9db-819fa04e4186": {
    name: "opensubtitles PRO",
    testConfig: Buffer.from(
      JSON.stringify({
        langs: ["english"],
        source: "all",
        aiTranslated: true,
        autoAdjustment: false,
      }),
    ).toString("base64"),
  },
  "730c1070-9dcf-4887-8393-922ddf078191": {
    name: "yifysubtitles subtitles by dexter21767",
    testConfig: "english",
    testIds: [
      { type: "movie", id: "tt1375666" },
      { type: "movie", id: "tt0468569" },
    ],
  },
  "757fb71e-cecd-4920-9075-3a3bb5d4df43": {
    name: "StreamX",
    // An install its developer made for this probe, without a debrid key; the bare URL answers only a notice to configure.
    testConfig: "stremio-addons_u_102146ed16b3f906fbb5",
  },
  "72f03433-11a9-4d1f-aad9-9993f467c191": {
    name: "TR Altyazı",
    testIds: [
      { type: "movie", id: "tt0468569" },
      { type: "series", id: "tt0903747:1:1" },
    ],
  },
  "34d690d9-0cac-40dd-b840-30bdee7a2242": {
    name: "Ktuvit.me Subtitles",
    testIds: [
      { type: "movie", id: "tt1375666" },
      { type: "series", id: "tt0903747:1:1" },
    ],
  },
  "666b6525-9280-4d27-ac87-55b7e30dce64": {
    name: "One Pace PT-BR Subs",
    testIds: [{ type: "series", id: "RO_1" }],
  },
  "3d425d49-af66-4991-bef2-d369c1a5862a": {
    name: "Nika",
    // It serves only anime, but declares general prefixes like `tmdb:` beside `kitsu:`, so the live-action titles rank first and get a notice that it is anime-only.
    testIds: [
      { type: "movie", id: "tt0245429" }, // Spirited Away
      { type: "movie", id: "tt5311514" }, // Your Name
      { type: "series", id: "tt2560140" }, // Attack on Titan
      { type: "series", id: "tt0877057" }, // Death Note
    ],
  },
  "a4927330-fdea-44ea-98ba-8d3962ad211d": {
    name: "Object Shows",
    testIds: [
      { type: "series", id: "tt5747554" }, // Battle for Dream Island
      { type: "series", id: "tt3822326" }, // Inanimate Insanity
    ],
  },
  "c1f0be83-de6b-480d-be7d-8df72f885c1e": {
    name: "Embed SubFilter",
    // Its listed install keeps only the upstream streams with subtitles in one language, so it answers `[]` for some well-known titles (Oppenheimer) and the anime its `anime` type ranks first.
    testIds: [
      { type: "movie", id: "tt0111161" }, // The Shawshank Redemption
      { type: "movie", id: "tt1375666" }, // Inception
      { type: "series", id: "tt0944947" }, // Game of Thrones
      { type: "series", id: "tt0903747" }, // Breaking Bad
    ],
  },
  "e4a942ad-9c11-4676-9ee1-dd4f6d9afc8b": {
    name: "Pinoy Movies",
    // Its live manifest declares a stream resource that answers `[]` for every ID, as its sibling Peenoise build does, whose homepage says it hosts no media.
    streamsOptional: "listed with catalogs and metadata only",
  },
  "133b0e8c-e15f-468b-99b1-2afa401402b0": {
    name: "Nuvibox",
    // It answers `[]` to our server on every route, though residential users in most of Europe and Asia get streams.
    livenessOnly: "its streams come from MovieBox, which blocks UK and US IPs",
  },
  "ed98bfcc-7bc5-48c6-9879-524d73a5edc7": {
    name: "DhakaFlix",
    // Its stream URLs are on 172.16.50.x, which only Bangladeshi ISPs peering with DhakaFlix route; its description says it needs such an ISP.
    privateNetworkStreams:
      "it streams from DhakaFlix's server on the BDIX network of Bangladeshi ISPs",
  },
  "2ec51f50-8840-4093-86cf-7b139e866372": {
    name: "Bamabin",
    // Its manifest marks the login token optional, yet without one every stream route answers `[]`, its own catalog titles included, while its catalogs still answer.
    needsConfig: "streams need the user's Bamabin login",
  },
};

export function overrideFor(uuid: string): AddonOverride | undefined {
  return OVERRIDES[uuid];
}

/** The base URL the probe requests, which carries the addon's test config when it has one. */
export function probeBaseUrl(addon: Pick<NormalizedAddon, "uuid" | "baseUrl">): string {
  const testConfig = overrideFor(addon.uuid)?.testConfig;
  return testConfig ? `${addon.baseUrl}/${testConfig}` : addon.baseUrl;
}
