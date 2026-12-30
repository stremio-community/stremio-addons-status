import type { Manifest, ManifestCatalog, MetaDetail, MetaPreview } from "@stremio-addon/sdk";
import { mapLimit } from "./concurrency.js";
import { config } from "./config.js";
import { streamIdForMeta, type PlayableMeta } from "./episodes.js";
import {
  attemptsOf,
  cacheBusted,
  describeParseError,
  describeRequestError,
  describeStatus,
  getJson,
  isRateLimited,
  rateLimitedOnEveryRoute,
  softBlockNote,
  type Attempt,
  type Failure,
  type GetJsonOptions,
  type JsonResult,
  type ParseError,
} from "./http.js";
import { alsoTriedRow, answerTime, describeTestId, requestRows } from "./rows.js";
import { encodeId, errMsg, plural } from "./utils.js";
import { corsAnnotation, STREMIO_WEB_HEADERS } from "./cors.js";
import {
  catalogCoverage,
  coveragePicks,
  hasInstallableAddon,
  judgeAddonCatalog,
} from "./catalogs.js";
import {
  metaBodyDefect,
  metaDefects,
  metaFlaws,
  metasWithout,
  type MetaCounts,
  missingMetaFields,
} from "./metas.js";
import { candidatesFor, hasSourceFor, type TestContent } from "./idsources.js";
import { logger, type Logger } from "./logger.js";
import {
  declaredConfigRequirement,
  effectivePrefixes,
  flagsConfigurationRequired,
  missingManifestFields,
  normalizeResources,
  resourceAccepts,
  type NormResource,
} from "./manifest.js";
import { type AddonOverride, overrideFor, probeBaseUrl } from "./overrides.js";
import {
  classifyStream,
  isRequestLink,
  isUpsell,
  placeholderMeta,
  repeatedFingerprints,
  strongestPlaceholder,
  type MetaNotice,
  type StreamClass,
  type StreamClassOptions,
} from "./streams.js";
import { checkSubtitles, subtitleTargets, translatesSubtitles } from "./subtitles.js";
import { otherTitle, type OtherTitle } from "./titles.js";
import { unconfiguredReason, type ContentAnswer } from "./unconfigured.js";
import {
  checkUrl,
  describeUrlChecks,
  followLink,
  isProtectedUrl,
  negativeControlId,
  urlsToCheck,
  type LinkPage,
  type UrlCheck,
} from "./urlcheck.js";
import type { DetailRow, NormalizedAddon, PerResourceResult, ProbeResult } from "./types.js";

/** Stream requests per probed type: enough to get past titles the addon happens to lack, few enough to look like one user browsing. */
const MAX_STREAM_REQUESTS_PER_TYPE = 3;
const MAX_CATALOGS_PER_TYPE = 3;
const ITEMS_PER_CATALOG = 3;
/** Catalog items whose stream ID is worked out per type, since each can cost a meta request. */
const MAX_ITEMS_PER_TYPE = 5;
/** Probed types in flight at once, so one addon sees a Stremio client rather than a burst that trips its rate limiter. */
const TYPES_IN_FLIGHT = 2;
/** Stream requests that got no answer on either route before the probe stops trying further IDs, since each costs a full timeout. */
const MAX_UNANSWERED_STREAM_REQUESTS = 2;
/** Distinctive titles for search-only catalogs: some search backends match nothing for a common word like "the". */
const SEARCH_TERMS = ["batman", "naruto", "love"];
const CINEMETA = "https://v3-cinemeta.strem.io";
/** Targets per probed type whose stream URLs all proved dead before the type stops trying further titles. */
const DEAD_TARGETS_PER_TYPE = 2;
/** The negative control only asks whether the addon answers at all, which a templating addon does at once. */
const NEGATIVE_CONTROL_TIMEOUT_MS = 10_000;
/** A deciding request slower than this still works, but keeps a user waiting long enough to say so. */
const SLOW_MS = 10_000;
/** Titles a subtitles-only addon is asked for: a movie and a series where it advertises both, and one more. */
const MAX_SUBTITLE_TITLES = 3;
const IMDB_ID = /^tt\d+$/;
const OWN_CATALOGS_ONLY_NOTE: DetailRow = {
  label: "Note",
  value: "the addon's own catalogs are its only source of stream test IDs",
};

interface CatalogResponse {
  metas?: Array<MetaPreview & { imdb_id?: string }>;
}
interface MetaResponse {
  meta?: MetaDetail;
}
interface StreamResponse {
  streams?: unknown[];
}

function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/** A request that decided the verdict, and how long its answer took. */
interface Timing {
  path: string;
  ms: number;
}

/** Note a passing primary resource whose slowest deciding request kept the user waiting. */
function markSlow(res: PerResourceResult, deciding: Timing[]): void {
  const slowest = deciding.reduce<Timing | undefined>(
    (a, b) => (a && a.ms >= b.ms ? a : b),
    undefined,
  );
  if (!slowest || slowest.ms <= SLOW_MS) return;
  res.summary += ` · slow (${Math.round(slowest.ms / 1000)} s)`;
  res.details.unshift({
    label: "Slow",
    value: `${slowest.path} answered in ${(slowest.ms / 1000).toFixed(1)} s`,
  });
}

/** The options for a request that decides the verdict: worth a retry, and worth asking the other route when the answer has nothing in it. */
function deciding<T>(usable: (data: T) => boolean, retry = true): GetJsonOptions<T> {
  return { retry, usable };
}

function hasPlayableStream(data: StreamResponse | undefined, options: StreamClassOptions): boolean {
  const streams = data?.streams;
  return (
    Array.isArray(streams) && streams.some((s) => classifyStream(s, options).kind === "playable")
  );
}

function hasRealMeta(data: CatalogResponse | undefined): boolean {
  const metas = data?.metas;
  return (
    Array.isArray(metas) &&
    metas.some((m) => missingMetaFields(m).length === 0 && placeholderMeta(m) === undefined)
  );
}

function hasValidMeta(data: MetaResponse | undefined): boolean {
  return missingMetaFields(data?.meta).length === 0;
}

/** A test ID and where it came from, before the ID its stream request asks for is known. */
interface Candidate extends TestContent {
  origin: "curated" | "own" | "remembered" | "borrowed";
}

/** A candidate with the ID Stremio would request its streams with. */
interface StreamTarget extends Candidate {
  streamId: string;
}

/** One catalog request and what it offered to test with. */
interface CatalogAttempt {
  catalog: ManifestCatalog;
  /** The catalog's declared type. */
  type: string;
  path: string;
  /** `items`: real titles; `notices`: only notice tiles; `empty`: no usable metas; `failed`: no usable answer. */
  kind: "items" | "notices" | "empty" | "failed";
  ok: boolean;
  summary: string;
  details: DetailRow[];
  items: Candidate[];
  /** Set when every item was a notice ("TMDB key required", a donation tile), so the catalog offers nothing to test with. */
  notice?: MetaNotice;
  /** Unset when the request threw. */
  answer?: ContentAnswer;
  /** The metas a parsed 2xx answer listed. */
  metas?: MetaCounts;
}

/** A catalog the worker can query, with the requests to try in order: each later one runs only when the previous came back empty. */
interface CatalogPlan {
  catalog: ManifestCatalog;
  paths: string[];
  /** Catalogs needing no user input come first. */
  rank: number;
  /** A search-only catalog, whose answer depends on the term as much as on the addon. */
  search: boolean;
}

function extraPair(name: string, value: string): string {
  return `${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
}

/**
 * How to query a catalog, or null when it requires input the worker can't give.
 * A required search tries several terms; an optional extra with options is retried with its first option, as some catalogs are empty without one.
 * `extraRequired` is the legacy way of marking extras required, which Stremio still honours.
 */
function catalogPlan(catalog: ManifestCatalog): CatalogPlan | null {
  const extras = catalog.extra ?? [];
  const legacy = (catalog as { extraRequired?: unknown }).extraRequired;
  const required = new Set([
    ...extras.filter((e) => e.isRequired).map((e) => e.name),
    ...(Array.isArray(legacy) ? legacy.filter((n): n is string => typeof n === "string") : []),
  ]);
  const fixed: string[] = [];
  for (const name of required) {
    if (name === "search") continue;
    const options = extras.find((e) => e.name === name)?.options;
    if (!options?.length) return null;
    fixed.push(extraPair(name, options[0]));
  }
  const variants = required.has("search")
    ? SEARCH_TERMS.map((term) => [...fixed, extraPair("search", term)])
    : [fixed];
  const optional = extras.find(
    (e) => !required.has(e.name) && e.name !== "search" && e.name !== "skip" && e.options?.length,
  );
  if (optional && !required.has("search")) {
    variants.push([...fixed, extraPair(optional.name, optional.options![0])]);
  }
  const base = `/catalog/${encodeId(catalog.type)}/${encodeId(catalog.id)}`;
  return {
    catalog,
    paths: variants.map((v) => `${base}${v.length > 0 ? `/${v.join("&")}` : ""}.json`),
    rank: required.size === 0 ? 0 : 1,
    search: required.has("search"),
  };
}

/** The source a catalog ID names (`latanime` in `latanime-latest`), whose catalogs tend to fail together. */
function catalogSource(catalog: ManifestCatalog): string {
  return catalog.id.toLowerCase().split(/[-_.:|/\s]/)[0];
}

/** Usable catalogs in the order to try them: those needing no input first, alternating between sources so one failing backend doesn't use up every try. */
function catalogPlans(catalogs: ManifestCatalog[]): CatalogPlan[] {
  const seen = new Map<string, number>();
  return catalogs
    .map(catalogPlan)
    .filter((p): p is CatalogPlan => p !== null)
    .map((plan, index) => {
      const key = `${plan.rank}/${catalogSource(plan.catalog)}`;
      const round = seen.get(key) ?? 0;
      seen.set(key, round + 1);
      return { plan, index, round };
    })
    .sort((a, b) => a.plan.rank - b.plan.rank || a.round - b.round || a.index - b.index)
    .map(({ plan }) => plan);
}

/** Catalog types are matched like stream types, but case-insensitively, since addons write `Anime` in one place and `anime` in another. */
function sameType(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

async function fetchCatalog(
  base: string,
  catalog: ManifestCatalog,
  path: string,
  options: GetJsonOptions<CatalogResponse>,
): Promise<CatalogAttempt> {
  const attempt = { catalog, type: catalog.type, path, items: [] as Candidate[] };
  try {
    const result = await getJson<CatalogResponse>(base + path, config.timeouts.catalog, options);
    const { status, data, parseError, attempts } = result;
    const note = softBlockNote(result);
    const answered = { ...attempt, answer: result };
    if (!isOkStatus(status)) {
      const { summary, reason } = describeStatus(result);
      return {
        ...answered,
        kind: "failed",
        ok: false,
        summary,
        details: requestRows(path, attempts, { reason, note }),
      };
    }
    if (parseError) {
      return {
        ...answered,
        kind: "failed",
        ok: false,
        summary: describeParseError(parseError).summary,
        details: requestRows(path, attempts, { parseError, note }),
      };
    }
    const metas = Array.isArray(data?.metas) ? data.metas : [];
    const valid = metas.filter((m) => missingMetaFields(m).length === 0);
    const counts = metaDefects(metas);
    const { incomplete, missing } = counts;
    const counted = { ...answered, metas: counts };
    if (valid.length === 0) {
      const reason =
        metas.length === 0
          ? "returned no metas"
          : `none of ${metas.length} metas has an id and type`;
      return {
        ...counted,
        kind: "empty",
        ok: false,
        summary:
          metas.length === 0
            ? "empty"
            : `invalid (${metasWithout(incomplete, metas.length, missing)})`,
        details: requestRows(path, attempts, { reason, note }),
      };
    }
    const real = valid.filter((m) => placeholderMeta(m) === undefined);
    if (real.length === 0) {
      const notice = strongestPlaceholder(valid.map((m) => placeholderMeta(m)!))!;
      return {
        ...counted,
        kind: "notices",
        // A catalog of donation or news tiles still answers; it only has nothing to test with.
        ok: notice.placeholder === "no-content",
        summary: "only notices",
        notice,
        details: requestRows(path, attempts, { reason: `addon says: ${notice.label}`, note }),
      };
    }
    return {
      ...counted,
      kind: "items",
      ok: true,
      summary:
        incomplete > 0 ? metasWithout(incomplete, metas.length, missing) : `${metas.length} metas`,
      details: requestRows(path, attempts, { note }),
      items: real.map((m) => ({
        type: m.type || catalog.type,
        id: m.id,
        source: "own catalog",
        origin: "own" as const,
      })),
    };
  } catch (e) {
    const { summary, reason } = describeRequestError(e);
    return {
      ...attempt,
      kind: "failed",
      ok: false,
      summary,
      details: requestRows(path, attemptsOf(e), { reason }),
    };
  }
}

/** One catalog walk's verdict: the catalog that yielded titles, or why none did. */
interface CatalogWalk {
  ok: boolean;
  content: boolean;
  label: string;
  summary: string;
  details: DetailRow[];
  /** The request that yielded titles. */
  deciding?: Timing;
}

function judgeCatalogWalk(attempts: CatalogAttempt[]): CatalogWalk {
  const found = attempts.find((a) => a.kind === "items");
  const shown = found ?? attempts[0];
  const others = attempts.filter((a) => a !== shown);
  const details = [...shown.details, ...others.map((a) => alsoTriedRow(a.path, a.summary))];
  if (found) {
    return {
      ok: true,
      content: true,
      label: found.type,
      summary: found.summary,
      details,
      deciding: { path: found.path, ms: found.answer ? answerTime(found.answer) : 0 },
    };
  }
  const summaries = [...new Set(attempts.map((a) => a.summary))].join(", ");
  return {
    ok: attempts.every((a) => a.ok),
    content: false,
    label: shown.type,
    summary: attempts.length === 1 ? shown.summary : `${summaries} (${attempts.length} tries)`,
    details,
  };
}

interface MetaFetch {
  path: string;
  /** Unset when the request threw. */
  answer?: JsonResult<MetaResponse>;
  failure?: Failure;
  attempts: Attempt[];
}

function validMeta(f: MetaFetch): Record<string, unknown> | undefined {
  const a = f.answer;
  if (!a || !isOkStatus(a.status) || a.parseError) return undefined;
  const meta: unknown = a.data?.meta;
  return meta && typeof meta === "object" && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : undefined;
}

/**
 * The parts of an untrusted meta answer that decide its stream ID, keeping only well-formed values.
 * Stremio opens a title under the ID its catalog listed, which is what a meta without videos plays, even when the meta names itself differently.
 */
function playableMeta(meta: Record<string, unknown>, id: string): PlayableMeta {
  const hints = meta.behaviorHints as { defaultVideoId?: unknown } | null | undefined;
  const videos = Array.isArray(meta.videos)
    ? meta.videos.filter(
        (v): v is { id: string; season?: number; episode?: number } =>
          typeof (v as { id?: unknown } | null)?.id === "string",
      )
    : undefined;
  return {
    id,
    videos,
    behaviorHints:
      typeof hints?.defaultVideoId === "string"
        ? { defaultVideoId: hints.defaultVideoId }
        : undefined,
  };
}

/** The episode Stremio would play for an IMDb series no addon of its own describes: Cinemeta's, else S1E1. */
async function cinemetaEpisode(id: string): Promise<string> {
  try {
    const { status, data } = await getJson<MetaResponse>(
      `${CINEMETA}/meta/series/${encodeId(id)}.json`,
      config.timeouts.meta,
    );
    const meta = isOkStatus(status)
      ? (data?.meta as Record<string, unknown> | undefined)
      : undefined;
    const episode = meta ? streamIdForMeta(playableMeta(meta, id)) : id;
    return episode === id ? `${id}:1:1` : episode;
  } catch {
    return `${id}:1:1`;
  }
}

/** One stream request as the addon answered it, before it is judged against the other targets. */
interface StreamFetch {
  target: StreamTarget;
  /** The ID the request asked for. */
  id: string;
  path: string;
  testId: string;
  attempts: Attempt[];
  /** Unset when the request threw. */
  status?: number;
  streams: StreamClass[];
  failure?: Failure;
  parseError?: ParseError;
  /** Unset when the request threw. */
  answer?: JsonResult<StreamResponse>;
  verification?: Verification;
  /** Set when a borrowed title's streams name another title. */
  otherTitle?: OtherTitle;
}

/** An addon answering an ID no title can have with streams: it pastes the ID into a template rather than looking anything up. */
interface Templated {
  /** The nonexistent ID asked for. */
  id: string;
  /** Its answer's playable `url` streams and links, leaving out static cards the real title got too. */
  urls: number;
  links: number;
  /** The first web page its answer links to; never shown, as it can carry the addon's config. */
  link?: string;
}

/** What the worker learned about a target's streams beyond the answer itself. */
interface Verification {
  /** The checked stream URLs, set when every playable stream is a URL the worker may request. */
  urls?: UrlCheck[];
  templated?: Templated;
  /** The page behind the target's first link, opened when the addon templates its links. */
  linkPage?: LinkPage;
}

/**
 * `linkPage`: read from the page a templated link opens rather than from the stream itself.
 * `otherTitle`: a stream naming another title than the one asked for, labelled with that title.
 */
type Placeholder = Extract<StreamClass, { kind: "placeholder" }> & {
  repeated?: boolean;
  linkPage?: boolean;
  otherTitle?: boolean;
};

/**
 * `content`: at least one real playable stream.
 * `links`: no playable stream, but real links (externalUrl, trailers).
 * `dead`: playable streams whose checked URLs can't play: all dead, or templated and none proved playable.
 * `placeholder`: notices only, or links beside a notice saying the addon is broken or unconfigured, which are its request forms and configure links.
 * `empty`: nothing usable; `failed`: no 2xx answer.
 */
type StreamOutcome = "content" | "dead" | "links" | "placeholder" | "empty" | "failed";

const OUTCOME_RANK: Record<StreamOutcome, number> = {
  content: 5,
  dead: 4,
  links: 3,
  placeholder: 2,
  empty: 1,
  failed: 0,
};

interface StreamCheckResult {
  target: StreamTarget;
  path: string;
  outcome: StreamOutcome;
  total: number;
  playable: number;
  links: number;
  notice?: Placeholder;
  summary: string;
  details: DetailRow[];
  /** Unset when the request threw. */
  answeredInMs?: number;
  /** The best answer was HTTP 429, so the addon's rate limiter answered rather than the addon. */
  rateLimited?: boolean;
}

/**
 * A stream repeated for unrelated titles stands in for something other than the title.
 * Without wording to say what, a configurable addon is most likely asking to be configured.
 */
function judgedStream(c: StreamClass, repeated: Set<string>, configurable: boolean): StreamClass {
  if ((c.kind !== "playable" && c.kind !== "link") || !repeated.has(c.fingerprint)) return c;
  const placeholder: Placeholder = {
    kind: "placeholder",
    placeholder: configurable ? "needs-config" : "no-content",
    fingerprint: c.fingerprint,
    label: c.label,
    repeated: true,
  };
  return placeholder;
}

/** A paid-tier upsell beside the addon's free per-title links is noise, unless those links only ask the user to request the title. */
function upsellsAsNoise(streams: StreamClass[]): StreamClass[] {
  const real = streams.filter((c) => c.kind === "playable" || c.kind === "link");
  if (real.length === 0 || real.some((c) => isRequestLink(c.label))) return streams;
  return streams.map((c) =>
    c.kind === "placeholder" && c.placeholder === "needs-config" && isUpsell(c.label)
      ? { ...c, placeholder: "no-content" }
      : c,
  );
}

function forOtherTitle(streams: StreamClass[], other: OtherTitle | undefined): StreamClass[] {
  if (!other) return streams;
  return streams.map((c, i) => {
    if ((c.kind !== "playable" && c.kind !== "link") || !other.streams[i]) return c;
    const placeholder: Placeholder = {
      kind: "placeholder",
      placeholder: "no-content",
      fingerprint: c.fingerprint,
      label: other.title,
      otherTitle: true,
    };
    return placeholder;
  });
}

function judgeStreamFetch(
  f: StreamFetch,
  repeated: Set<string>,
  configurable: boolean,
): StreamCheckResult {
  const note = f.answer && softBlockNote(f.answer);
  const rows = (reason?: string) =>
    requestRows(f.path, f.attempts, { testId: f.testId, reason, parseError: f.parseError, note });
  const answeredInMs = f.answer && answerTime(f.answer);
  const failed = {
    target: f.target,
    path: f.path,
    outcome: "failed" as const,
    total: 0,
    playable: 0,
    links: 0,
    answeredInMs,
  };
  if (!f.answer) {
    const { summary, reason } = f.failure ?? { summary: "unreachable", reason: undefined };
    return { ...failed, summary, details: rows(reason) };
  }
  if (!isOkStatus(f.answer.status)) {
    const { summary, reason } = describeStatus(f.answer);
    const rateLimited = isRateLimited(f.answer);
    return { ...failed, summary, details: rows(reason), ...(rateLimited ? { rateLimited } : {}) };
  }
  if (f.parseError) {
    return { ...failed, summary: describeParseError(f.parseError).summary, details: rows() };
  }
  const streams = upsellsAsNoise(
    forOtherTitle(
      f.streams.map((c) => judgedStream(c, repeated, configurable)),
      f.otherTitle,
    ),
  );
  const total = streams.length;
  let playable = streams.filter((c) => c.kind === "playable").length;
  const links = streams.filter((c) => c.kind === "link").length;
  const v = f.verification;
  const pageNotice = links > 0 && playable === 0 ? linkPageNotice(v?.linkPage) : undefined;
  let notice = strongestPlaceholder([
    ...streams.filter((c): c is Placeholder => c.kind === "placeholder"),
    ...(pageNotice ? [pageNotice] : []),
  ]);
  const checked = playable > 0 ? urlOutcome(v) : undefined;
  let outcome: StreamOutcome =
    playable > 0
      ? "content"
      : notice && notice.placeholder !== "no-content"
        ? "placeholder"
        : links > 0
          ? "links"
          : notice
            ? "placeholder"
            : "empty";
  let summary =
    total === 0
      ? "no streams"
      : `${playable} playable${links > 0 ? `, ${plural(links, "link")}` : ""} of ${total}`;
  if (checked) {
    outcome = checked.outcome;
    summary = checked.summary;
    playable = 0;
    notice = undefined;
  } else if (playable > 0 && v?.urls?.length && v.urls.every((u) => u.verdict === "unverifiable")) {
    summary = `${plural(playable, "stream")}, URLs unverifiable`;
  } else if (outcome === "placeholder" && notice?.otherTitle) {
    summary = `${plural(total, "stream")}, wrong title`;
  }
  const reason = checked
    ? checked.reason
    : outcome === "links"
      ? "only links, no playable stream"
      : outcome === "placeholder"
        ? noticeReason(notice!)
        : outcome === "empty"
          ? total === 0
            ? "returned no streams"
            : `none of ${total} streams has a playable source`
          : undefined;
  return {
    target: f.target,
    path: f.path,
    outcome,
    total,
    playable,
    links,
    notice,
    summary,
    details: [
      ...rows(reason),
      ...verificationRows(v),
      ...(outcome === "placeholder" && notice?.otherTitle ? [] : otherTitleRows(streams)),
    ],
    answeredInMs,
  };
}

/** Streams for another title beside ones that still count, so they don't explain the outcome. */
function otherTitleRows(streams: StreamClass[]): DetailRow[] {
  const named = streams.filter(
    (c): c is Placeholder => c.kind === "placeholder" && "otherTitle" in c,
  );
  if (named.length === 0) return [];
  return [
    {
      label: "Note",
      value: `wrong title: ${named.length} of ${plural(streams.length, "stream")} name ${named[0].label}`,
    },
  ];
}

/**
 * What a target's checked URLs make of its playable streams, when none of them plays.
 * Web pages alone are an informational addon's links (Stremio Stinger); beside a dead URL they are as unplayable.
 */
function urlOutcome(
  v: Verification | undefined,
): { outcome: "dead" | "links"; summary: string; reason: string } | undefined {
  const urls = v?.urls;
  if (!urls?.length || urls.some((u) => u.verdict === "playable")) return undefined;
  const each = urls.map((u) => `${u.host} ${u.outcome}`).join("; ");
  const dead = urls.filter((u) => u.verdict === "dead").length;
  const pages = urls.filter((u) => u.verdict === "webpage").length;
  if (dead + pages === urls.length) {
    if (dead === 0) {
      return {
        outcome: "links",
        summary: `${pages} of ${urls.length} URLs web pages`,
        reason: `stream URLs open web pages, not media: ${each}`,
      };
    }
    return {
      outcome: "dead",
      summary: pages === 0 ? `${dead} of ${urls.length} URLs dead` : "no URL plays",
      reason: `no checked stream URL plays: ${each}`,
    };
  }
  // A template answers for any ID, so only a URL that plays shows this title is real.
  if (v?.templated?.urls) {
    return {
      outcome: "dead",
      summary: "templated, no URL plays",
      reason: `the addon answers a nonexistent ID too, and no checked stream URL plays: ${each}`,
    };
  }
  return undefined;
}

/** A linked page that says it needs configuration or is broken, read as the notice it is. */
function linkPageNotice(page: LinkPage | undefined): Placeholder | undefined {
  if (!page?.placeholder || page.placeholder === "no-content") return undefined;
  return {
    kind: "placeholder",
    placeholder: page.placeholder,
    fingerprint: "",
    label: page.label ?? page.host,
    linkPage: true,
  };
}

function verificationRows(v: Verification | undefined): DetailRow[] {
  if (!v) return [];
  const { urls, templated, linkPage } = v;
  return [
    ...(urls?.length ? [{ label: "URL check", value: describeUrlChecks(urls) }] : []),
    ...(templated
      ? [
          {
            label: "Note",
            value: `templated: the nonexistent ${templated.id} gets ${plural(templated.urls + templated.links, "stream")} too`,
          },
        ]
      : []),
    ...(linkPage
      ? [
          {
            label: "Link check",
            value: [
              linkPage.host,
              linkPage.status !== undefined ? `HTTP ${linkPage.status}` : "no answer",
              ...(linkPage.label ? [linkPage.label] : []),
            ].join(" · "),
          },
        ]
      : []),
  ];
}

function noticeReason(notice: Placeholder): string {
  if (notice.otherTitle) return `streams for another title: ${notice.label}`;
  if (notice.repeated) {
    return notice.label
      ? `same stream for unrelated titles: ${notice.label}`
      : "same stream for unrelated titles";
  }
  return `addon says: ${notice.label}`;
}

/**
 * Judge every answer, comparing them so a stream recurring for unrelated titles can't pass as content.
 * An addon pinned as answering the same streams for every title by design skips that comparison.
 */
function judgeStreamFetches(
  fetches: StreamFetch[],
  configurable: boolean,
  sameForEveryTitle: boolean,
): StreamCheckResult[] {
  const byTestId = new Map<string, StreamClass[]>();
  for (const f of fetches) {
    if (f.status !== undefined && isOkStatus(f.status) && !f.parseError && !byTestId.has(f.id)) {
      byTestId.set(f.id, f.streams);
    }
  }
  const repeated = sameForEveryTitle
    ? new Set<string>()
    : repeatedFingerprints([...byTestId.values()]);
  return fetches.map((f) => judgeStreamFetch(f, repeated, configurable));
}

/**
 * Whether an answer already says how the addon fares, so trying another title would add nothing: content, links, or a notice about the addon itself.
 * A notice for one of the addon's own titles may concern that title alone (a premium film, an event not yet live), so it doesn't settle anything.
 */
function settles(check: StreamCheckResult): boolean {
  if (check.outcome === "content" || check.outcome === "links") return true;
  const ownTitle = check.target.origin === "own" || check.target.origin === "remembered";
  return check.outcome === "placeholder" && check.notice?.placeholder !== "no-content" && !ownTitle;
}

type StreamVerdict =
  | { kind: "content" | "links" | "down" | "rate-limited" }
  | { kind: "needs-config" | "error"; reason: string };

/**
 * Any target with real content passes; an addon answering only real links is a link/info addon and passes too, unless its playable streams proved dead.
 * Otherwise its notices decide: an error notice is DOWN with the notice as the reason, a plea to configure is needs-config.
 * Without either, a rate-limited target leaves the addon unchecked: the titles it never answered may have played.
 */
function streamVerdict(checks: StreamCheckResult[]): StreamVerdict {
  if (checks.some((c) => c.outcome === "content")) return { kind: "content" };
  // Streams meant to play that can't outweigh links that only open a browser.
  if (checks.some((c) => c.outcome === "dead")) return { kind: "down" };
  // A templated link's page shows what any title gets, though a popular one may be cached.
  const page = strongestPlaceholder(checks.flatMap((c) => (c.notice?.linkPage ? c.notice : [])));
  if (page?.placeholder === "needs-config" || page?.placeholder === "error") {
    return { kind: page.placeholder, reason: page.label };
  }
  if (checks.some((c) => c.outcome === "links")) return { kind: "links" };
  const notice = strongestPlaceholder(checks.flatMap((c) => c.notice ?? []));
  if (notice?.placeholder === "error") return { kind: "error", reason: notice.label };
  if (notice?.placeholder === "needs-config") return { kind: "needs-config", reason: notice.label };
  if (checks.some((c) => c.rateLimited)) return { kind: "rate-limited" };
  return { kind: "down" };
}

const STREAM_PROBE_TYPES = ["movie", "series"] as const;
type TargetedStreamProbeType = (typeof STREAM_PROBE_TYPES)[number];

function advertisedStreamProbeTypes(types: readonly string[]): TargetedStreamProbeType[] {
  return STREAM_PROBE_TYPES.filter((type) => types.includes(type));
}

function isTargetedStreamProbeType(type: string): type is TargetedStreamProbeType {
  return (STREAM_PROBE_TYPES as readonly string[]).includes(type);
}

const CATALOG_ADDON_WORDING =
  /\b(?:catalog|metadata)(?:\s+(?:and|&)\s+(?:catalog|metadata))?\s+add-?on\b/i;

/** stremio-addons.net categories that promise playable streams. */
const STREAM_CATEGORIES = new Set([
  "http streams",
  "torrents",
  "debrid support",
  "usenet",
  "live tv",
  "radios",
]);

/**
 * Why an addon's streams may be empty by design, if anything says so: without that, empty streams can't be told from a dead stream source.
 */
function optionalStreamsReason(
  live: Manifest,
  categories: readonly string[],
  override: AddonOverride | undefined,
): string | undefined {
  if (override?.streamsOptional) return override.streamsOptional;
  if (live.behaviorHints?.configurable === true) return "configurable";
  if (CATALOG_ADDON_WORDING.test(live.description ?? "")) return "described as a catalog addon";
  if (categories.includes("metadata") && !categories.some((c) => STREAM_CATEGORIES.has(c))) {
    return "listed as a metadata addon";
  }
  return undefined;
}

const SHARED_ID = /^(?:tt|tmdb:)\d+/;

/**
 * A catalog addon whose streams are optional answers no streams at all, without error, even for its own titles.
 * Only with an IMDb or TMDB title among them, which the user's other addons stream: an addon with its own ID space is the only one that can stream its titles, so answering nothing means it is broken.
 * Its catalogs may mix both, and which of them the probe tries mustn't decide the verdict.
 * Notices don't qualify either: an addon answering "no data" for every title has a stream resource that is its point.
 */
function isAuxiliaryStream(checks: StreamCheckResult[], walks: CatalogWalk[]): boolean {
  return (
    checks.some((c) => c.target.origin === "own") &&
    checks.every((c) => c.outcome === "empty" && c.total === 0) &&
    checks.some((c) => SHARED_ID.test(c.target.streamId)) &&
    walks.some((w) => w.content) &&
    walks.every((w) => w.ok)
  );
}

type SkipReason = "no-episode" | "out-of-scope";

/** The stream checks of one probed type: an advertised movie or series type, or some of the addon's other stream types. */
interface TypeProbe {
  /** Unset for a probe of the addon's other stream types. */
  type?: TargetedStreamProbeType;
  /** The other stream types a probe without `type` covers. */
  otherTypes: string[];
  fetches: StreamFetch[];
  /** Candidates dropped before a request, and why. */
  notes: DetailRow[];
  skips: Set<SkipReason>;
  catalogAttempts: CatalogAttempt[];
  /** Types of the addon's own titles (curated or cataloged) that reached a stream request. */
  ownTypes: Set<string>;
  examined: number;
  settled: boolean;
  /** Targets whose stream URLs proved dead, each on a host none before it had. */
  dead: number;
  deadHosts: Set<string>;
  /** Not borrowed for, because the addon's own catalogs show other types only. */
  notCataloged: boolean;
}

function typeProbe(type?: TargetedStreamProbeType, otherTypes: string[] = []): TypeProbe {
  return {
    type,
    otherTypes,
    fetches: [],
    notes: [],
    skips: new Set(),
    catalogAttempts: [],
    ownTypes: new Set(),
    examined: 0,
    settled: false,
    dead: 0,
    deadHosts: new Set(),
    notCataloged: false,
  };
}

function probeKey(uuid: string, p: TypeProbe): string {
  return `${uuid}/${p.type ?? p.otherTypes.join(",")}`;
}

/** Probes of the addon's other stream types at most, each with its own request budget. */
const MAX_OTHER_TYPE_PROBES = 3;

/**
 * The addon's other stream types, grouped into probes: one per type with a catalog of its own, so the type its catalogs list first can't use up the budget of the rest (sports events before tv channels).
 * Types without a catalog share a probe, and so do those beyond the bound.
 */
function otherTypeGroups(
  types: readonly string[],
  cataloged: (type: string) => boolean,
): string[][] {
  const rest = types.filter((t) => !cataloged(t));
  const groups = [...types.filter(cataloged).map((t) => [t]), ...(rest.length > 0 ? [rest] : [])];
  if (groups.length <= 1) return [[...types]];
  if (groups.length <= MAX_OTHER_TYPE_PROBES) return groups;
  return [
    ...groups.slice(0, MAX_OTHER_TYPE_PROBES - 1),
    groups.slice(MAX_OTHER_TYPE_PROBES - 1).flat(),
  ];
}

/**
 * The last own-catalog title that had content, per addon and probed type.
 * It stands in when the catalog fails this cycle, so an outage of the catalog alone doesn't send the probe to borrowed titles the addon never carried.
 */
const rememberedTargets = new Map<string, Candidate>();

export function forgetRememberedTargets(): void {
  rememberedTargets.clear();
}

type CatalogFetcher = (plan: CatalogPlan, path: string) => Promise<CatalogAttempt>;

/** What every step of one addon's probe shares: its resources, and the catalog and meta answers already fetched. */
interface ProbeContext {
  uuid: string;
  base: string;
  log: Logger;
  streamRes: NormResource;
  metaRes?: NormResource;
  configurable: boolean;
  sameStreamsForEveryTitle: boolean;
  /** How its streams are classified: the base URL, and whether a private host can play. */
  classify: StreamClassOptions;
  catalog: CatalogFetcher;
  meta(type: string, id: string): Promise<MetaFetch>;
  borrowed(): Promise<TestContent[]>;
  /** Stream IDs already requested, so the same title isn't asked for twice. */
  requested: Set<string>;
  unanswered: number;
  /** Set once a stream request timed out on any route: retrying later ones would mostly double the wait on an addon that hangs. */
  streamTimedOut: boolean;
  /** Set once a stream request was rate limited, which ends the probe's stream requests: each further one would renew the limit. */
  rateLimited: boolean;
  /** Asked at most once per probe, of the first target that needs it. */
  negativeControl(f: StreamFetch): Promise<Templated | undefined>;
  /** The page the negative control's answer links to, opened at most once per probe. */
  negativeLinkPage(t: Templated): Promise<LinkPage | undefined>;
}

/** Fetch each key once, sharing the pending answer with every later caller. */
function once<A extends unknown[], T>(
  key: (...args: A) => string,
  fetch: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (...args) => {
    const k = key(...args);
    let pending = cache.get(k);
    if (!pending) {
      pending = fetch(...args);
      cache.set(k, pending);
    }
    return pending;
  };
}

function metaPath(type: string, id: string): string {
  return `/meta/${encodeId(type)}/${encodeId(id)}.json`;
}

async function fetchMeta(
  base: string,
  type: string,
  id: string,
  options: GetJsonOptions<MetaResponse>,
): Promise<MetaFetch> {
  const path = metaPath(type, id);
  try {
    const answer = await getJson<MetaResponse>(base + path, config.timeouts.meta, options);
    return { path, answer, attempts: answer.attempts };
  } catch (e) {
    return { path, failure: describeRequestError(e), attempts: attemptsOf(e) };
  }
}

type Resolution = { target: StreamTarget } | { skip: SkipReason; note: string };

/**
 * The ID Stremio would request streams with for a candidate, decided by the meta that describes it.
 * The addon's own meta counts only when its meta resource claims the title; an IMDb series falls back to Cinemeta's, as in Stremio.
 * The result must still be in the stream resource's scope: a meta may hand its episodes to other addons' IDs.
 */
async function streamTargetOf(ctx: ProbeContext, c: Candidate): Promise<Resolution> {
  let streamId = c.episodeId;
  if (!streamId) {
    const meta =
      ctx.metaRes && resourceAccepts(ctx.metaRes, c.type, c.id)
        ? validMeta(await ctx.meta(c.type, c.id))
        : undefined;
    if (meta) streamId = streamIdForMeta(playableMeta(meta, c.id));
    else if (c.type === "series" && IMDB_ID.test(c.id)) streamId = await cinemetaEpisode(c.id);
    else if (c.type === "series") return { skip: "no-episode", note: `${c.id}: no episode ID` };
    else streamId = c.id;
  }
  if (!resourceAccepts(ctx.streamRes, c.type, streamId)) {
    return { skip: "out-of-scope", note: `${streamId}: outside the stream resource's scope` };
  }
  return { target: { ...c, streamId } };
}

async function fetchStream(ctx: ProbeContext, target: StreamTarget): Promise<StreamFetch> {
  const id = target.streamId;
  const path = `/stream/${encodeId(target.type)}/${encodeId(id)}.json`;
  const request = { target, id, path, testId: describeTestId(id, target.source) };
  try {
    const answer = await getJson<StreamResponse>(
      ctx.base + path,
      config.timeouts.stream,
      deciding((data) => hasPlayableStream(data, ctx.classify), !ctx.streamTimedOut),
    );
    const { status, data, parseError, attempts } = answer;
    const raw = Array.isArray(data?.streams) ? data!.streams! : [];
    const streams = raw.map((st) => classifyStream(st, ctx.classify));
    const unparsed = isOkStatus(status) ? parseError : undefined;
    // Only a borrowed title's ID source knows the name; an addon's own titles are what it lists.
    const other =
      target.origin === "borrowed" && target.names ? otherTitle(raw, target.names) : undefined;
    return {
      ...request,
      status,
      attempts,
      streams,
      parseError: unparsed,
      answer,
      ...(other ? { otherTitle: other } : {}),
    };
  } catch (e) {
    return {
      ...request,
      attempts: attemptsOf(e),
      streams: [],
      failure: describeRequestError(e),
    };
  }
}

const NO_REPEATS = new Set<string>();

/** Request streams for an ID shaped like the target's that no title has, and keep what the answer shares with a real one. */
async function askNegativeControl(
  ctx: Pick<ProbeContext, "base" | "classify" | "streamRes" | "log">,
  f: StreamFetch,
): Promise<Templated | undefined> {
  const id = negativeControlId(f.target.streamId, effectivePrefixes(ctx.streamRes));
  const path = `/stream/${encodeId(f.target.type)}/${encodeId(id)}.json`;
  try {
    const { status, data } = await getJson<StreamResponse>(
      ctx.base + path,
      NEGATIVE_CONTROL_TIMEOUT_MS,
    );
    const raw = isOkStatus(status) && Array.isArray(data?.streams) ? data.streams : [];
    // A nag or donation card the real title got too is a static card, not a template.
    const known = new Set(f.streams.map((c) => c.fingerprint));
    const real = raw.filter((s) => {
      const c = classifyStream(s, ctx.classify);
      return (c.kind === "playable" || c.kind === "link") && !known.has(c.fingerprint);
    });
    const urls = real.filter((s) => typeof (s as { url?: unknown }).url === "string").length;
    const links = real.length - urls;
    const link = (real.find(isWebLink) as { externalUrl?: string } | undefined)?.externalUrl;
    ctx.log.debug({ step: "negative-control", id, status, urls, links }, "negative control");
    return real.length > 0 ? { id, urls, links, ...(link ? { link } : {}) } : undefined;
  } catch (e) {
    ctx.log.debug({ step: "negative-control", id, err: errMsg(e) }, "negative control failed");
    return undefined;
  }
}

/**
 * Check what a target's streams lead to: its first stream URLs, and, when that can't settle it, whether the addon templates its answers.
 * A templating addon's links are opened once, so a page saying "API key required" reads as the notice it is.
 */
async function verifyStreams(
  ctx: ProbeContext,
  f: StreamFetch,
  outcome: "content" | "links",
): Promise<Verification> {
  // Status cards are the same for every title by design, and lead to status pages rather than media.
  if (ctx.sameStreamsForEveryTitle) return {};
  const raw = f.answer?.data?.streams ?? [];
  const playable = raw.filter((_, i) => f.streams[i]?.kind === "playable");
  const toCheck = outcome === "content" ? urlsToCheck(playable, ctx.base) : [];
  const urls = await Promise.all(toCheck.map((u) => checkUrl(u)));
  const settledByUrls =
    urls.length === 0 ||
    urls.some((u) => u.verdict === "playable") ||
    !urls.some((u) => u.verdict === "unverifiable");
  const templated =
    outcome === "content" && settledByUrls ? undefined : await ctx.negativeControl(f);
  const link =
    outcome === "links" && templated?.links
      ? raw.find((s, i) => f.streams[i]?.kind === "link" && isWebLink(s))
      : undefined;
  const linkUrl = (link as { externalUrl?: string } | undefined)?.externalUrl;
  // A page the addon caches for a popular title can be real while any other title's says "API key required".
  const pages = await Promise.all([
    linkUrl && !isProtectedUrl(linkUrl, ctx.base) ? followLink(linkUrl) : undefined,
    link && templated ? ctx.negativeLinkPage(templated) : undefined,
  ]);
  const linkPage = strongestPage(pages);
  ctx.log.debug(
    {
      step: "verify",
      id: f.id,
      urls: urls.map((u) => `${u.host} ${u.verdict}`),
      templated: templated !== undefined,
      linkPage: linkPage?.placeholder,
    },
    "stream verification",
  );
  return {
    ...(urls.length > 0 ? { urls } : {}),
    ...(templated ? { templated } : {}),
    ...(linkPage ? { linkPage } : {}),
  };
}

/** The page whose notice about the addon says the most, else the target's own. */
function strongestPage(pages: ReadonlyArray<LinkPage | undefined>): LinkPage | undefined {
  const notices = pages.flatMap((p) =>
    p?.placeholder && p.placeholder !== "no-content" ? [{ ...p, placeholder: p.placeholder }] : [],
  );
  return strongestPlaceholder(notices) ?? pages.find((p) => p !== undefined);
}

function isWebLink(s: unknown): boolean {
  const link = (s as { externalUrl?: unknown } | null)?.externalUrl;
  return typeof link === "string" && /^https?:\/\//i.test(link);
}

/** Request streams for candidates in order until one settles how the addon fares, within the type's request budget. */
async function tryCandidates(
  ctx: ProbeContext,
  p: TypeProbe,
  candidates: AsyncIterable<Candidate>,
): Promise<void> {
  const exhausted = () =>
    p.settled ||
    p.fetches.length >= MAX_STREAM_REQUESTS_PER_TYPE ||
    ctx.unanswered >= MAX_UNANSWERED_STREAM_REQUESTS ||
    ctx.rateLimited;
  if (exhausted()) return;
  for await (const c of candidates) {
    if (exhausted()) return;
    if (!ctx.streamRes.types.includes(c.type)) continue;
    if (c.origin === "own" && ++p.examined > MAX_ITEMS_PER_TYPE) return;
    const resolved = await streamTargetOf(ctx, c);
    if ("skip" in resolved) {
      p.skips.add(resolved.skip);
      p.notes.push({ label: "Skipped", value: resolved.note });
      continue;
    }
    const { target } = resolved;
    const key = `${target.type}/${target.streamId}`;
    if (ctx.requested.has(key)) continue;
    ctx.requested.add(key);
    if (c.origin !== "borrowed") p.ownTypes.add(target.type);
    const f = await fetchStream(ctx, target);
    p.fetches.push(f);
    if (f.status === undefined) ctx.unanswered++;
    if (f.answer && isRateLimited(f.answer)) ctx.rateLimited = true;
    if (f.attempts.some((a) => a.timedOut)) ctx.streamTimedOut = true;
    let check = judgeStreamFetch(f, NO_REPEATS, ctx.configurable);
    if (check.outcome === "content" || check.outcome === "links") {
      f.verification = await verifyStreams(ctx, f, check.outcome);
      check = judgeStreamFetch(f, NO_REPEATS, ctx.configurable);
    }
    ctx.log.debug(
      {
        step: "stream",
        outcome: check.outcome,
        type: target.type,
        id: target.streamId,
        source: target.source,
      },
      `stream check ${check.outcome}: ${target.type} ${check.summary}`,
    );
    if (settles(check)) {
      p.settled = true;
      if (check.outcome === "content" && c.origin === "own") {
        rememberedTargets.set(probeKey(ctx.uuid, p), { ...c, origin: "remembered" });
      }
    } else if (
      check.outcome === "dead" &&
      provesNewDeadHost(p, f) &&
      ++p.dead >= DEAD_TARGETS_PER_TYPE
    ) {
      p.settled = true;
    }
    if (exhausted()) return;
  }
}

/** Titles of one source share a host (one broadcaster's CDN), so a second dead title on it says nothing new about the rest. */
function provesNewDeadHost(p: TypeProbe, f: StreamFetch): boolean {
  const hosts = (f.verification?.urls ?? []).filter((u) => u.verdict === "dead").map((u) => u.host);
  const fresh = hosts.length === 0 || hosts.some((h) => !p.deadHosts.has(h));
  for (const h of hosts) p.deadHosts.add(h);
  return fresh;
}

async function* sequence<T>(...sources: Array<Iterable<T> | AsyncIterable<T>>): AsyncGenerator<T> {
  for (const source of sources) yield* source;
}

/** The first item and others evenly spaced after it, since neighbours in a catalog tend to share a source (one broadcaster's channels, one show's seasons). */
function spreadPicks<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, i) => items[Math.floor((i * items.length) / count)]);
}

/**
 * Real titles from the first few catalogs that have any, taking one from each catalog in turn and fetching the next catalog only once the previous one gave its first.
 * Turns spread the tries, since a catalog can hold only titles a user needs more than the addon to play (a broadcaster behind a home helper).
 * A catalog holding only a plea to configure or an error notice speaks for the whole addon, so the walk ends there; donation and news tiles don't.
 */
async function* catalogItems(
  fetch: CatalogFetcher,
  plans: CatalogPlan[],
  attempts: CatalogAttempt[],
  accepts: (type: string) => boolean = () => true,
): AsyncGenerator<Candidate> {
  const rest: Candidate[][] = [];
  for (const plan of plans.slice(0, MAX_CATALOGS_PER_TYPE)) {
    let attempt: CatalogAttempt | undefined;
    for (const path of plan.paths) {
      attempt = await fetch(plan, path);
      attempts.push(attempt);
      if (attempt.kind !== "empty") break;
    }
    if (attempt?.notice && attempt.notice.placeholder !== "no-content") return;
    const picks = spreadPicks(
      (attempt?.items ?? []).filter((item) => accepts(item.type)),
      ITEMS_PER_CATALOG,
    );
    if (picks.length === 0) continue;
    yield picks[0];
    rest.push(picks.slice(1));
  }
  for (let i = 0; i < ITEMS_PER_CATALOG - 1; i++) {
    for (const picks of rest) if (i < picks.length) yield picks[i];
  }
}

/** Each catalog a user browses that the probe hasn't fetched yet, within the coverage budget, with every request made for it. */
async function coverCatalogs(
  fetch: CatalogFetcher,
  plans: CatalogPlan[],
  fetched: CatalogAttempt[],
): Promise<CatalogAttempt[]> {
  const browsable = plans.filter((p) => !p.search);
  const keys = new Set(browsable.map((p) => `${p.catalog.type}/${p.catalog.id}`));
  const covered = fetched.filter((a) => keys.has(`${a.catalog.type}/${a.catalog.id}`));
  const picks = coveragePicks(
    browsable,
    (p) => p.catalog,
    covered.map((a) => a.catalog),
  );
  const fresh = await mapLimit(picks, TYPES_IN_FLIGHT, async (plan) => {
    const made: CatalogAttempt[] = [];
    for (const path of plan.paths) {
      const attempt = await fetch(plan, path);
      made.push(attempt);
      if (attempt.kind !== "empty") break;
    }
    return made;
  });
  return [...covered, ...fresh.flat()];
}

/** The first addon catalog's answer: it passes when it lists an addon Stremio could install. */
async function checkAddonCatalog(
  base: string,
  catalog: ManifestCatalog,
  decides: boolean,
): Promise<{ result: PerResourceResult; answer?: ContentAnswer; deciding?: Timing }> {
  const path = `/addon_catalog/${encodeId(catalog.type)}/${encodeId(catalog.id)}.json`;
  try {
    const answer = await getJson<unknown>(
      base + path,
      config.timeouts.catalog,
      decides ? deciding(hasInstallableAddon) : {},
    );
    const { status, parseError, attempts } = answer;
    const unparsed = isOkStatus(status) ? parseError : undefined;
    const judged = !isOkStatus(status)
      ? { ok: false, ...describeStatus(answer) }
      : unparsed
        ? { ok: false, ...describeParseError(unparsed) }
        : judgeAddonCatalog(answer.data);
    return {
      answer,
      result: {
        resource: "addon_catalog",
        ok: judged.ok,
        summary: judged.summary,
        details: requestRows(path, attempts, {
          reason: judged.reason,
          parseError: unparsed,
          note: softBlockNote(answer),
        }),
      },
      ...(judged.ok ? { deciding: { path, ms: answerTime(answer) } } : {}),
    };
  } catch (e) {
    const { summary, reason } = describeRequestError(e);
    return {
      result: {
        resource: "addon_catalog",
        ok: false,
        summary,
        details: requestRows(path, attemptsOf(e), { reason }),
      },
    };
  }
}

/** A check's row in the stream condition: its deciding request in full, and every other ID tried for the same type in one row each. */
interface StreamRow {
  label: string;
  summary: string;
  details: DetailRow[];
  /** The request that passed the type. */
  deciding?: Timing;
}

function typeProbeRow(p: TypeProbe, checkOf: Map<StreamFetch, StreamCheckResult>): StreamRow {
  const checks = p.fetches.map((f) => checkOf.get(f)!);
  const best = checks.reduce((a, b) => (OUTCOME_RANK[b.outcome] > OUTCOME_RANK[a.outcome] ? b : a));
  const others = checks.filter((c) => c !== best);
  const passed = best.outcome === "content" || best.outcome === "links";
  return {
    // A catalog typed `movie` can list series too, so titles of mixed types are named by the probe's catalogs.
    label: new Set(checks.map((c) => c.target.type)).size > 1 && p.type ? p.type : best.target.type,
    summary: others.length > 0 && !passed ? `${best.summary} (${checks.length} IDs)` : best.summary,
    details: [
      ...best.details,
      ...others.map((c) => alsoTriedRow(describeTestId(c.path, c.target.source), c.summary)),
      ...p.notes,
    ],
    ...(passed ? { deciding: { path: best.path, ms: best.answeredInMs ?? 0 } } : {}),
  };
}

function missingTypeRow(p: TypeProbe, rateLimited: boolean): StreamRow {
  const reason = p.notCataloged
    ? "not in own catalogs"
    : rateLimited
      ? "not tried, rate limited"
      : p.skips.has("no-episode")
        ? "no episode ID"
        : p.skips.has("out-of-scope")
          ? "no ID in stream scope"
          : "no test ID source";
  const why = p.notCataloged ? `the addon's own catalogs list other types only` : reason;
  return {
    label: p.type!,
    summary: reason,
    details: [{ label: "Skipped", value: `${p.type}: ${why}` }, ...p.notes],
  };
}

function scopeText(res: NormResource): string {
  const prefixes = effectivePrefixes(res);
  return `${res.types.join(", ") || "no types"} · ${prefixes.length > 0 ? prefixes.join(", ") : "any ID"}`;
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function result(
  success: boolean,
  message: string,
  start: number,
  detail: ProbeResult["detail"],
  error?: string,
): ProbeResult {
  return { success, durationMs: Date.now() - start, message, error, detail };
}

/** What an uncached request said about the origin behind a CDN's stale copy. */
type OriginCheck =
  | { verdict: "up" | "unverified"; note: string }
  | { verdict: "down"; summary: string; rows: DetailRow[] };

const STALE_COPY_NOTE = "CDN served a stale copy";

/**
 * The origin is down only when the uncached request fails on every route or is answered with a 5xx, as a CDN does when it can't reach the origin.
 * Any other answer, such as a WAF rejecting the unfamiliar query, leaves it unverified, never DOWN.
 */
async function originBehindStaleCopy(base: string, path: string): Promise<OriginCheck> {
  const busted = cacheBusted(base + path);
  const bustedPath = path + new URL(busted).search;
  try {
    const answer = await getJson<unknown>(busted, config.timeouts.manifest, {
      retry: true,
      headers: STREMIO_WEB_HEADERS,
    });
    const unverified = (summary: string): OriginCheck => ({
      verdict: "unverified",
      note: `${STALE_COPY_NOTE}, origin unverified (${summary})`,
    });
    if (answer.stale) return unverified("uncached request stale too");
    if (isOkStatus(answer.status)) {
      if (!answer.parseError) {
        return { verdict: "up", note: `${STALE_COPY_NOTE}, origin answers uncached` };
      }
      return unverified(describeParseError(answer.parseError).summary);
    }
    const { summary, reason } = describeStatus(answer);
    if (answer.status < 500) return unverified(summary);
    return { verdict: "down", summary, rows: requestRows(bustedPath, answer.attempts, { reason }) };
  } catch (e) {
    const { summary, reason } = describeRequestError(e);
    return { verdict: "down", summary, rows: requestRows(bustedPath, attemptsOf(e), { reason }) };
  }
}

/**
 * How long a manifest may stay rate limited on every route before the addon is DOWN.
 * A limiter aimed at bursts lets a client asking every few minutes through well within it, so a longer one turns away the addon's users too.
 */
export const MANIFEST_RATE_LIMIT_GRACE_MS = 60 * 60_000;

/** When each addon's manifest started answering rate limited on every route, kept in memory only: a restart restarts the grace. */
const manifestRateLimitedSince = new Map<string, number>();

export function forgetManifestRateLimits(): void {
  manifestRateLimitedSince.clear();
}

/** Two-tier probe: liveness floor (manifest) + content depth (resources). */
export async function probe(addon: NormalizedAddon): Promise<ProbeResult> {
  const start = Date.now();
  const perResource: PerResourceResult[] = [];
  // Child logger scoped to this addon; every step below traces on it so the path to the verdict is reconstructable.
  const log = logger.child({ addon: addon.slug });
  const override = overrideFor(addon.uuid);
  const base = probeBaseUrl(addon);
  log.debug({ step: "start", baseUrl: addon.baseUrl }, "probe start");

  // Step 1: Liveness floor.
  const manifestPath = "/manifest.json";
  const manifestDown = (livenessError: string, message: string, rows: DetailRow[]): ProbeResult =>
    result(
      false,
      message,
      start,
      { live: false, livenessError, manifestDetails: rows, mode: "content", perResource },
      "manifest",
    );
  const failed = (verdict: string, reason: string, attempts: Attempt[], parseError?: ParseError) =>
    manifestDown(
      verdict,
      `manifest ${verdict}`,
      requestRows(manifestPath, attempts, { reason, parseError }),
    );
  const unreachable = (reason: string, attempts: Attempt[], parseError?: ParseError) =>
    failed(`unreachable (${reason})`, reason, attempts, parseError);
  const rateLimited = (answer: JsonResult<unknown>): ProbeResult => {
    const now = Date.now();
    const since = manifestRateLimitedSince.get(addon.uuid) ?? now;
    manifestRateLimitedSince.set(addon.uuid, since);
    const { reason } = describeStatus(answer);
    const rows = requestRows(manifestPath, answer.attempts, {
      reason,
      parseError: answer.parseError,
      note: `rate limited on every route since ${new Date(since).toISOString()}`,
    });
    if (now - since >= MANIFEST_RATE_LIMIT_GRACE_MS) {
      log.debug({ step: "manifest", since }, "manifest rate limited past the grace → DOWN");
      const verdict = "unreachable (rate limited for over 1h)";
      return manifestDown(verdict, `manifest ${verdict}`, rows);
    }
    log.debug({ step: "manifest", since }, "manifest rate limited → not checked");
    return result(true, "manifest not checked (rate limited)", start, {
      live: false,
      livenessError: "not checked (rate limited)",
      manifestDetails: rows,
      mode: "liveness-only",
      skipReason: "rate limited",
      perResource,
    });
  };
  let live: Manifest;
  let manifestDetails: DetailRow[];
  let manifestAttempts: Attempt[];
  try {
    const answer = await getJson<unknown>(base + manifestPath, config.timeouts.manifest, {
      retry: true,
      headers: STREMIO_WEB_HEADERS,
    });
    if (rateLimitedOnEveryRoute(answer)) return rateLimited(answer);
    manifestRateLimitedSince.delete(addon.uuid);
    const { status, data, parseError, attempts } = answer;
    if (!isOkStatus(status)) {
      log.debug({ step: "manifest", status }, "manifest unreachable → DOWN");
      const { summary, reason } = describeStatus(answer);
      return failed(`unreachable (${summary})`, reason, attempts);
    }
    if (parseError) {
      const { reason } = describeParseError(parseError);
      log.debug({ step: "manifest", status, reason }, "manifest did not parse → DOWN");
      return unreachable(reason, attempts, parseError);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      log.debug({ step: "manifest", status }, "manifest not a JSON object → DOWN");
      return unreachable("response is not a JSON object", attempts);
    }
    const missing = missingManifestFields(data);
    if (missing.length > 0) {
      const verdict = `not a Stremio manifest (missing ${missing.join(", ")})`;
      log.debug({ step: "manifest", status, missing }, "manifest shape invalid → DOWN");
      return manifestDown(
        verdict,
        verdict,
        requestRows(manifestPath, attempts, { reason: `response lacks ${missing.join(", ")}` }),
      );
    }
    const origin = answer.stale ? await originBehindStaleCopy(base, manifestPath) : undefined;
    if (origin?.verdict === "down") {
      const verdict = `stale CDN copy, origin ${origin.summary}`;
      log.debug(
        { step: "manifest", status, origin: origin.summary },
        "origin behind stale CDN copy down → DOWN",
      );
      return manifestDown(verdict, `manifest ${verdict}`, [
        ...requestRows(manifestPath, attempts, { note: STALE_COPY_NOTE }),
        ...origin.rows,
      ]);
    }
    live = data as Manifest;
    manifestAttempts = attempts;
    const cors = corsAnnotation(manifestPath, answer.allowOrigin);
    if (cors) perResource.push(cors);
    manifestDetails = requestRows(manifestPath, attempts, { note: origin?.note });
    if (override?.testConfig) {
      manifestDetails.push({ label: "Note", value: "probed with a public test config" });
    }
  } catch (e) {
    manifestRateLimitedSince.delete(addon.uuid);
    log.debug({ step: "manifest", err: errMsg(e) }, "manifest fetch threw → DOWN");
    const { summary, reason } = describeRequestError(e);
    return summary === "timed out"
      ? failed(summary, reason, attemptsOf(e))
      : unreachable(reason, attemptsOf(e));
  }

  const norm = normalizeResources(live);
  const catalogs = Array.isArray(live.catalogs) ? live.catalogs : [];
  log.debug(
    { step: "manifest", resources: norm.map((r) => r.name), catalogs: catalogs.length },
    "manifest reachable (liveness floor passed)",
  );

  const livenessOnly = (reason: string): ProbeResult => {
    log.debug({ step: "verdict", mode: "liveness-only", reason }, `liveness-only UP: ${reason}`);
    return result(true, `manifest reachable · content not deep-checked (${reason})`, start, {
      live: true,
      manifestDetails,
      mode: "liveness-only",
      skipReason: reason,
      perResource,
    });
  };

  const needsConfiguration = (reason: string): ProbeResult => {
    log.debug({ step: "verdict", mode: "needs-config", reason }, `needs configuration: ${reason}`);
    return result(true, `manifest reachable · needs configuration (${reason})`, start, {
      live: true,
      manifestDetails,
      mode: "needs-config",
      configReason: reason,
      perResource,
    });
  };

  // Step 2: Discovery / early needs-config.
  if (override?.livenessOnly) return livenessOnly(override.livenessOnly);
  if (override?.needsConfig) return needsConfiguration(override.needsConfig);
  const declared = override?.testConfig
    ? undefined
    : declaredConfigRequirement(live, addon.baseUrl);
  if (declared && flagsConfigurationRequired(live)) return needsConfiguration(declared);

  const streamRes = norm.find((r) => r.name === "stream");
  const metaRes = norm.find((r) => r.name === "meta");
  const subtitlesRes = norm.find((r) => r.name === "subtitles");
  const addonCatalogs = Array.isArray(live.addonCatalogs)
    ? live.addonCatalogs.filter((c) => typeof c?.type === "string" && typeof c.id === "string")
    : [];
  // Stremio reads catalogs from `manifest.catalogs` alone, whether or not `resources` lists `catalog`.
  const plans = catalogPlans(catalogs);

  // Primary content resource: stream > catalog > meta > addon_catalog > subtitles.
  let primary: "stream" | "catalog" | "meta" | "addon_catalog" | "subtitles" | null = streamRes
    ? "stream"
    : catalogs.length > 0
      ? "catalog"
      : metaRes
        ? "meta"
        : addonCatalogs.length > 0
          ? "addon_catalog"
          : subtitlesRes
            ? "subtitles"
            : null;

  if (!primary) return livenessOnly("no testable resource");
  log.debug({ step: "discovery", primary, catalogs: plans.length }, `primary resource: ${primary}`);

  const curated: Candidate[] = (override?.testIds ?? []).map((t) => ({
    ...t,
    source: "curated",
    origin: "curated",
  }));
  const streamPrefixes = streamRes ? effectivePrefixes(streamRes) : [];
  // No external source can supply IDs in the addon's own ID space, so a failing catalog leaves nothing a user could play either.
  const ownCatalogsOnly =
    curated.length === 0 && streamPrefixes.length > 0 && !hasSourceFor(streamPrefixes);
  const metaOptions = primary === "meta" ? deciding(hasValidMeta) : {};
  const metaOnce = once(metaPath, (type: string, id: string) =>
    fetchMeta(base, type, id, metaOptions),
  );
  const catalogOptions = !streamRes || ownCatalogsOnly ? deciding(hasRealMeta) : {};
  const catalogOnce: CatalogFetcher = once(
    (_plan: CatalogPlan, path: string) => path,
    (plan, path) => fetchCatalog(base, plan.catalog, path, catalogOptions),
  );

  if (declared) {
    // Without the configurationRequired flag Stremio installs the addon unconfigured, so its catalogs are what that user browses.
    // When they are the only ID source and dead, a configured user has nothing to play either.
    const walk: CatalogAttempt[] = [];
    if (streamRes && ownCatalogsOnly) {
      for await (const _ of catalogItems(catalogOnce, plans, walk)) break;
    }
    const dead = walk.length > 0 && walk.every((a) => a.kind === "failed" || a.kind === "empty");
    if (!dead) return needsConfiguration(declared);
    const w = judgeCatalogWalk(walk);
    perResource.push({
      resource: "catalog",
      ok: false,
      summary: w.summary,
      details: [...w.details, OWN_CATALOGS_ONLY_NOTE],
    });
    const answers = walk.map((a) => a.answer);
    if (await unconfiguredReason(live, answers, manifestAttempts, base)) {
      return needsConfiguration(declared);
    }
    log.debug({ step: "verdict", mode: "content", declared }, "content DOWN: own catalogs dead");
    return result(
      false,
      `manifest up · ${perResource.map((r) => `${r.resource}: ${r.summary}`).join(" · ")}`,
      start,
      { live: true, manifestDetails, mode: "content", primary: "catalog", perResource },
      "catalog",
    );
  }

  // Step 3: Source test IDs and check the primary resource with them.
  let attempts: CatalogAttempt[] = [];
  let walks: CatalogWalk[] = [];
  const tried: StreamTarget[] = [];
  let streamOutcome: StreamVerdict | undefined;
  let streamCounts: ProbeResult["detail"]["streamCounts"];
  let streamAnswers: Array<ContentAnswer | undefined> = [];
  let metaAnswer: ContentAnswer | undefined;
  let streamDeciding: Timing[] = [];
  let metaDeciding: Timing[] = [];
  let subtitleAnswers: Array<ContentAnswer | undefined> = [];
  let subtitleDeciding: Timing[] = [];

  if (streamRes) {
    const advertised = advertisedStreamProbeTypes(streamRes.types);
    const otherStreamTypes = streamRes.types.filter((t) => !isTargetedStreamProbeType(t));
    let borrowed: Promise<TestContent[]> | undefined;
    let negative: Promise<Templated | undefined> | undefined;
    let negativePage: Promise<LinkPage | undefined> | undefined;
    const ctx: ProbeContext = {
      uuid: addon.uuid,
      base,
      log,
      streamRes,
      metaRes,
      configurable: live.behaviorHints?.configurable === true,
      sameStreamsForEveryTitle: override?.sameStreamsForEveryTitle !== undefined,
      classify: { baseUrl: base, privateHosts: override?.privateNetworkStreams !== undefined },
      catalog: catalogOnce,
      meta: metaOnce,
      borrowed: () =>
        (borrowed ??= candidatesFor(streamRes).catch((e: unknown) => {
          log.debug({ step: "testid", err: errMsg(e) }, "ID source lookup failed");
          return [];
        })),
      requested: new Set(),
      unanswered: 0,
      streamTimedOut: false,
      rateLimited: false,
      negativeControl: (f) => (negative ??= askNegativeControl(ctx, f)),
      negativeLinkPage: (t) =>
        (negativePage ??=
          t.link && !isProtectedUrl(t.link, base)
            ? followLink(t.link)
            : Promise.resolve(undefined)),
    };

    const declares = (type: string) => plans.some((plan) => sameType(plan.catalog.type, type));
    const streamTypesCataloged = streamRes.types.some(declares);
    /**
     * Titles from the catalogs typed as one of `types`, whatever type each title has.
     * When no catalog is typed as any stream type (`porn` catalogs holding `movie` titles), every catalog is searched for titles of `types` themselves.
     */
    const ownTitles = (types: readonly string[], attempts: CatalogAttempt[]) => {
      const typed = plans.filter((plan) => types.some((t) => sameType(plan.catalog.type, t)));
      if (typed.length > 0) return catalogItems(catalogOnce, typed, attempts);
      if (streamTypesCataloged) return sequence<Candidate>();
      return catalogItems(catalogOnce, plans, attempts, (type) => types.includes(type));
    };
    const remembered = (p: TypeProbe) =>
      (async function* (): AsyncGenerator<Candidate> {
        if (ownCatalogsOnly || p.ownTypes.size > 0) return;
        const c = rememberedTargets.get(probeKey(addon.uuid, p));
        if (c) yield { ...c, source: "own catalog, earlier cycle" };
      })();
    const borrowedOf = (accepts: (c: TestContent) => boolean) =>
      (async function* (): AsyncGenerator<Candidate> {
        for (const c of await ctx.borrowed()) {
          if (accepts(c)) yield { ...c, origin: "borrowed" as const };
        }
      })();

    // The addon's own titles first, one probe per advertised movie/series type.
    const targeted = advertised.map((type) => typeProbe(type));
    await mapLimit(targeted, TYPES_IN_FLIGHT, (p) =>
      tryCandidates(
        ctx,
        p,
        sequence(
          curated.filter((c) => c.type === p.type),
          ownTitles([p.type!], p.catalogAttempts),
        ),
      ),
    );

    // Then borrowed titles, and the addon's other stream types when its movie/series side has no titles of its own.
    const ownTypes = new Set(targeted.flatMap((p) => [...p.ownTypes]));
    const ownTargeted = [...ownTypes].some(isTargetedStreamProbeType);
    const others = ownTargeted
      ? []
      : otherTypeGroups(otherStreamTypes, declares).map((types) => typeProbe(undefined, types));
    const borrowFor = (p: TypeProbe) => {
      // Catalogs listing only series show a movie it advertises isn't what it carries (or the other way round).
      if (!declares(p.type!) && !ownTypes.has(p.type!) && ownTargeted) {
        p.notCataloged = true;
        return sequence<Candidate>();
      }
      return sequence(
        remembered(p),
        borrowedOf((c) => c.type === p.type),
      );
    };
    const pending = [
      ...targeted.filter((p) => !p.settled && p.fetches.length < MAX_STREAM_REQUESTS_PER_TYPE),
      ...others,
    ];
    await mapLimit(pending, TYPES_IN_FLIGHT, (p) =>
      tryCandidates(
        ctx,
        p,
        p.type
          ? borrowFor(p)
          : sequence(
              curated.filter((c) => p.otherTypes.includes(c.type)),
              ownTitles(p.otherTypes, p.catalogAttempts),
              remembered(p),
              borrowedOf((c) => p.otherTypes.includes(c.type)),
            ),
      ),
    );

    const probes = [...targeted, ...others];
    attempts = uniqueBy(
      probes.flatMap((p) => p.catalogAttempts),
      (a) => a.path,
    );
    // A catalog request shared by several probes shows once, under the first probe that made it.
    const shown = new Set<string>();
    walks = probes.flatMap((p) => {
      const own = p.catalogAttempts.filter((a) => !shown.has(a.path));
      own.forEach((a) => shown.add(a.path));
      return own.length > 0 ? [judgeCatalogWalk(own)] : [];
    });
    if (walks.length > 0) {
      const labelled = walks.length > 1 || targeted.some((p) => p.catalogAttempts.length > 0);
      perResource.push({
        resource: "catalog",
        ok: walks.every((w) => w.ok),
        summary: walks.map((w) => (labelled ? `${w.label} ${w.summary}` : w.summary)).join(" · "),
        details: walks.flatMap((w) => w.details),
      });
    }

    const fetches = probes.flatMap((p) => p.fetches);
    log.debug(
      {
        step: "testid",
        tried: fetches.map((f) => `${f.target.type}:${f.id} (${f.target.source ?? "?"})`),
      },
      fetches.length > 0 ? "stream test IDs tried" : "no stream test ID",
    );

    // Every catalog item was a notice and nothing else supplied a test ID: the notice is the addon's answer.
    const catalogNotice = strongestPlaceholder(attempts.flatMap((a) => a.notice ?? []));
    const anyItem = attempts.some((a) => a.kind === "items");
    if (catalogNotice && fetches.length === 0 && !anyItem) {
      if (catalogNotice.placeholder === "needs-config")
        return needsConfiguration(catalogNotice.label);
      if (catalogNotice.placeholder === "error") {
        log.debug(
          { step: "verdict", mode: "content", notice: catalogNotice.label },
          "content DOWN: catalog holds only an error notice",
        );
        return result(
          false,
          `manifest up · catalog: ${perResource.find((r) => r.resource === "catalog")?.summary}`,
          start,
          { live: true, manifestDetails, mode: "content", primary: "catalog", perResource },
          "catalog",
        );
      }
    }

    if (fetches.length === 0) {
      const catalogsFailed =
        attempts.length > 0 && attempts.every((a) => a.kind === "failed" || a.kind === "empty");
      const skips = new Set(probes.flatMap((p) => [...p.skips]));
      // Its titles play through the user's other addons, so the catalogs a user browses are what the addon does.
      const handsTitlesOn =
        ownCatalogsOnly && skips.has("out-of-scope") && attempts.some((a) => a.kind === "items");
      if (handsTitlesOn) {
        primary = "catalog";
        perResource.push({
          resource: "stream",
          ok: true,
          summary: "no ID in stream scope",
          details: [
            ...probes.flatMap((p) => p.notes),
            {
              label: "Note",
              value: "no own title is in the stream resource's scope; judged on its catalogs",
            },
          ],
        });
        log.debug(
          { step: "catalog" },
          "own titles all outside the stream scope: judged on catalogs",
        );
      } else if (!(ownCatalogsOnly && catalogsFailed)) {
        return livenessOnly(
          skips.has("no-episode")
            ? "no episode ID for the addon's titles"
            : skips.has("out-of-scope")
              ? "no test ID in the stream resource's scope"
              : "no test ID source for stream prefixes",
        );
      } else {
        // The addon's own catalogs are its only ID source, and they are what a user browses: their failure is the addon's.
        primary = "catalog";
        perResource.find((r) => r.resource === "catalog")!.details.push(OWN_CATALOGS_ONLY_NOTE);
        log.debug({ step: "catalog" }, "own catalogs, the only ID source, all failed");
      }
    } else {
      const checks = judgeStreamFetches(fetches, ctx.configurable, ctx.sameStreamsForEveryTitle);
      const checkOf = new Map(fetches.map((f, i) => [f, checks[i]]));
      streamAnswers = fetches.map((f) => f.answer);
      tried.push(
        ...[...checks]
          .sort((a, b) => OUTCOME_RANK[b.outcome] - OUTCOME_RANK[a.outcome])
          .map((c) => c.target),
      );
      const checkedTypes = new Set(checks.map((c) => c.target.type));
      const targetedMode = targeted.some((p) => p.fetches.length > 0);
      const rows = probes.flatMap((p): StreamRow[] => {
        if (p.fetches.length > 0) return [typeProbeRow(p, checkOf)];
        if (p.type && targetedMode && !checkedTypes.has(p.type)) {
          return [missingTypeRow(p, ctx.rateLimited)];
        }
        return [];
      });

      streamCounts = {
        total: checks.reduce((sum, check) => sum + check.total, 0),
        playable: checks.reduce((sum, check) => sum + check.playable, 0),
        links: checks.reduce((sum, check) => sum + check.links, 0),
      };
      streamOutcome = streamVerdict(checks);
      // Catalogs announcing the addon needs configuration explain why borrowed titles got nothing either.
      if (
        streamOutcome.kind === "down" &&
        catalogNotice &&
        catalogNotice.placeholder !== "no-content"
      ) {
        streamOutcome = { kind: catalogNotice.placeholder, reason: catalogNotice.label };
      }
      const streamDetails = rows.flatMap((row) => row.details);
      streamDeciding = rows.flatMap((row) => row.deciding ?? []);
      const templatedLinks = fetches.some(
        (f, i) => checks[i].outcome === "links" && f.verification?.templated?.links,
      );
      if (streamOutcome.kind === "links") {
        streamDetails.push({
          label: "Note",
          value: templatedLinks
            ? "link addon: templated links (not content-checked)"
            : "link addon: links only, not content-checked",
        });
      }
      const optional = optionalStreamsReason(live, addon.categories, override);
      if (streamOutcome.kind === "down" && optional && isAuxiliaryStream(checks, walks)) {
        primary = "catalog";
        streamDetails.push({
          label: "Note",
          value: `no streams for the addon's own catalog titles (${optional}); judged on its catalogs`,
        });
      }
      perResource.push({
        resource: "stream",
        ok: streamOutcome.kind === "content" || streamOutcome.kind === "links",
        summary:
          rows.map((row) => `${row.label} ${row.summary}`).join(" · ") +
          (streamOutcome.kind === "links" && templatedLinks ? " · templated links" : ""),
        details: streamDetails,
      });
      if (streamOutcome.kind === "rate-limited") return livenessOnly("rate limited");
    }
  } else if (plans.length > 0) {
    const walk: CatalogAttempt[] = [];
    for await (const item of catalogItems(catalogOnce, plans, walk)) {
      log.debug(
        { step: "testid", source: "catalog", type: item.type, id: item.id },
        "catalog item",
      );
      break;
    }
    attempts = walk;
    const w = judgeCatalogWalk(walk);
    walks = [w];
    perResource.push({
      resource: "catalog",
      ok: w.ok,
      summary: w.summary,
      details: w.details,
    });
    const catalogNotice = strongestPlaceholder(walk.flatMap((a) => a.notice ?? []));
    if (catalogNotice && !w.content && curated.length === 0) {
      if (catalogNotice.placeholder === "needs-config")
        return needsConfiguration(catalogNotice.label);
      if (catalogNotice.placeholder === "error") {
        return result(
          false,
          `manifest up · catalog: ${w.summary}`,
          start,
          { live: true, manifestDetails, mode: "content", primary: "catalog", perResource },
          "catalog",
        );
      }
    }
  } else if (primary === "subtitles") {
    const check = await checkSubtitles(
      base,
      subtitleTargets(subtitlesRes!, override?.testIds ?? [], log),
      {
        maxTitles: MAX_SUBTITLE_TITLES,
        sniff: true,
        retry: true,
        onDemand: override?.translatesSubtitles !== undefined || translatesSubtitles(live),
        log,
      },
    );
    if (check) {
      perResource.push(check.result);
      subtitleAnswers = check.answers;
      subtitleDeciding = check.deciding ? [check.deciding] : [];
      if (check.verdict.kind === "needs-config") return needsConfiguration(check.verdict.reason);
    }
  }

  const ownItems = attempts.flatMap((a) => a.items);

  // meta resource: only for titles it claims; a borrowed IMDb ID is Cinemeta's to describe.
  if (metaRes) {
    const pool = uniqueBy(
      [
        ...tried.filter((t) => !(t.origin === "borrowed" && IMDB_ID.test(t.id))),
        ...ownItems,
        ...curated,
      ],
      (c) => `${c.type}/${c.id}`,
    );
    const test = pool.find((c) => resourceAccepts(metaRes, c.type, c.id));
    if (test) {
      const f = await metaOnce(test.type, test.id);
      const testId = describeTestId(test.id, test.source);
      if (f.answer) {
        const answer = f.answer;
        metaAnswer = answer;
        const { status, data, parseError, attempts: routes } = answer;
        const unparsed = isOkStatus(status) ? parseError : undefined;
        const defect = !isOkStatus(status)
          ? describeStatus(answer)
          : unparsed
            ? describeParseError(unparsed)
            : metaBodyDefect(data);
        const meta = validMeta(f);
        const flaws = defect || !meta ? [] : metaFlaws(meta, test.type, test.id);
        // A flawed meta Stremio can still show is a problem worth naming, never one that decides the verdict.
        const ok = !defect && (flaws.length === 0 || primary === "meta");
        const flawed = flaws.map((x) => x.summary).join(", ");
        perResource.push({
          resource: "meta",
          ok,
          summary: defect
            ? defect.summary
            : flaws.length === 0
              ? "valid"
              : ok
                ? `valid · ${flawed}`
                : flawed,
          details: [
            ...requestRows(f.path, routes, {
              testId,
              reason: defect?.reason,
              parseError: unparsed,
              note: softBlockNote(answer),
            }),
            ...flaws.map((x) => ({ label: "Reason", value: x.reason })),
          ],
        });
        metaDeciding = [{ path: f.path, ms: answerTime(answer) }];
        log.debug(
          { step: "meta", ok, status, type: test.type, id: test.id },
          `meta check ${ok ? "ok" : "fail"}`,
        );
      } else {
        const { summary, reason } = f.failure ?? { summary: "unreachable", reason: undefined };
        perResource.push({
          resource: "meta",
          ok: false,
          summary,
          details: requestRows(f.path, f.attempts, { testId, reason }),
        });
        log.debug({ step: "meta", ok: false, err: reason }, "meta fetch threw");
      }
    } else if (pool.length > 0 && primary !== "meta") {
      perResource.push({
        resource: "meta",
        ok: true,
        summary: "no test ID in scope",
        details: [
          {
            label: "Skipped",
            value: `no test ID in the meta resource's scope (${scopeText(metaRes)})`,
          },
        ],
      });
      log.debug({ step: "meta" }, "skipped meta check: no test ID in its scope");
    }
  }

  let addonCatalogAnswer: ContentAnswer | undefined;
  let addonCatalogDeciding: Timing[] = [];
  if (addonCatalogs.length > 0) {
    const checked = await checkAddonCatalog(base, addonCatalogs[0], primary === "addon_catalog");
    perResource.push(checked.result);
    addonCatalogAnswer = checked.answer;
    addonCatalogDeciding = checked.deciding ? [checked.deciding] : [];
    log.debug({ step: "addon_catalog", ok: checked.result.ok }, "addon catalog check");
  }

  // Secondary resources: shape-only, annotate, never flip DOWN.
  if (subtitlesRes && primary !== "subtitles") {
    const pool = [
      ...tried.map((t) => ({ type: t.type, id: t.streamId, source: t.source })),
      ...ownItems,
      ...curated,
    ];
    const test = pool.find((c) => resourceAccepts(subtitlesRes, c.type, c.id));
    if (test) {
      const check = await checkSubtitles(
        base,
        [{ type: test.type, id: test.id, source: test.source }],
        { maxTitles: 1, sniff: false, retry: false, onDemand: false, log },
      );
      if (check) perResource.push(check.result);
    }
  }

  if (streamOutcome?.kind === "needs-config") return needsConfiguration(streamOutcome.reason);

  const coverage = catalogCoverage(await coverCatalogs(catalogOnce, plans, attempts));
  if (coverage) {
    const after = perResource.findIndex((r) => r.resource === "catalog") + 1;
    perResource.splice(after > 0 ? after : perResource.length, 0, coverage);
  }

  // Step 5: Verdict from the primary resource.
  const primaryResult = perResource.find((r) => r.resource === primary);
  if (primaryResult?.ok) {
    markSlow(
      primaryResult,
      primary === "stream"
        ? streamDeciding
        : primary === "catalog"
          ? walks.flatMap((w) => w.deciding ?? [])
          : primary === "meta"
            ? metaDeciding
            : primary === "subtitles"
              ? subtitleDeciding
              : addonCatalogDeciding,
    );
  }
  const okResources = perResource.filter((r) => r.ok);
  const message =
    okResources.length > 0
      ? okResources.map((r) => `${r.resource}: ${r.summary}`).join(" · ")
      : "manifest reachable";

  if (primaryResult?.ok) {
    log.debug(
      { step: "verdict", mode: "content", primary, streamCounts },
      `content UP: primary resource ${primary} passed`,
    );
    return result(true, message, start, {
      live: true,
      manifestDetails,
      mode: "content",
      primary,
      perResource,
      streamCounts,
    });
  }

  if (!primaryResult) {
    // Nothing could be asked of the primary resource, which says nothing about whether it works.
    return livenessOnly(
      primary === "catalog" ? "no testable catalog" : `no test ID for ${primary}`,
    );
  }

  const primaryAnswers =
    primary === "stream"
      ? streamAnswers
      : primary === "catalog"
        ? attempts.map((a) => a.answer)
        : primary === "meta"
          ? [metaAnswer]
          : primary === "subtitles"
            ? subtitleAnswers
            : [addonCatalogAnswer];
  const unconfigured = await unconfiguredReason(live, primaryAnswers, manifestAttempts, base);
  if (unconfigured) return needsConfiguration(unconfigured);

  // Manifest up but primary content failed.
  // The log message carries the full per-resource breakdown, not just the primary, so a DOWN is explainable from the logs alone.
  const breakdown = perResource.map((r) => `${r.resource}: ${r.summary}`).join(" · ");
  const downMsg = `manifest up · ${breakdown}`;
  log.debug(
    { step: "verdict", mode: "content", primary, streamCounts },
    `content DOWN: primary resource ${primary} failed`,
  );
  return result(
    false,
    downMsg,
    start,
    {
      live: true,
      manifestDetails,
      mode: "content",
      primary,
      perResource,
      streamCounts,
    },
    primary,
  );
}
