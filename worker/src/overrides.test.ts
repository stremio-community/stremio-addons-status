import { describe, expect, it } from "vitest";
import { OVERRIDES, overrideFor, probeBaseUrl } from "./overrides.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("OVERRIDES", () => {
  it("holds only well-formed entries", () => {
    for (const [uuid, o] of Object.entries(OVERRIDES)) {
      expect(uuid).toMatch(UUID);
      expect(o.name, uuid).not.toBe("");
      expect(o.testConfig ?? "", uuid).not.toMatch(/^\/|\/$|manifest\.json/);
      expect(o.needsConfig ?? "x", uuid).not.toBe("");
      expect(o.livenessOnly ?? "x", uuid).not.toBe("");
      expect(
        o.testConfig ??
          o.needsConfig ??
          o.livenessOnly ??
          o.testIds ??
          o.sameStreamsForEveryTitle ??
          o.translatesSubtitles ??
          o.privateNetworkStreams ??
          o.streamsOptional,
        uuid,
      ).toBeDefined();
      for (const t of o.testIds ?? []) expect(t.id, uuid).not.toBe("");
    }
  });
});

describe("needsConfig pins", () => {
  it("pins Watchario, whose streams come only from the user's account", () => {
    expect(overrideFor("673ec48b-7b98-4039-a87f-28223f598928")?.needsConfig).toMatch(
      /Watchario account/,
    );
  });

  it("pins Pina Preload, which answers nothing without the user's debrid key", () => {
    expect(overrideFor("a0b1a7cf-5cbf-45be-bd9c-175ee0497897")?.needsConfig).toMatch(/debrid/);
  });

  it("pins TOP Posters Addon Wrapper, whose listed install wraps no addons", () => {
    expect(overrideFor("953cc0f0-6d7e-4141-bd3c-0a32f48571c8")?.needsConfig).toMatch(
      /wraps no addons/,
    );
  });

  it("pins Nebula Sports, whose shared manifest ended in favour of free private ones", () => {
    expect(overrideFor("f7040460-5276-4f38-98f3-0e590b8c0f21")?.needsConfig).toMatch(
      /free private manifest/,
    );
  });
});

describe("livenessOnly pins", () => {
  it("pins Nuvibox, whose MovieBox streams are blocked from our server's region", () => {
    expect(overrideFor("133b0e8c-e15f-468b-99b1-2afa401402b0")?.livenessOnly).toMatch(/MovieBox/);
  });
});

describe("testIds", () => {
  it.each([
    ["40th PROJECT", "74cfec2c-fc0c-4d24-89cd-b60985a9d99c"],
    ["SelectaVision", "8e0cc578-49c1-4f20-9770-439143a716b8"],
  ])("names Dragon Ball for %s by the IMDb ID whose Cinemeta episodes start at S1E1", (_, uuid) => {
    const ids = overrideFor(uuid)?.testIds?.map((t) => t.id);
    expect(ids).toContain("tt0280249");
    expect(ids).not.toContain("tt0088509");
  });

  it("names anime of each type Nika streams, since it answers live-action titles with an anime-only notice", () => {
    const ids = overrideFor("3d425d49-af66-4991-bef2-d369c1a5862a")?.testIds;
    expect(ids).toContainEqual({ type: "movie", id: "tt0245429" });
    expect(ids).toContainEqual({ type: "series", id: "tt2560140" });
  });

  it("names object shows for Object Shows, whose manifest has no catalog or prefix to tell its topic", () => {
    expect(overrideFor("a4927330-fdea-44ea-98ba-8d3962ad211d")?.testIds).toContainEqual({
      type: "series",
      id: "tt5747554",
    });
  });
});

describe("probeBaseUrl", () => {
  it("appends an addon's test config to its base URL", () => {
    expect(
      probeBaseUrl({ uuid: "730c1070-9dcf-4887-8393-922ddf078191", baseUrl: "https://subs.test" }),
    ).toBe("https://subs.test/english");
  });

  it("leaves other base URLs alone", () => {
    expect(probeBaseUrl({ uuid: "u", baseUrl: "https://addon.test" })).toBe("https://addon.test");
  });
});
