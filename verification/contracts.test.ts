import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import ts from "typescript";
import fc from "fast-check";
import {
  validateConfig,
  collapseVisits,
  dateBounds,
  buildQuery,
  queryKey,
  resolveVisits,
} from "../scripts/config.ts";
import type { Visit, Cache } from "../scripts/config.ts";
import { expression } from "@maplibre/maplibre-gl-style-spec";
import { bands } from "../src/map/expressions.ts";
import { mergeThemes } from "../scripts/themes.ts";
import { globeRadius, starOpacity, starTile, starfield } from "../src/map/sky.ts";
import type { ExpressionSpecification } from "maplibre-gl";
import { BoundaryRepository } from "../scripts/boundaries.ts";
import { geocodeConfig } from "../scripts/geocode.ts";
import { payloadViolations } from "./payload.ts";
const good: Visit = {
  id: "berlin",
  label: "Berlin",
  country: "DE",
  city: "Berlin",
  coordinates: [13.405, 52.52],
};
it("accepts Natural Earth Kosovo territory identity", () =>
  expect(
    validateConfig({
      visits: [{ id: "kosovo", label: "Kosovo", country: "XK" }],
    }).visits[0].country,
  ).toBe("XK"));
it("uses an address's region to disambiguate city publication", () => {
  const visit: Visit = {
    id: "landmark",
    label: "Landmark",
    country: "DE",
    address: "Public landmark",
  };
  const city = { country: "DE", city: "Berlin" };
  const cache: Cache = {
    [queryKey(buildQuery(visit, "address"))]: {
      kind: "address",
      country: "DE",
      region: "DE-BE",
      city: "Berlin",
      coordinates: [13.3777, 52.5163],
    },
    [queryKey(buildQuery(city, "city"))]: {
      kind: "city",
      country: "DE",
      region: "DE-BY",
      city: "Berlin",
      coordinates: [11.582, 48.135],
    },
    [queryKey(buildQuery({ ...city, region: "DE-BE" }, "city"))]: {
      kind: "city",
      country: "DE",
      region: "DE-BE",
      city: "Berlin",
      coordinates: [13.405, 52.52],
    },
  };
  const resolved = resolveVisits({ visits: [visit] }, cache)[0];
  expect(resolved.coordinates).toEqual([13.405, 52.52]);
  expect(resolved.region).toBeUndefined();
});
describe("generated visit identities", () => {
  it("keeps Unicode places and repeated visits distinct across unrelated reorderings", () => {
    const first = { country: "SE", city: "Ödsmål", date: "2025-06-18" };
    const plain = { ...first, city: "Odsmal" };
    const tokyo = { country: "JP", city: "東京", date: "2025-06-18" };
    const osaka = { ...tokyo, city: "大阪" };
    const later = { ...first, date: "2026-06-18" };
    const original = validateConfig({
      visits: [first, plain, tokyo, first, osaka, later],
    }).visits;
    const reordered = validateConfig({
      visits: [
        { country: "FR", city: "Paris", date: "2026-01-01" },
        later,
        osaka,
        first,
        tokyo,
        plain,
        first,
      ],
    }).visits;
    expect(new Set(original.map((visit) => visit.id)).size).toBe(6);
    expect(reordered.slice(1).map((visit) => visit.id).sort()).toEqual(
      original.map((visit) => visit.id).sort(),
    );
    for (const visit of original) {
      expect(visit.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(visit.label).toBe(visit.city);
    }
  });
  it("does not collide with an explicit identity override", () => {
    const city = { country: "DE", city: "Berlin", date: "2024-04-25" };
    const generated = validateConfig({ visits: [city] }).visits[0].id;
    const config = validateConfig({
      visits: [city, { country: "FR", city: "Paris", id: generated }],
    });
    expect(config.visits[0].id).not.toBe(config.visits[1].id);
    expect(config.visits[1].id).toBe(generated);
  });
});
it("keeps cache administrative provenance out of geographic boundary matching", () => {
  const config = validateConfig({
    visits: [{ country: "GR", city: "Kalamos", date: "2025-04-27" }],
  });
  const visit = config.visits[0];
  const cache: Cache = {
    [queryKey(buildQuery(visit, "city"))]: {
      kind: "city",
      country: "GR",
      region: "GR-A2",
      city: "Kalamos",
      coordinates: [23.86, 38.28],
    },
  };
  const resolved = resolveVisits(config, cache)[0];
  expect(resolved.coordinates).toEqual([23.86, 38.28]);
  expect(resolved.region).toBeUndefined();
});
describe("settlement geocoding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const village = {
    lat: "53.4342967",
    lon: "9.4633076",
    importance: 0.2,
    name: "Hollenbeck",
    addresstype: "village",
    display_name: "Hollenbeck, Harsefeld, Germany",
    address: {
      country_code: "de",
      village: "Hollenbeck",
      town: "Harsefeld",
      "ISO3166-2-lvl4": "DE-NI",
    },
  };
  function respond(candidates: unknown[]) {
    vi.stubEnv("NOMINATIM_CONTACT", "https://example.com/contact");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(candidates)),
    );
  }
  it("resolves the requested village rather than its containing town", async () => {
    respond([village]);
    const config = validateConfig({
      visits: [{ country: "DE", city: "Hollenbeck", date: "2025-05-24" }],
    });
    const cache = await geocodeConfig(config, {});
    const entry = cache[queryKey(buildQuery(config.visits[0], "city"))];
    expect(entry.city).toBe("Hollenbeck");
    expect(entry.coordinates).toEqual([9.4633076, 53.4342967]);
  });
  it("accepts an upstream short name without country-specific aliases", async () => {
    respond([
      {
        ...village,
        name: "Lübbenau/Spreewald",
        addresstype: "town",
        display_name: "Lübbenau/Spreewald, Germany",
        address: { country_code: "de", town: "Lübbenau/Spreewald" },
        namedetails: { short_name: "Lübbenau" },
      },
    ]);
    const config = validateConfig({
      visits: [{ country: "DE", city: "Lübbenau" }],
    });
    const cache = await geocodeConfig(config, {});
    expect(resolveVisits(config, cache)[0].city).toBe("Lübbenau");
  });
  it("accepts an alternative name from a boundary's linked place node", async () => {
    respond([
      {
        ...village,
        name: "Ahlbeck",
        display_name: "Ahlbeck, Heringsdorf, Germany",
        address: { country_code: "de", village: "Ahlbeck" },
        namedetails: {
          name: "Ahlbeck",
          alt_name: "Seeheilbad Ahlbeck",
          _place_alt_name: "Seebad Ahlbeck;Ostseeheilbad Ahlbeck",
        },
      },
    ]);
    const config = validateConfig({
      visits: [{ country: "DE", city: "Seebad Ahlbeck" }],
    });
    const cache = await geocodeConfig(config, {});
    expect(resolveVisits(config, cache)[0].city).toBe("Seebad Ahlbeck");
  });
  it("rejects a containing municipality instead of silently moving the visit", async () => {
    respond([{ ...village, name: "Harsefeld", addresstype: "town" }]);
    const config = validateConfig({
      visits: [{ country: "DE", city: "Hollenbeck" }],
    });
    await expect(geocodeConfig(config, {})).rejects.toThrow(
      /no settlement with the requested name/,
    );
  });
  it("rejects distinct same-named settlements even with a large importance gap", async () => {
    respond([
      village,
      {
        ...village,
        importance: 0.9,
        lat: "54",
        lon: "10",
        display_name: "Hollenbeck, Another municipality, Germany",
      },
    ]);
    const config = validateConfig({
      visits: [{ country: "DE", city: "Hollenbeck" }],
    });
    await expect(geocodeConfig(config, {})).rejects.toThrow(
      /multiple settlements match the requested name/,
    );
  });
});
describe("adding visits", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "atlas-add-"));
    await writeFile(join(folder, "visits.ts"), source);
    await writeFile(join(folder, "geocache.json"), "{}\n");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(folder, { recursive: true, force: true });
  });
  const source = "const config = {\n  visits: [\n  ],\n};\nexport default config;\n";
  const visits = ["Kalamos", "Nowhere"].map((city) => ({ country: "GR", city, date: "2025-04-27" }));
  const add = async (added: typeof visits, geocode = true) => {
    const { commitVisits } = await import("../scripts/add.ts");
    const files = { config: join(folder, "visits.ts"), cache: join(folder, "geocache.json"), authored: { visits: [] } };
    await commitVisits(added, { dryRun: false, geocode }, files);
  };
  const authored = () => readFile(join(folder, "visits.ts"), "utf8");
  const cachedCities = async () =>
    Object.values(JSON.parse(await readFile(join(folder, "geocache.json"), "utf8")) as Cache).map((entry) => entry.city);
  /** Knows Kalamos and nothing else, unless told where else it lies. */
  const nominatim = (region = "GR-I") =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const known = new URL(String(url)).searchParams.get("q") === "Kalamos";
      const village = {
        lat: "38.28",
        lon: "23.86",
        name: "Kalamos",
        addresstype: "village",
        display_name: "Kalamos, Greece",
        address: { country_code: "gr", village: "Kalamos", "ISO3166-2-lvl4": region },
      };
      return new Response(JSON.stringify(known ? [village] : []));
    });
  it("changes nothing without a contact", async () => {
    vi.stubEnv("NOMINATIM_CONTACT", "");
    const fetched = nominatim();
    await expect(add(visits)).rejects.toThrow(/Set NOMINATIM_CONTACT[^]*Nothing was added/);
    expect(fetched).not.toHaveBeenCalled();
    expect(await authored()).toBe(source);
    expect(await cachedCities()).toEqual([]);
  });
  it("keeps the places found before a failure and asks for them only once", async () => {
    vi.stubEnv("NOMINATIM_CONTACT", "https://example.com/contact");
    const fetched = nominatim();
    await expect(add(visits)).rejects.toThrow(/no settlement with the requested name/);
    expect(await authored()).toBe(source);
    expect(await cachedCities()).toEqual(["Kalamos"]);
    expect((await readdir(folder)).sort()).toEqual(["geocache.json", "visits.ts"]);
    await add(visits.slice(0, 1));
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(await authored()).toContain('city: "Kalamos"');
  });
  it("does not save a result that the build would refuse", async () => {
    vi.stubEnv("NOMINATIM_CONTACT", "https://example.com/contact");
    nominatim("TR-35");
    await expect(add(visits.slice(0, 1))).rejects.toThrow(/lies in TR-35, outside GR/);
    expect(await cachedCities()).toEqual([]);
  });
  it("adds without geocoding when asked to", async () => {
    const fetched = nominatim();
    await add(visits, false);
    expect(fetched).not.toHaveBeenCalled();
    expect(await authored()).toContain('city: "Nowhere"');
  });
});
describe("authored config corpus", () => {
  const valid = [
    good,
    { id: "france", label: "France", country: "FR" },
    { ...good, region: "DE-BE" },
    { ...good, date: "2020-02-29" },
    { ...good, dateRange: ["2019-01-01", ""] },
    { ...good, publishPrecision: "exact" },
  ];
  for (const [i, visit] of valid.entries())
    it("valid " + i, () =>
      expect(validateConfig({ visits: [visit] }).visits).toHaveLength(1),
    );
  const broken = [
    [{ ...good, country: undefined }, "country is required"],
    [
      { ...good, country: "ZZ" },
      "country must be an assigned ISO 3166-1 alpha-2 code",
    ],
    [{ ...good, region: "FR-IDF" }, "region FR-IDF does not belong to DE"],
    [{ ...good, date: "2021-02-29" }, "date must be a real ISO date"],
    [
      {
        ...good,
        address: "Unknown impossible address",
        coordinates: undefined,
        city: undefined,
      },
      "geocache miss for berlin (DE); run npm run geocode or add explicit coordinates",
    ],
    [{ ...good, id: "bad id" }, "id must be a stable lowercase slug"],
  ];
  for (const [i, [visit, message]] of broken.entries())
    it("invalid " + i, () =>
      expect(() => validateConfig({ visits: [visit] }, {})).toThrow(
        String(message),
      ),
    );
  it("duplicate ids", () =>
    expect(() => validateConfig({ visits: [good, good] })).toThrow(
      "duplicate id: berlin",
    ));
  it("reports every geocache miss at once, each with city, country and date", () => {
    const visits = [
      { country: "GR", city: "Athen", date: "2025-04-29" },
      { ...good, publishPrecision: "exact" },
      { country: "GR", city: "Néa Palátia", dateRange: ["2025-04-29", "2025-05-01"] },
    ];
    expect(() => validateConfig({ visits }, {})).toThrow(
      /^geocache miss for gr-athen-\w+ \(Athen, GR, 2025-04-29\), gr-nea-palatia-\w+ \(Néa Palátia, GR, 2025-04-29\.\.2025-05-01\); run npm run geocode/,
    );
  });
  it("rejects personal fields", () =>
    expect(() =>
      validateConfig({ visits: [{ ...good, notes: "private" }] }),
    ).toThrow("Unrecognized key"));
  it("rejects removed tag fields", () =>
    expect(() =>
      validateConfig({ visits: [{ ...good, tags: ["city"] }] }),
    ).toThrow("Unrecognized key"));
});
it("upstream region names resolve within their country", async () => {
  const previous = process.env.ATLAS_FIXTURE;
  process.env.ATLAS_FIXTURE = "1";
  try {
    const config = validateConfig({
      visits: [
        {
          id: "berlin-region",
          label: "Berlin",
          country: "DE",
          region: "Berlin",
        },
      ],
    });
    const repository = await BoundaryRepository.open();
    const found = await repository.regions("DE", "DEU", config.visits);
    expect(found.boundaries.map((feature) => feature.id)).toEqual(["DE-BE"]);
    await expect(
      repository.regions("DE", "DEU", [{ region: "Île-de-France" }]),
    ).rejects.toThrow(
      "ATLAS_FIXTURE=1: missing committed boundary coverage for data/.geocache/gbOpen-DEU-ADM1.geojson; network and mutable download caches are disabled",
    );
  } finally {
    if (previous === undefined) delete process.env.ATLAS_FIXTURE;
    else process.env.ATLAS_FIXTURE = previous;
  }
});
describe("date and collapse properties", () => {
  it("collapse conserves visits and deduplicates cities", () =>
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 5 }), {
          minLength: 1,
          maxLength: 60,
        }),
        (xs) => {
          const pins = collapseVisits(
            xs.map((n, i) => ({
              ...good,
              id: "v-" + i,
              city: "city-" + n,
              date: "2020-01-01",
            })),
          );
          expect(pins.reduce((sum, p) => sum + p.visitCount, 0)).toBe(
            xs.length,
          );
          expect(pins.length).toBe(new Set(xs).size);
        },
      ),
      { seed: 20260915 },
    ));
  it("ranges contain their endpoints and are ordered", () =>
    fc.assert(
      fc.property(
        fc.integer({ min: 1900, max: 2099 }),
        fc.integer({ min: 1900, max: 2099 }),
        (a, b) => {
          const start = Math.min(a, b) + "-01-01",
            end = Math.max(a, b) + "-12-31";
          expect(dateBounds({ dateRange: [start, end] })).toEqual([start, end]);
        },
      ),
      { seed: 20260915 },
    ));
  it("open intervals remain open", () =>
    expect(dateBounds({ dateRange: ["2020-01-01", ""] })).toEqual([
      "2020-01-01",
      "9999-12-31",
    ]));
});
it("actual MapLibre zoom expressions have continuous overlapping bands", () => {
  const samples = Object.values(bands).map((value) => {
    const parsed = expression.createExpression(value, "band", {
      type: "number",
      default: 1,
      transition: true,
      "property-type": "data-driven",
      expression: {
        interpolated: true,
        parameters: ["zoom", "feature", "feature-state"],
      },
    });
    if (parsed.result === "error")
      throw new Error(JSON.stringify(parsed.value));
    return Array.from({ length: 65 }, (_, i) =>
      Number(parsed.value.evaluate({ zoom: i / 4 })),
    );
  });
  for (let i = 0; i < 65; i++) {
    expect(
      Math.max(...samples.map((v) => v[i])),
      "opacity gap at z" + i / 4,
    ).toBeGreaterThan(0.05);
    for (const v of samples)
      if (i)
        expect(
          Math.abs(v[i] - v[i - 1]),
          "opacity discontinuity z" + i / 4,
        ).toBeLessThanOrEqual(0.26);
  }
  for (const v of samples) {
    const peak = v.indexOf(Math.max(...v));
    for (let i = 1; i <= peak; i++)
      expect(v[i]).toBeGreaterThanOrEqual(v[i - 1]);
    for (let i = peak + 1; i < v.length; i++)
      expect(v[i]).toBeLessThanOrEqual(v[i - 1]);
  }
  for (let band = 0; band < 2; band++)
    expect(
      samples[band].filter((v, i) => v > 0.05 && samples[band + 1][i] > 0.05)
        .length * 0.25,
    ).toBeGreaterThanOrEqual(0.5);
});
describe("text folding and captions", () => {
  it("matches diacritics-free input against accented place names", async () => {
    const { fold, slug } = await import("../src/map/text.ts");
    for (const [typed, actual] of [
      ["odsmal", "Ödsmål"],
      ["hoor", "Höör"],
      ["lubbenau", "Lübbenau"],
      ["swinemunde", "Swinemünde"],
    ])
      expect(fold(actual)).toContain(fold(typed));
    expect(fold("Ödsmål")).toBe(fold("ödsmål"));
    expect(slug("Wendisch  Rietz")).toBe("wendisch-rietz");
    fc.assert(
      fc.property(fc.string(), (value) => fold(fold(value)) === fold(value)),
    );
  });
  it("omits a region whose label merely repeats the place", async () => {
    const { captionGeography } = await import("../src/map/caption.ts");
    const labels = { "DE-BE": "Berlin", "GR-AT": "Attica" };
    expect(
      captionGeography({ label: "Berlin", region: "DE-BE" }, labels, "Germany"),
    ).toEqual({ country: "Germany" });
    expect(
      captionGeography({ label: "Kalamos", region: "GR-AT" }, labels, "Greece"),
    ).toEqual({ region: "Attica", country: "Greece" });
    expect(captionGeography({ label: "Kalamos" }, labels, "Greece")).toEqual({
      country: "Greece",
    });
  });
});
describe("label anchors and pointer bands", () => {
  it("selects the band's pointer target at the documented thresholds", async () => {
    const { activeLayer } = await import("../src/map/layers.ts");
    expect(activeLayer(1.8)).toBe("countries");
    expect(activeLayer(3.49)).toBe("countries");
    expect(activeLayer(3.5)).toBe("regions");
    expect(activeLayer(6.49)).toBe("regions");
    expect(activeLayer(6.5)).toBe("pins");
  });
  it("label bands extinguish under feature-state and hand over between zooms", async () => {
    const { withVisibility } = await import("../src/map/expressions.ts");
    for (const key of ["countryLabel", "regionLabel"] as const) {
      const parsed = expression.createExpression(withVisibility(bands[key]), key);
      expect(parsed.result).toBe("success");
      if (parsed.result !== "success") return;
      const at = (zoom: number, visibility: number) =>
        Number(parsed.value.evaluate({ zoom }, undefined, { visibility }));
      expect(at(3.5, 0)).toBe(0);
      expect(at(5.5, 0)).toBe(0);
      expect(at(key === "countryLabel" ? 3.5 : 5.5, 1)).toBe(1);
    }
    const country = expression.createExpression(bands.countryLabel, "countryLabel");
    const region = expression.createExpression(bands.regionLabel, "regionLabel");
    if (country.result !== "success" || region.result !== "success") throw new Error();
    // Country names fade out as region names arrive; neither is fully lit at the same zoom.
    for (let zoom = 0; zoom <= 16; zoom += 0.25) {
      const c = Number(country.value.evaluate({ zoom }));
      const r = Number(region.value.evaluate({ zoom }));
      expect(c + r).toBeLessThanOrEqual(1.5);
    }
  });
});
describe("time predicate and hash routes", () => {
  it("places any date on the timeline, between, before and after its positions", async () => {
    const { timelineIndex, visibleAt } = await import("../src/map/time.ts");
    const dates = ["2024-04-12", "2025-05-03", "2025-05-24", "2025-07-01"];
    expect(timelineIndex(dates, null, "cumulative")).toBe(4);
    expect(dates.map((date) => timelineIndex(dates, date, "cumulative"))).toEqual([0, 1, 2, 3]);
    expect(dates.map((date) => timelineIndex(dates, date, "only"))).toEqual([0, 1, 2, 3]);
    expect(timelineIndex(dates, "2025-05-20", "cumulative")).toBe(1);
    expect(timelineIndex(dates, "2030-01-01", "cumulative")).toBe(3);
    expect(timelineIndex(dates, "2019-01-01", "cumulative")).toBe(-1);
    // During lights the whole month, so the thumb belongs on a visit in it.
    expect(timelineIndex(dates, "2025-05-01", "only")).toBe(1);
    expect(timelineIndex(dates, "2025-05-01", "cumulative")).toBe(0);
    expect(timelineIndex(dates, "2025-06-15", "only")).toBe(2);
    expect(timelineIndex([], "2025-06-15", "only")).toBe(-1);
    // Up to the thumb and no further, the dates are the ones the map lights.
    for (const through of ["2019-01-01", "2024-12-31", "2025-05-23", "2025-05-24", "2026-01-01"])
      expect(timelineIndex(dates, through, "cumulative")).toBe(
        dates.filter((date) => visibleAt({ date }, through)).length - 1,
      );
  });
  it("lights visits cumulatively by first date and by month when only", async () => {
    const { visibleAt, nights, dateBounds } = await import("../src/map/time.ts");
    const trip = { dateRange: ["2025-06-24", "2025-07-01"] as [string, string] };
    expect(visibleAt(trip, null)).toBe(1);
    expect(visibleAt(trip, "2025-06-23")).toBe(0);
    expect(visibleAt(trip, "2025-06-24")).toBe(1);
    expect(visibleAt(trip, "2026-01-01")).toBe(1);
    expect(visibleAt(trip, "2025-06-01", "only")).toBe(1);
    expect(visibleAt(trip, "2025-07-15", "only")).toBe(1);
    expect(visibleAt(trip, "2025-08-01", "only")).toBe(0);
    expect(visibleAt({}, "2019-01-01")).toBe(1);
    expect(visibleAt({ dateRange: ["", "2020-01-01"] }, "2019-01-01")).toBe(1);
    expect(nights(trip)).toBe(7);
    expect(nights({ date: "2024-04-25" })).toBeUndefined();
    expect(nights({ dateRange: ["2020-01-01", ""] })).toBeUndefined();
    const day = fc
      .integer({ min: 0, max: 20000 })
      .map((n) => new Date(n * 86_400_000).toISOString().slice(0, 10));
    fc.assert(
      fc.property(day, day, day, (a, b, c) => {
        const [start, end] = [a, b].sort();
        const visit = { dateRange: [start, end] as [string, string] };
        const [s, e] = dateBounds(visit);
        // Cumulative visibility is monotonic in the scrubber position.
        return (
          s === start && e === end &&
          (c < start ? visibleAt(visit, c) === 0 : visibleAt(visit, c) === 1)
        );
      }),
    );
  });
  it("round-trips place, view and filter routes and rejects malformed ones", async () => {
    const { parseHash, formatHash } = await import("../src/state/router.ts");
    expect(parseHash("")).toEqual({});
    expect(parseHash("#/place/de-berlin-1a2b3c4d")).toEqual({ place: "de-berlin-1a2b3c4d" });
    expect(parseHash("#/view/5.00/51.2000/10.4000?through=2025-06-24&mode=only")).toEqual({
      view: { zoom: 5, lat: 51.2, lng: 10.4 },
      through: "2025-06-24",
      mode: "only",
    });
    expect(parseHash("#/view/99/200/10")).toEqual({});
    expect(parseHash("#?through=yesterday&mode=maybe")).toEqual({});
    expect(formatHash({})).toBe("");
    expect(formatHash({ through: "2025-06-24" })).toBe("#?through=2025-06-24");
    expect(parseHash("#/place/%E2%82%AC")).toEqual({ place: "€" });
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 24, noNaN: true }),
        fc.double({ min: -90, max: 90, noNaN: true }),
        fc.double({ min: -180, max: 180, noNaN: true }),
        fc.boolean(),
        (zoom, lat, lng, only) => {
          const hash = formatHash({
            view: { zoom, lat, lng },
            through: "2024-01-01",
            ...(only ? { mode: "only" as const } : {}),
          });
          return formatHash(parseHash(hash)) === hash;
        },
      ),
    );
  });
});
describe("journeys", () => {
  const visit = (
    id: string,
    country: string,
    start: string,
    end: string,
    extra: Partial<import("../scripts/trips.ts").TripVisit> = {},
  ): import("../scripts/trips.ts").TripVisit => ({
    id,
    placeId: `place-${id}`,
    country,
    coordinates: [10, 50],
    ...(start === end ? { date: start } : { dateRange: [start, end] as [string, string] }),
    ...extra,
  });
  it("chains contiguous and overlapping visits, splits on a two-day gap, excludes singles", async () => {
    const { inferTrips } = await import("../scripts/trips.ts");
    const trips = inferTrips([
      visit("a", "DE", "2025-05-24", "2025-05-25"),
      visit("b", "DK", "2025-05-25", "2025-06-01"),
      visit("c", "DK", "2025-06-02", "2025-06-03"), // one-day gap joins
      visit("d", "NO", "2025-06-06", "2025-06-07"), // three-day gap splits
      visit("e", "SE", "2025-06-07", "2025-06-07"),
      visit("f", "FR", "2026-05-14", "2026-05-18"), // alone
      visit("g", "GB", "2020-01-01", ""), // open range never joins
      { id: "h", placeId: "place-h", country: "IT", coordinates: [12, 41] },
    ]);
    expect(trips.map((trip) => trip.stops)).toEqual([
      ["place-a", "place-b", "place-c"],
      ["place-d", "place-e"],
    ]);
    expect(trips[0]).toMatchObject({ start: "2025-05-24", end: "2025-06-03", label: "Germany and Denmark, 2025" });
    expect(trips[1].label).toBe("Norway and Sweden, 2025");
    expect(trips[0].id).toMatch(/^trip-germany-and-denmark-2025-[a-f0-9]{8}$/);
  });
  it("groups authored trip labels across gaps and prefers the authored label", async () => {
    const { inferTrips } = await import("../scripts/trips.ts");
    const trips = inferTrips([
      visit("a", "DE", "2025-01-01", "2025-01-02", { trip: "Winter" }),
      visit("b", "AT", "2025-03-01", "2025-03-02", { trip: "Winter" }),
      visit("c", "CH", "2025-03-02", "2025-03-03"),
    ]);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ label: "Winter", stops: ["place-a", "place-b"] });
  });
  it("collapses consecutive stops at the same place and spans years in the label", async () => {
    const { inferTrips } = await import("../scripts/trips.ts");
    const trips = inferTrips([
      { ...visit("a", "DE", "2025-12-30", "2025-12-31"), placeId: "berlin" },
      { ...visit("b", "DE", "2025-12-31", "2026-01-01"), placeId: "berlin" },
      visit("c", "PL", "2026-01-01", "2026-01-03"),
    ]);
    expect(trips[0].stops).toEqual(["berlin", "place-c"]);
    expect(trips[0].label).toBe("Germany and Poland, 2025–2026");
  });
  it("densifies great circles every 100 km, keeps endpoints exact and unwraps the dateline", async () => {
    const { densify } = await import("../scripts/trips.ts");
    const line = densify([[13.405, 52.52], [23.86, 38.28]]);
    expect(line[0]).toEqual([13.405, 52.52]);
    expect(line[line.length - 1]).toEqual([23.86, 38.28]);
    expect(line.length).toBeGreaterThan(15);
    const crossing = densify([[179, 0], [-179, 0]]);
    for (let i = 1; i < crossing.length; i++)
      expect(Math.abs(crossing[i][0] - crossing[i - 1][0])).toBeLessThan(180);
    fc.assert(
      fc.property(
        fc.double({ min: -179, max: 179, noNaN: true }),
        fc.double({ min: -80, max: 80, noNaN: true }),
        fc.double({ min: -179, max: 179, noNaN: true }),
        fc.double({ min: -80, max: 80, noNaN: true }),
        (x1, y1, x2, y2) => {
          const out = densify([[x1, y1], [x2, y2]]);
          return out.every(([, lat]) => Math.abs(lat) <= 90.0001) &&
            out.slice(1).every((p, i) => Math.abs(p[0] - out[i][0]) < 180);
        },
      ),
    );
  });
  it("accepts and publishes only the journey fields", async () => {
    const config = validateConfig({
      visits: [{ country: "DE", city: "Berlin", date: "2024-04-25", trip: "Spring" }],
    });
    expect(config.visits[0].trip).toBe("Spring");
    const { payloadViolations } = await import("../verification/payload.ts");
    expect(
      payloadViolations("trips.json", JSON.stringify([
        { id: "trip-x", label: "X", start: "2025-01-01", end: "2025-01-02", stops: ["a"] },
      ])),
    ).toEqual([]);
    expect(
      payloadViolations("trips.json", JSON.stringify([
        { id: "trip-x", label: "X", start: "2025-01-01", end: "2025-01-02", stops: ["a"], notes: "private" },
      ])),
    ).toHaveLength(1);
  });
});
describe("payload audit of JavaScript", () => {
  const place = { id: "berlin", label: "Berlin", country: "DE", coordinates: [-13.4, 52.5], visitCount: 1 };
  const home = { id: "home-x", label: "Berlin", country: "DE", city: "Berlin", since: "2024-04-25" };
  const journey = { id: "trip-x", label: "X", start: "2025-01-01", end: "2025-01-02", stops: ["berlin"] };
  const pin = { type: "Feature", geometry: { type: "Point", coordinates: [-13.4, 52.5] }, properties: { id: "berlin" } };
  // The forms Vite gives an imported JSON module, and data inside other code.
  const forms: Record<string, (value: unknown) => string> = {
    "a literal": (value) => `const a=${JSON.stringify(value)};export{a};`,
    "minified keys": (value) => `const a=${JSON.stringify(value).replace(/"(\w+)":/g, "$1:")};export{a};`,
    "JSON.parse": (value) => `const a=JSON.parse(${JSON.stringify(JSON.stringify(value))});export{a};`,
    "JSON.parse of a template": (value) => `const a=JSON.parse(\`${JSON.stringify(value)}\`);export{a};`,
    "an argument in a function": (value) => `const f=()=>({run(){return g(1,[${JSON.stringify(value)}])}});`,
  };
  for (const [form, write] of Object.entries(forms))
    it(`reads ${form}`, () => {
      const audit = (value: unknown, safe?: Record<string, number[]>) => payloadViolations("a.js", write(value), safe);
      expect(audit([place, home, journey, pin], { berlin: [-13.4, 52.5] })).toEqual([]);
      for (const value of [place, home, journey])
        expect(audit([{ ...value, notes: "private" }]), value.id).toHaveLength(1);
      expect(audit({ nested: { deep: [{ ...place, address: "Street 1" }] } })).toHaveLength(1);
      expect(audit([place], { berlin: [-13.4051, 52.5] })).toHaveLength(1);
      expect(audit([pin], { berlin: [-13.4051, 52.5] })).toHaveLength(1);
    });
  it("refuses embedded text it cannot read and leaves runtime data alone", () => {
    expect(payloadViolations("a.js", "JSON.parse('{secret')")).toHaveLength(1);
    expect(payloadViolations("a.js", "JSON.parse(text);JSON.parse(read({id:1}))")).toEqual([]);
  });
});
describe("home base", () => {
  const berlinCity = { country: "DE", city: "Berlin" };
  const cache: Cache = {
    [queryKey(buildQuery(berlinCity, "city"))]: {
      kind: "city",
      country: "DE",
      city: "Berlin",
      coordinates: [13.405, 52.52],
    },
  };
  it("accepts one home or several, orders them and ends each where the next begins", () => {
    const single = validateConfig({ home: { ...berlinCity, since: "2024-04-25" }, visits: [] });
    expect(single.homes).toHaveLength(1);
    expect(single.homes[0]).toMatchObject({ label: "Berlin", since: "2024-04-25" });
    expect(single.homes[0].id).toMatch(/^home-berlin-[a-f0-9]{8}$/);
    expect(single.homes[0].until).toBeUndefined();
    const moved = validateConfig({
      home: [
        { country: "DE", city: "Hamburg", since: "2027-03-01" },
        { ...berlinCity, since: "2024-04-25" },
      ],
      visits: [],
    });
    expect(moved.homes.map((home) => [home.city, home.until])).toEqual([
      ["Berlin", "2027-02-28"],
      ["Hamburg", undefined],
    ]);
    expect(validateConfig({ visits: [] }).homes).toEqual([]);
    expect(() =>
      validateConfig({ home: [{ ...berlinCity }, { country: "DE", city: "Hamburg" }], visits: [] }),
    ).toThrow(/distinct since/);
    expect(() =>
      validateConfig({ home: { ...berlinCity, address: "Somewhere 1" }, visits: [] }),
    ).toThrow();
  });
  it("resolves a home at city precision through the warm cache only", async () => {
    const { resolveHomes } = await import("../scripts/config.ts");
    const config = validateConfig({ home: { ...berlinCity, since: "2024-04-25" }, visits: [] });
    expect(resolveHomes(config, cache)).toEqual([
      {
        id: config.homes[0].id,
        label: "Berlin",
        country: "DE",
        city: "Berlin",
        coordinates: [13.405, 52.52],
        since: "2024-04-25",
      },
    ]);
    expect(() => resolveHomes(config, {})).toThrow(/geocache miss/);
  });
  it("counts a home as a place, region and country but never as a trip", async () => {
    const { homeVisits, publicVisit, resolveHomes } = await import("../scripts/config.ts");
    const { computeStats } = await import("../scripts/stats.ts");
    const config = validateConfig({ home: { ...berlinCity, since: "2024-04-25" }, visits: [] });
    expect(homeVisits(config)).toEqual([
      { id: config.homes[0].id, label: "Berlin", country: "DE", city: "Berlin", dateRange: ["2024-04-25", ""] },
    ]);
    expect(homeVisits(validateConfig({ home: berlinCity, visits: [] }))[0].dateRange).toBeUndefined();
    expect(homeVisits(validateConfig({ visits: [] }))).toEqual([]);
    const anchored = resolveVisits({ visits: homeVisits(config), publishPrecision: "city" }, cache) as (Visit & {
      coordinates: [number, number];
    })[];
    const places = collapseVisits(anchored);
    // The place shares the home's ID, so the ring and the place are one selection.
    expect(places).toEqual([
      expect.objectContaining({ id: config.homes[0].id, city: "Berlin", visitCount: 1, dateRange: ["2024-04-25", ""] }),
    ]);
    const visits = anchored.map(publicVisit);
    const stats = computeStats(visits, places, { homes: resolveHomes(config, cache) });
    expect(stats).toMatchObject({ countries: 1, places: 1, visits: 0, nights: 0, firstYear: null, years: [], milestones: [] });
    expect(stats.coverage.states).toBe(1);
    expect(stats.byCountry).toEqual([{ country: "DE", places: 1, regions: 0, regionsOf: null, firstYear: 2024 }]);
    // Without the home list the same record would read as an ordinary visit.
    expect(computeStats(visits, places).visits).toBe(1);
  });
  it("publishes only the home fields", async () => {
    const { payloadViolations } = await import("../verification/payload.ts");
    const home = { id: "home-x", label: "Berlin", country: "DE", city: "Berlin", coordinates: [13.4, 52.5], since: "2024-04-25" };
    expect(payloadViolations("home.json", JSON.stringify([home]))).toEqual([]);
    expect(payloadViolations("home.json", JSON.stringify([{ ...home, address: "Street 1" }]))).toHaveLength(1);
    expect(payloadViolations("home.json", JSON.stringify([home]), { "home-x": [13.5, 52.5] })).toHaveLength(1);
    expect(
      payloadViolations("trips.json", JSON.stringify([
        { id: "trip-x", label: "X", start: "2025-01-01", end: "2025-01-02", stops: ["a", "b"], from: "home-x", to: "home-x" },
      ])),
    ).toEqual([]);
  });
});
describe("journey arcs and home legs", () => {
  const berlin: [number, number] = [13.4, 52.5];
  const home = { id: "home-berlin", coordinates: berlin, since: "2024-04-25" };
  const stop = (
    id: string,
    placeId: string,
    coordinates: [number, number],
    start: string,
    end: string,
  ): import("../scripts/trips.ts").TripVisit => ({
    id,
    placeId,
    country: "DE",
    coordinates,
    ...(start === end ? { date: start } : { dateRange: [start, end] as [string, string] }),
  });
  it("bows symmetrically to the requested side and keeps both ends exact", async () => {
    const { arc } = await import("../scripts/trips.ts");
    const right = arc([0, 0], [10, 0], 1);
    const left = arc([0, 0], [10, 0], -1);
    expect(right[0]).toEqual([0, 0]);
    expect(right[right.length - 1]).toEqual([10, 0]);
    const middle = Math.floor(right.length / 2);
    // Travelling east, right is south; the bow peaks near 14 % of ~1,112 km.
    expect(right[middle][1]).toBeLessThan(-1.2);
    expect(left[middle][1]).toBeGreaterThan(1.2);
    expect(right[middle][1]).toBeCloseTo(-left[middle][1], 5);
    expect(Math.abs(right[1][1])).toBeCloseTo(Math.abs(right[right.length - 2][1]), 2);
    // Even a five-kilometre hop is drawn as a curve, not a two-point segment.
    expect(arc([14.1, 53.94], [14.25, 53.91], 1).length).toBeGreaterThan(20);
    const crossing = arc([179, 10], [-179, 12], 1);
    for (let i = 1; i < crossing.length; i++)
      expect(Math.abs(crossing[i][0] - crossing[i - 1][0])).toBeLessThan(1);
  });
  it("bows loops outward whichever way they are travelled", async () => {
    const { outwardSide } = await import("../scripts/trips.ts");
    const counterClockwise: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    expect(outwardSide(counterClockwise)).toBe(1);
    expect(outwardSide([...counterClockwise].reverse())).toBe(-1);
    expect(outwardSide([[0, 0], [5, 5]])).toBe(1);
  });
  it("adds legs from home and back to journeys and to single trips, never to home itself", async () => {
    const { groupTrips, routeFeatures } = await import("../scripts/trips.ts");
    const coordinates = new Map<string, [number, number]>([
      ["hollenbeck", [9.46, 53.43]],
      ["storvorde", [10.25, 57.0]],
      ["kalamos", [20.9, 38.6]],
      ["berlin", berlin],
    ]);
    const journey = [
      stop("a", "hollenbeck", [9.46, 53.43], "2025-05-24", "2025-05-25"),
      stop("b", "storvorde", [10.25, 57.0], "2025-05-25", "2025-06-01"),
    ];
    const kalamos = stop("k", "kalamos", [20.9, 38.6], "2025-04-27", "2025-05-02");
    const kalamosAgain = stop("k2", "kalamos", [20.9, 38.6], "2025-09-01", "2025-09-03");
    const early = stop("e", "storvorde", [10.25, 57.0], "2023-01-01", "2023-01-02");
    const atHome = stop("h", "berlin", berlin, "2025-10-01", "2025-10-01");
    const grouped = groupTrips(journey);
    const { trips, routes } = routeFeatures(
      grouped,
      [kalamos, kalamosAgain, early, atHome],
      coordinates,
      [home],
    );
    expect(trips[0]).toMatchObject({ stops: ["hollenbeck", "storvorde"], from: "home-berlin", to: "home-berlin" });
    const summary = routes.features.map((feature) => [
      feature.properties.group,
      feature.properties.kind,
      feature.properties.order,
    ]);
    expect(summary).toEqual([
      [trips[0].id, "leg", 0],
      [trips[0].id, "hop", 1],
      [trips[0].id, "leg", 2],
      // Repeat single trips share one lens; trips before the home began and
      // trips to the home city itself have no legs.
      ["place:kalamos", "leg", 0],
      ["place:kalamos", "leg", 1],
    ]);
    for (const feature of routes.features)
      expect(feature.id).toBe(feature.properties.id);
    const out = routes.features[0].geometry.coordinates;
    expect(out[0]).toEqual(berlin);
    expect(out[out.length - 1]).toEqual([9.46, 53.43]);
    const { trips: homeless } = routeFeatures(grouped, [], coordinates, []);
    expect(homeless[0].from).toBeUndefined();
  });
});
describe("focus expressions", () => {
  it("draw a journey only while revealed and dim other places without hiding them", async () => {
    const { scaleBand, revealed, undimmed, withVisibility } = await import("../src/map/expressions.ts");
    const focus = expression.createExpression(scaleBand(bands.focus, revealed), "focus");
    const pin = expression.createExpression(scaleBand(withVisibility(bands.pin), undimmed), "pin");
    if (focus.result !== "success" || pin.result !== "success") throw new Error("invalid expression");
    const at = (parsed: typeof focus, zoom: number, state: Record<string, number>) =>
      Number(parsed.value.evaluate({ zoom }, undefined, state));
    expect(at(focus, 5, {})).toBe(0);
    expect(at(focus, 5, { reveal: 1 })).toBe(1);
    expect(at(focus, 0.5, { reveal: 1 })).toBe(0);
    expect(at(pin, 10, { visibility: 1 })).toBe(1);
    expect(at(pin, 10, { visibility: 1, dim: 1 })).toBeCloseTo(0.3, 5);
    expect(at(pin, 10, { visibility: 0, dim: 0 })).toBe(0);
  });
});
describe("statistics", () => {
  type Resolved = ReturnType<typeof resolveVisits>[number] & { coordinates: [number, number] };
  const home = {
    id: "home-berlin",
    label: "Berlin",
    country: "DE",
    city: "Berlin",
    coordinates: [13.405, 52.52] as [number, number],
    since: "2019-01-01",
  };
  async function load(extra: Resolved[] = []) {
    const { computeStats } = await import("../scripts/stats.ts");
    const { publicVisit } = await import("../scripts/config.ts");
    const { assignDayTrips } = await import("../scripts/trips.ts");
    const { placeKey } = await import("../src/map/place-key.ts");
    const { readFileSync } = await import("node:fs");
    const cache = JSON.parse(readFileSync("verification/fixtures/geocache.json", "utf8"));
    const fixture = (await import("./fixtures/visits.ts")).default;
    const resolved = resolveVisits(validateConfig(fixture, cache), cache);
    const anchored = [...resolved.filter((visit) => visit.coordinates), ...extra] as Resolved[];
    const places = collapseVisits(anchored);
    // Day trips resolve to their base as the generator does, so `from` is published.
    const placeByKey = new Map(places.map((place) => [placeKey(place), place]));
    const bases = new Map(
      assignDayTrips(
        anchored.map((visit) => ({
          id: visit.id,
          placeId: placeByKey.get(placeKey(visit))!.id,
          country: visit.country,
          coordinates: visit.coordinates,
          ...(visit.date !== undefined ? { date: visit.date } : {}),
          ...(visit.dateRange !== undefined ? { dateRange: visit.dateRange } : {}),
        })),
      ).flatMap((visit) => (visit.from ? [[visit.id, visit.from] as const] : [])),
    );
    const visits = anchored.map((visit) => publicVisit({ ...visit, from: bases.get(visit.id) }));
    return { computeStats, visits, places };
  }
  it("derives totals from published visits only and matches an independent recomputation", async () => {
    const { computeStats, visits, places } = await load();
    const stats = computeStats(visits, places);
    expect(stats.countries).toBe(3);
    expect(stats.places).toBe(places.length);
    expect(stats.visits).toBe(visits.length);
    expect(stats.nights).toBe(4 + 5 + 4 + 4);
    expect(stats.longestStay).toEqual({ place: "paris-2021", label: "Paris", nights: 5 });
    expect(stats.years.map((row) => row.year)).toEqual([2019, 2020, 2021, 2022, 2023, 2024, 2025]);
    expect(stats.byCountry[0]).toEqual({ country: "FR", places: 3, regions: 2, regionsOf: null, firstYear: 2021 });
    expect(stats.byCountry[1]).toEqual({ country: "DE", places: 2, regions: 2, regionsOf: null, firstYear: 2019 });
    expect(computeStats(visits, places, { regionsOf: { DE: 16 } }).byCountry[1].regionsOf).toBe(16);
    // The fixture's one day trip is a visit without nights, from Paris.
    expect(stats.dayTrips).toBe(1);
    expect(visits.find((visit) => visit.id === "versailles-2021")?.from).toBe("paris-2021");
    expect(JSON.stringify(stats)).not.toMatch(/coordinates|address/);
    expect(payloadViolations("stats.json", JSON.stringify(stats))).toEqual([]);
  });
  it("measures coverage against the 195 states and Natural Earth's continents", async () => {
    const { continents, states } = (await import("../data/continents.json")).default;
    const { countryCodes } = await import("../scripts/config.ts");
    expect(states).toHaveLength(195);
    for (const code of countryCodes) expect(continents[code as keyof typeof continents], code).toBeTruthy();
    expect(new Set(Object.values(continents)).size).toBe(7);
    const { computeStats, visits, places } = await load([
      { id: "mcmurdo", label: "McMurdo", country: "AQ", city: "McMurdo", coordinates: [166.67, -77.85], date: "2027-01-01" },
    ]);
    const { coverage } = computeStats(visits, places);
    expect(coverage).toEqual({
      states: 3,
      of: 195,
      territories: 1,
      continents: [
        { continent: "Europe", visited: 3, of: 44 },
        { continent: "Antarctica", visited: 1, of: 0 },
      ],
      continentsOf: 7,
    });
  });
  it("names every milestone by public id and recomputes each from the fixture", async () => {
    const { distanceKm } = await import("../scripts/trips.ts");
    const extra: Resolved[] = [
      { id: "tromso-2026", label: "Tromsø", country: "NO", city: "Tromsø", coordinates: [18.96, 69.65], dateRange: ["2026-01-10", "2026-01-14"] },
      { id: "cape-town", label: "Cape Town", country: "ZA", city: "Cape Town", coordinates: [18.42, -33.92] },
      { id: "mcmurdo", label: "McMurdo", country: "AQ", city: "McMurdo", coordinates: [166.67, -77.85], date: "2027-01-01" },
    ];
    const { computeStats, visits, places } = await load(extra);
    const at = (id: string) => places.find((place) => place.id === id)!.coordinates;
    const trips = [
      { id: "t1", label: "France, 2021", start: "2021-09-03", end: "2021-09-08", stops: ["paris-2021"] },
      { id: "t2", label: "Britain, 2024", start: "2024-04-12", end: "2024-04-20", stops: ["london-2024", "edinburgh-2025"] },
    ];
    const legs = [[home.coordinates, at("paris-2021")], [at("paris-2021"), home.coordinates]] as const;
    const stats = computeStats(visits, places, { trips, homes: [home], legs });
    expect(stats.journeys).toBe(2);
    expect(stats.milestones).toEqual([
      { kind: "first", place: "berlin-2019", date: "2019-07-14" },
      { kind: "distance", km: Math.round(2 * distanceKm(home.coordinates, at("paris-2021"))) },
      { kind: "furthest", place: "mcmurdo", home: "home-berlin", km: Math.round(distanceKm(home.coordinates, at("mcmurdo"))) },
      { kind: "journey", trip: "t2", nights: 8, stops: 2, dayTrips: 0, countries: 1 },
      { kind: "north", place: "tromso-2026" },
      { kind: "south", place: "mcmurdo" },
      { kind: "east", place: "mcmurdo" },
      { kind: "west", place: "edinburgh-2025" },
      { kind: "arctic", place: "tromso-2026", date: "2026-01-10" },
      { kind: "antarctic", place: "mcmurdo", date: "2027-01-01" },
      { kind: "equator", place: "mcmurdo", date: "2027-01-01" },
      { kind: "nights", country: "GB", nights: 8 },
      { kind: "returns", place: "berlin-2019", visits: 2 },
      { kind: "gap", from: "london-2024", to: "edinburgh-2025", days: 473 },
    ]);
    expect(payloadViolations("stats.json", JSON.stringify(stats))).toEqual([]);
    // An undated crossing still counts, without a date.
    const undated = computeStats(visits.filter((visit) => visit.id !== "mcmurdo"), places);
    expect(undated.milestones).toContainEqual({ kind: "equator", place: "cape-town" });
    // Without a home or journeys the dependent milestones are simply absent.
    const kinds = computeStats(visits, places).milestones.map((entry) => entry.kind);
    expect(kinds).not.toContain("furthest");
    expect(kinds).not.toContain("distance");
    expect(kinds).not.toContain("journey");
    const berlin = places.filter((place) => place.id === "berlin-2019").map((place) => ({ ...place, visitCount: 1 }));
    expect(computeStats(visits.slice(0, 1), berlin).milestones.map((entry) => entry.kind)).toEqual(["first"]);
  });
  it("compares years by firsts and extremes", async () => {
    const { computeStats, visits, places } = await load();
    const rows = computeStats(visits, places, { homes: [home] }).years;
    const year = (value: number) => rows.find((row) => row.year === value)!;
    expect(year(2019)).toMatchObject({ visits: 1, nights: 0, countries: 1, newCountries: 1, newPlaces: 1, longestStay: null });
    expect(year(2020)).toMatchObject({ newCountries: 0, newPlaces: 1, longestStay: { place: "munich-2020", nights: 4 } });
    expect(year(2021)).toMatchObject({ newCountries: 1, newPlaces: 2 });
    expect(year(2023)).toMatchObject({ visits: 1, newCountries: 0, newPlaces: 0, furthest: { place: "berlin-2019", km: 0 } });
    expect(year(2024).furthest).toEqual({ place: "london-2024", km: year(2024).furthest!.km });
    expect(year(2025)).toMatchObject({ newCountries: 0, newPlaces: 1 });
    expect(rows.map((row) => row.newCountries).reduce((a, b) => a + b, 0)).toBe(3);
    expect(rows.map((row) => row.newPlaces).reduce((a, b) => a + b, 0)).toBe(places.length);
  });
});
describe("day trips", () => {
  const visit = (
    id: string,
    placeId: string,
    start: string,
    end: string,
    extra: Partial<import("../scripts/trips.ts").TripVisit> = {},
  ): import("../scripts/trips.ts").TripVisit => ({
    id,
    placeId,
    country: placeId.startsWith("pl-") ? "PL" : "DE",
    coordinates: placeId.startsWith("pl-") ? [14.25, 53.91] : [14.19, 53.94],
    ...(start === end ? { date: start } : { dateRange: [start, end] as [string, string] }),
    ...extra,
  });
  const home = { id: "home-berlin", coordinates: [13.4, 52.5] as [number, number], since: "2024-04-25" };
  const ahlbeck = visit("a", "de-ahlbeck", "2026-08-07", "2026-08-13");
  const swinoujscie = visit("s", "pl-swinemunde", "2026-08-12", "2026-08-12");
  it("accepts the flag on a dated day only, without changing the identity", () => {
    const flagged = validateConfig({
      visits: [{ country: "PL", city: "Swinemünde", date: "2026-08-12", dayTrip: true }],
    });
    const plain = validateConfig({ visits: [{ country: "PL", city: "Swinemünde", date: "2026-08-12" }] });
    expect(flagged.visits[0].dayTrip).toBe(true);
    expect(flagged.visits[0].id).toBe(plain.visits[0].id);
    expect(() =>
      validateConfig({
        visits: [{ country: "PL", city: "Swinemünde", dateRange: ["2026-08-12", "2026-08-13"], dayTrip: true }],
      }),
    ).toThrow(/single dated day/);
    expect(() =>
      validateConfig({ visits: [{ country: "PL", city: "Swinemünde", dayTrip: true }] }),
    ).toThrow(/single dated day/);
    expect(() =>
      validateConfig({ visits: [{ country: "PL", date: "2026-08-12", dayTrip: true }] }),
    ).toThrow(/needs a city/);
    expect(() =>
      validateConfig({ visits: [{ country: "PL", city: "Swinemünde", date: "2026-08-12", dayTrip: false }] }),
    ).toThrow();
  });
  it("infers a day trip strictly inside a stay, the innermost when stays nest", async () => {
    const { assignDayTrips } = await import("../scripts/trips.ts");
    const inner = visit("i", "de-heringsdorf", "2026-08-10", "2026-08-13");
    const assigned = assignDayTrips([ahlbeck, inner, swinoujscie, visit("x", "de-x", "2026-08-11", "2026-08-11")]);
    expect(assigned.find((v) => v.id === "s")?.from).toBe("de-heringsdorf");
    expect(assigned.find((v) => v.id === "x")?.from).toBe("de-heringsdorf");
    expect(assigned.find((v) => v.id === "a")?.from).toBeUndefined();
    expect(assigned.find((v) => v.id === "i")?.from).toBeUndefined();
    // Arrival and departure days are on the way: a stop unless the owner says otherwise.
    const edge = visit("e", "pl-swinemunde", "2026-08-13", "2026-08-13");
    expect(assignDayTrips([ahlbeck, edge]).find((v) => v.id === "e")?.from).toBeUndefined();
    expect(
      assignDayTrips([ahlbeck, { ...edge, dayTrip: true }]).find((v) => v.id === "e")?.from,
    ).toBe("de-ahlbeck");
    // A flagged day with no stay around it is a day out from home, if there is one.
    const potsdam = visit("p", "de-potsdam", "2025-03-01", "2025-03-01", { dayTrip: true });
    expect(assignDayTrips([potsdam], [home])[0].from).toBe("home-berlin");
    expect(() => assignDayTrips([potsdam])).toThrow(/no stay or home covers 2025-03-01/);
    // Never from itself, never for a stay, never for an open range.
    expect(assignDayTrips([ahlbeck, visit("a2", "de-ahlbeck", "2026-08-10", "2026-08-10")])[1].from).toBeUndefined();
    expect(assignDayTrips([{ ...swinoujscie, dateRange: ["2026-08-12", ""] }])[0].from).toBeUndefined();
  });
  it("keeps a day trip out of the stops and lets it ride with its base's journey", async () => {
    const { assignDayTrips, groupTrips, routeFeatures } = await import("../scripts/trips.ts");
    // A week by the sea with an afternoon across the border is not a two-stop journey.
    const lone = groupTrips(assignDayTrips([ahlbeck, swinoujscie]));
    expect(lone).toEqual([]);
    const usedom = visit("u", "de-usedom", "2026-08-13", "2026-08-15");
    const grouped = groupTrips(assignDayTrips([ahlbeck, swinoujscie, usedom]));
    expect(grouped).toHaveLength(1);
    expect(grouped[0].trip).toMatchObject({
      stops: ["de-ahlbeck", "de-usedom"],
      start: "2026-08-07",
      end: "2026-08-15",
      label: "Germany and Poland, 2026",
    });
    expect(grouped[0].visits.map((v) => v.id)).toEqual(["a", "u", "s"]);
    // Stops alone identify the journey: the same digest with or without the day
    // trip, under a label that now names Poland too.
    const without = groupTrips(assignDayTrips([ahlbeck, usedom]))[0].trip;
    expect(without.label).toBe("Germany, 2026");
    expect(without.id.slice(-8)).toBe(grouped[0].trip.id.slice(-8));
    const coordinates = new Map<string, [number, number]>([
      ["de-ahlbeck", [14.19, 53.94]],
      ["de-usedom", [13.92, 53.87]],
      ["pl-swinemunde", [14.25, 53.91]],
      ["de-potsdam", [13.06, 52.4]],
    ]);
    const { trips, routes } = routeFeatures(grouped, [], coordinates, [home]);
    expect(trips[0]).toMatchObject({ from: "home-berlin", to: "home-berlin" });
    const summary = routes.features.map((f) => [f.properties.kind, f.properties.order, f.properties.place ?? ""]);
    expect(summary).toEqual([
      ["leg", 0, ""],
      ["hop", 1, ""],
      ["leg", 2, ""],
      ["excursion", 3, "pl-swinemunde"],
      ["excursion", 4, "pl-swinemunde"],
    ]);
    const lens = routes.features.filter((f) => f.properties.kind === "excursion");
    expect(lens[0].properties).toMatchObject({ from: "de-ahlbeck", km: expect.any(Number) });
    expect(lens[0].properties.km).toBeGreaterThan(3);
    expect(lens[0].properties.km).toBeLessThan(8);
    expect(lens[0].geometry.coordinates[0]).toEqual([14.19, 53.94]);
    expect(lens[0].geometry.coordinates.at(-1)).toEqual([14.25, 53.91]);
    expect(lens[1].geometry.coordinates[0]).toEqual([14.25, 53.91]);
    // Out and back bow to opposite sides, so the pair closes into a lens.
    const mid = Math.floor(lens[0].geometry.coordinates.length / 2);
    expect(Math.sign(lens[0].geometry.coordinates[mid][1] - 53.925)).not.toBe(
      Math.sign(lens[1].geometry.coordinates[mid][1] - 53.925),
    );
    // A lone stay draws its day trips under its own lens; a day out from home gets the home legs.
    const standalone = assignDayTrips(
      [ahlbeck, swinoujscie, visit("s2", "pl-swinemunde", "2026-08-10", "2026-08-10"), visit("p", "de-potsdam", "2025-03-01", "2025-03-01", { dayTrip: true })],
      [home],
    );
    const alone = routeFeatures([], standalone, coordinates, [home]);
    expect(alone.routes.features.map((f) => [f.properties.group, f.properties.kind])).toEqual([
      ["place:de-ahlbeck", "leg"],
      ["place:de-ahlbeck", "leg"],
      ["place:de-ahlbeck", "excursion"],
      ["place:de-ahlbeck", "excursion"],
      ["place:de-potsdam", "leg"],
      ["place:de-potsdam", "leg"],
    ]);
  });
  it("counts day trips as visits without nights, apart from the stays", async () => {
    const { computeStats } = await import("../scripts/stats.ts");
    const { publicVisit } = await import("../scripts/config.ts");
    const resolved = [
      { id: "a", label: "Seebad Ahlbeck", country: "DE", city: "Seebad Ahlbeck", coordinates: [14.19, 53.94] as [number, number], dateRange: ["2026-08-07", "2026-08-13"] as [string, string] },
      { id: "s", label: "Swinemünde", country: "PL", city: "Swinemünde", coordinates: [14.25, 53.91] as [number, number], date: "2026-08-12", from: "de-ahlbeck" },
      { id: "s2", label: "Swinemünde", country: "PL", city: "Swinemünde", coordinates: [14.25, 53.91] as [number, number], date: "2026-08-10", from: "de-ahlbeck" },
      { id: "r", label: "Rome", country: "IT", city: "Rome", coordinates: [12.5, 41.9] as [number, number], dateRange: ["2026-10-01", "2026-10-05"] as [string, string] },
    ];
    const places = collapseVisits(resolved).map((place) => ({
      ...place,
      ...(place.city === "Swinemünde" ? { dayTrips: 2 } : {}),
    }));
    const ahlbeckId = places.find((place) => place.city === "Seebad Ahlbeck")!.id;
    const visits = resolved.map((visit) => publicVisit({ ...visit, from: visit.from ? ahlbeckId : undefined }));
    const trip = { id: "t", label: "Germany and Poland, 2026", start: "2026-08-07", end: "2026-08-13", stops: [ahlbeckId] };
    const stats = computeStats(visits, places, { trips: [trip] });
    expect(stats).toMatchObject({ visits: 4, dayTrips: 2, nights: 10 });
    expect(stats.years[0]).toMatchObject({ year: 2026, visits: 4, dayTrips: 2, nights: 10, countries: 3 });
    expect(stats.milestones).toContainEqual({ kind: "journey", trip: "t", nights: 6, stops: 1, dayTrips: 2, countries: 2 });
    expect(stats.milestones).toContainEqual({ kind: "daytrips", place: ahlbeckId, dayTrips: 2 });
    // The gap between trips is measured between stays; a day trip inside one never shortens it.
    expect(stats.milestones).toContainEqual({ kind: "gap", from: ahlbeckId, to: places.find((p) => p.city === "Rome")!.id, days: 49 });
    expect(payloadViolations("stats.json", JSON.stringify(stats))).toEqual([]);
    expect(payloadViolations("visits.json", JSON.stringify(visits))).toEqual([]);
    expect(payloadViolations("places.json", JSON.stringify(places))).toEqual([]);
    expect(
      payloadViolations("visits.json", JSON.stringify([{ ...visits[1], base: "x" }])),
    ).toHaveLength(1);
  });
  it("counts a journey's day trips the same in its caption and in the numbers", async () => {
    const { computeStats } = await import("../scripts/stats.ts");
    const { publicVisit } = await import("../scripts/config.ts");
    const { indexVisits } = await import("../src/map/visit-index.ts");
    const town = (city: string, lng: number) => ({ label: city, country: "DE", city, coordinates: [lng, 54] as [number, number] });
    // Two days out to one town, a base returned to, and a day out from elsewhere.
    const resolved = [
      { id: "a", ...town("Ahlbeck", 14.2), dateRange: ["2026-08-01", "2026-08-06"] as [string, string] },
      { id: "s1", ...town("Usedom", 13.9), date: "2026-08-03", from: "Ahlbeck" },
      { id: "s2", ...town("Usedom", 13.9), date: "2026-08-05", from: "Ahlbeck" },
      { id: "r", ...town("Rostock", 12.1), dateRange: ["2026-08-06", "2026-08-08"] as [string, string] },
      { id: "a2", ...town("Ahlbeck", 14.2), dateRange: ["2026-08-08", "2026-08-12"] as [string, string] },
      { id: "s3", ...town("Usedom", 13.9), date: "2026-08-10", from: "Ahlbeck" },
      { id: "l", ...town("Lübeck", 10.7), dateRange: ["2027-05-01", "2027-05-04"] as [string, string] },
      { id: "w", ...town("Wismar", 11.5), date: "2027-05-02", from: "Lübeck" },
      { id: "k", ...town("Kiel", 10.1), dateRange: ["2027-05-04", "2027-05-06"] as [string, string] },
    ];
    const places = collapseVisits(resolved);
    const idOf = (city?: string) => places.find((place) => place.city === city)!.id;
    const visits = resolved.map((visit) => publicVisit({ ...visit, from: "from" in visit ? idOf(visit.from) : undefined }));
    const trips = [
      { id: "t1", label: "One", start: "2026-08-01", end: "2026-08-12", stops: ["Ahlbeck", "Rostock", "Ahlbeck"].map(idOf) },
      { id: "t2", label: "Two", start: "2027-05-01", end: "2027-05-06", stops: ["Lübeck", "Kiel"].map(idOf) },
    ];
    const { tripDayTrips } = indexVisits(visits, places);
    expect(trips.map(tripDayTrips)).toEqual([3, 1]);
    for (const trip of trips)
      expect(computeStats(visits, places, { trips: [trip] }).milestones, trip.id).toContainEqual(
        expect.objectContaining({ kind: "journey", trip: trip.id, dayTrips: tripDayTrips(trip) }),
      );
  });
  it("shows a day trip's ring and lens only once it stands clear of its base", async () => {
    const { apart, apartKm, bandAt, revealed } = await import("../src/map/expressions.ts");
    expect(bandAt(bands.focus, 0)).toBe(0);
    expect(bandAt(bands.focus, 1.625)).toBeCloseTo(0.5, 5);
    expect(bandAt(bands.focus, 10)).toBe(1);
    expect(apartKm(6)).toBeGreaterThan(apartKm(8));
    expect(apartKm(12)).toBe(0);
    const parsed = expression.createExpression(apart(bands.focus, revealed), "focus");
    if (parsed.result !== "success") throw new Error("invalid expression");
    const at = (zoom: number, km: number, reveal = 1) =>
      Number(parsed.value.evaluate({ zoom }, { type: "Point", properties: { km } } as never, { reveal }));
    // A 5 km lens is invisible at the continent view and fully drawn by zoom 9.
    expect(at(4, 5)).toBe(0);
    expect(at(9, 5)).toBe(1);
    expect(at(11, 0.3)).toBe(0);
    expect(at(13, 0.3)).toBe(1);
    // A 400 km day trip reads as soon as the journey itself does.
    expect(at(3, 400)).toBe(1);
    expect(at(9, 5, 0)).toBe(0);
    // Monotonic: once apart, a mark never hides again as the viewer zooms in.
    for (let zoom = 0; zoom < 16; zoom += 0.25) expect(at(zoom + 0.25, 50)).toBeGreaterThanOrEqual(at(zoom, 50));
  });
});
describe("stops on the way", () => {
  const visit = (
    id: string,
    placeId: string,
    start: string,
    end: string,
    extra: Partial<import("../scripts/trips.ts").TripVisit> = {},
  ): import("../scripts/trips.ts").TripVisit => ({
    id,
    placeId,
    country: placeId.startsWith("no-") ? "NO" : "DK",
    coordinates: { "dk-bindslev": [10.19, 57.55], "no-kristiansand": [7.99, 58.15], "no-eigeroy": [5.93, 58.46], "dk-storvorde": [10.27, 56.98], "dk-skagen": [10.59, 57.72], "dk-hirtshals": [9.96, 57.59] }[placeId] as [number, number] ?? [10, 57],
    ...(start === end ? { date: start } : { dateRange: [start, end] as [string, string] }),
    ...extra,
  });
  const home = { id: "home-berlin", coordinates: [13.4, 52.5] as [number, number], since: "2024-04-25" };
  const storvorde = visit("st", "dk-storvorde", "2025-05-25", "2025-06-01");
  const bindslev = visit("b", "dk-bindslev", "2025-06-01", "2025-06-03");
  const eigeroy = visit("e", "no-eigeroy", "2025-06-03", "2025-06-07");
  const kristiansand = visit("k", "no-kristiansand", "2025-06-03", "2025-06-03");
  const skagen = visit("sk", "dk-skagen", "2025-06-01", "2025-06-01");
  it("accepts the flag on a dated day only, never with a day trip, without changing the identity", () => {
    const flagged = validateConfig({
      visits: [{ country: "NO", city: "Kristiansand", date: "2025-06-03", via: true }],
    });
    const plain = validateConfig({ visits: [{ country: "NO", city: "Kristiansand", date: "2025-06-03" }] });
    expect(flagged.visits[0].via).toBe(true);
    expect(flagged.visits[0].id).toBe(plain.visits[0].id);
    expect(() =>
      validateConfig({ visits: [{ country: "NO", city: "Kristiansand", dateRange: ["2025-06-03", "2025-06-04"], via: true }] }),
    ).toThrow(/single dated day/);
    expect(() =>
      validateConfig({ visits: [{ country: "NO", city: "Kristiansand", date: "2025-06-03", via: true, dayTrip: true }] }),
    ).toThrow(/not both/);
    expect(() => validateConfig({ visits: [{ country: "NO", date: "2025-06-03", via: true }] })).toThrow(/needs a city/);
  });
  it("lies between the stay left and the stay reached on the day both change", async () => {
    const { assignDayTrips, assignVia } = await import("../scripts/trips.ts");
    const resolve = (visits: import("../scripts/trips.ts").TripVisit[], homes = [home]) =>
      assignVia(assignDayTrips(visits, homes), homes);
    const between = (visits: ReturnType<typeof resolve>, id: string) => visits.find((v) => v.id === id)?.between;
    const chain = resolve([storvorde, bindslev, eigeroy, kristiansand, skagen]);
    expect(between(chain, "k")).toEqual(["dk-bindslev", "no-eigeroy"]);
    expect(between(chain, "sk")).toEqual(["dk-storvorde", "dk-bindslev"]);
    for (const id of ["st", "b", "e"]) expect(between(chain, id)).toBeUndefined();
    // An authored day trip on the same day keeps its base; the flag wins.
    const flagged = resolve([bindslev, eigeroy, { ...kristiansand, dayTrip: true }]);
    expect(flagged.find((v) => v.id === "k")).toMatchObject({ from: "dk-bindslev" });
    expect(between(flagged, "k")).toBeUndefined();
    // A day inside a stay is a day trip, never on the way.
    expect(between(resolve([bindslev, visit("h", "dk-hirtshals", "2025-06-02", "2025-06-02")]), "h")).toBeUndefined();
    // With a home, the first day of a journey is on the leg out and the last on the leg home.
    const out = resolve([visit("x", "dk-x", "2025-05-25", "2025-05-25"), storvorde]);
    expect(between(out, "x")).toEqual(["home-berlin", "dk-storvorde"]);
    const back = resolve([storvorde, visit("y", "dk-y", "2025-06-01", "2025-06-01")]);
    expect(between(back, "y")).toEqual(["dk-storvorde", "home-berlin"]);
    // Without a home, or with a stay a day away on the other side, the dates say a night was slept somewhere: a stop as before.
    expect(between(resolve([visit("x", "dk-x", "2025-05-25", "2025-05-25"), storvorde], []), "x")).toBeUndefined();
    const later = visit("l", "dk-l", "2025-06-02", "2025-06-05");
    expect(between(resolve([storvorde, visit("y", "dk-y", "2025-06-01", "2025-06-01"), later]), "y")).toBeUndefined();
    // The flag bridges a night in transit: the stay reached begins the day after.
    const ferry = resolve([storvorde, { ...visit("y", "dk-y", "2025-06-01", "2025-06-01"), via: true }, later]);
    expect(between(ferry, "y")).toEqual(["dk-storvorde", "dk-l"]);
    expect(() => resolve([{ ...visit("z", "dk-z", "2025-09-01", "2025-09-01"), via: true }])).toThrow(/no stay ends or begins around 2025-09-01/);
    // Never between a place and itself, never for a stay.
    expect(between(resolve([storvorde, visit("s2", "dk-storvorde", "2025-06-01", "2025-06-03"), visit("w", "dk-w", "2025-06-01", "2025-06-01")]), "w")).toBeUndefined();
  });
  it("rides with its hop, leaves the stops and the journey ID alone, and keeps the authored order", async () => {
    const { assignDayTrips, assignVia, groupTrips, routeFeatures } = await import("../scripts/trips.ts");
    const resolve = (visits: import("../scripts/trips.ts").TripVisit[]) =>
      assignVia(assignDayTrips(visits, [home]), [home]);
    const plain = groupTrips(resolve([storvorde, bindslev, eigeroy]));
    const grouped = groupTrips(resolve([storvorde, bindslev, eigeroy, kristiansand, skagen]));
    expect(grouped).toHaveLength(1);
    expect(grouped[0].trip.stops).toEqual(["dk-storvorde", "dk-bindslev", "no-eigeroy"]);
    expect(grouped[0].trip.via).toEqual([[], ["dk-skagen"], ["no-kristiansand"], []]);
    expect(grouped[0].trip.id).toBe(plain[0].trip.id);
    expect(plain[0].trip.via).toBeUndefined();
    expect(grouped[0].trip.label).toBe("Denmark and Norway, 2025");
    expect(grouped[0].visits.map((v) => v.id)).toEqual(["st", "b", "e", "sk", "k"]);
    // Two towns passed on one day follow the authored order, not the alphabet.
    const second = visit("a", "no-a", "2025-06-03", "2025-06-03", { index: 9 });
    const ordered = groupTrips(resolve([storvorde, bindslev, eigeroy, { ...kristiansand, index: 3 }, second]));
    expect(ordered[0].trip.via?.[2]).toEqual(["no-kristiansand", "no-a"]);
    // The leg out and the leg home carry their own towns.
    const legs = groupTrips(resolve([visit("x", "dk-x", "2025-05-25", "2025-05-25"), storvorde, bindslev, visit("y", "dk-y", "2025-06-03", "2025-06-03")]));
    expect(legs[0].trip.via).toEqual([["dk-x"], [], ["dk-y"]]);
    // The hop passes through the town as two arcs; the one arriving names it and its distance to the nearer neighbour.
    const coordinates = new Map<string, [number, number]>([
      ...["dk-storvorde", "dk-bindslev", "no-eigeroy", "no-kristiansand", "dk-skagen"].map(
        (id) => [id, visit("_", id, "2025-01-01", "2025-01-01").coordinates] as [string, [number, number]],
      ),
      ["home-berlin", home.coordinates],
    ]);
    const { routes } = routeFeatures(grouped, [], coordinates, [home]);
    const summary = routes.features.map((f) => [f.properties.kind, f.properties.order, f.properties.place ?? ""]);
    expect(summary).toEqual([
      ["leg", 0, ""],
      ["hop", 1, "dk-skagen"],
      ["hop", 2, ""],
      ["hop", 3, "no-kristiansand"],
      ["hop", 4, ""],
      ["leg", 5, ""],
    ]);
    const arriving = routes.features[3];
    expect(arriving.geometry.coordinates[0]).toEqual([10.19, 57.55]);
    expect(arriving.geometry.coordinates.at(-1)).toEqual([7.99, 58.15]);
    expect(arriving.properties.km).toBeGreaterThan(120);
    expect(arriving.properties.km).toBeLessThan(130);
    expect(routes.features[4].geometry.coordinates[0]).toEqual([7.99, 58.15]);
    // A lone stay's legs pass through the towns on the way there and back under its own group.
    const lone = resolve([visit("x", "dk-x", "2025-05-25", "2025-05-25"), storvorde]);
    const alone = routeFeatures([], lone, new Map([...coordinates, ["dk-x", [11, 55] as [number, number]]]), [home]);
    expect(alone.routes.features.map((f) => [f.properties.group, f.properties.kind, f.properties.place ?? ""])).toEqual([
      ["place:dk-storvorde", "leg", "dk-x"],
      ["place:dk-storvorde", "leg", ""],
      ["place:dk-storvorde", "leg", ""],
    ]);
  });
  it("publishes only the two neighbours and a count, and counts as a visit without nights", async () => {
    const { computeStats } = await import("../scripts/stats.ts");
    const { publicVisit } = await import("../scripts/config.ts");
    const resolved = [
      { id: "b", label: "Bindslev", country: "DK", city: "Bindslev", coordinates: [10.19, 57.55] as [number, number], dateRange: ["2025-06-01", "2025-06-03"] as [string, string] },
      { id: "k", label: "Kristiansand", country: "NO", city: "Kristiansand", coordinates: [7.99, 58.15] as [number, number], date: "2025-06-03", between: ["dk-bindslev", "no-eigeroy"] as [string, string] },
      { id: "e", label: "Eigersund", country: "NO", city: "Eigersund", coordinates: [5.93, 58.46] as [number, number], dateRange: ["2025-06-03", "2025-06-07"] as [string, string] },
      { id: "r", label: "Rome", country: "IT", city: "Rome", coordinates: [12.5, 41.9] as [number, number], dateRange: ["2026-10-01", "2026-10-05"] as [string, string] },
    ];
    const places = collapseVisits(resolved).map((place) => ({
      ...place,
      ...(place.city === "Kristiansand" ? { via: 1 } : {}),
    }));
    const id = (city: string) => places.find((place) => place.city === city)!.id;
    const visits = resolved.map((visit) =>
      publicVisit({ ...visit, between: visit.between ? [id("Bindslev"), id("Eigersund")] : undefined }),
    );
    expect(visits[1].between).toEqual([id("Bindslev"), id("Eigersund")]);
    const trip = { id: "t", label: "Denmark and Norway, 2025", start: "2025-06-01", end: "2025-06-07", stops: [id("Bindslev"), id("Eigersund")], via: [[], [id("Kristiansand")], []] };
    const stats = computeStats(visits, places, { trips: [trip] });
    expect(stats).toMatchObject({ visits: 4, dayTrips: 0, via: 1, nights: 10 });
    // A stop on the way lies inside its journey and never shortens the gap between trips.
    expect(stats.milestones).toContainEqual({ kind: "gap", from: id("Eigersund"), to: id("Rome"), days: 481 });
    for (const [file, text] of [
      ["visits.json", JSON.stringify(visits)],
      ["places.json", JSON.stringify(places)],
      ["trips.json", JSON.stringify([trip])],
      ["stats.json", JSON.stringify(stats)],
    ])
      expect(payloadViolations(file, text)).toEqual([]);
    expect(payloadViolations("visits.json", JSON.stringify([{ ...visits[1], road: "E39" }]))).toHaveLength(1);
    expect(payloadViolations("trips.json", JSON.stringify([{ ...trip, route: [] }]))).toHaveLength(1);
  });
  it("parses the via flag into the visit, its formatted entry and a CSV column", async () => {
    const { formatVisit, parseVisitArgs, visitFromRow } = await import("../scripts/authoring.ts");
    const { visit } = parseVisitArgs(["NO", "Kristiansand", "2025-06-03", "--via"]);
    expect(visit).toEqual({ country: "NO", city: "Kristiansand", date: "2025-06-03", via: true });
    expect(formatVisit(visit)).toContain("via: true,");
    expect(() => parseVisitArgs(["NO", "Kristiansand", "2025-06-03", "--via", "--day-trip"])).toThrow(/not both/);
    expect(
      visitFromRow({ line: 2, fields: { country: "no", city: "Kristiansand", start: "2025-06-03", end: "", via: "yes" } }),
    ).toMatchObject({ via: true });
  });
});
describe("authoring commands", () => {
  const source = `import type { Config } from "../scripts/config.ts";

const config: Config = {
  publishPrecision: "city",
  visits: [
    {
      country: "DE",
      city: "Berlin",
      date: "2024-04-25",
    },
  ],
};
export default config;
`;
  it("parses a day trip flag into the visit and its formatted entry", async () => {
    const { formatVisit, parseVisitArgs, visitFromRow } = await import("../scripts/authoring.ts");
    const { visit } = parseVisitArgs(["PL", "Swinemünde", "2026-08-12", "--day-trip"]);
    expect(visit).toEqual({ country: "PL", city: "Swinemünde", date: "2026-08-12", dayTrip: true });
    expect(formatVisit(visit)).toContain("dayTrip: true,");
    expect(() => parseVisitArgs(["PL", "Swinemünde", "2026-08-12..2026-08-13", "--day-trip"])).toThrow(/single dated day/);
    expect(
      visitFromRow({ line: 2, fields: { country: "pl", city: "Swinemünde", start: "2026-08-12", end: "", daytrip: "yes" } }),
    ).toMatchObject({ dayTrip: true });
    expect(
      visitFromRow({ line: 2, fields: { country: "pl", city: "Swinemünde", start: "2026-08-12", end: "", daytrip: "" } }).dayTrip,
    ).toBeUndefined();
  });
  it("parses arguments into a validated visit", async () => {
    const { parseVisitArgs } = await import("../scripts/authoring.ts");
    expect(parseVisitArgs(["de", "Wendisch Rietz", "2025-04-04..2025-04-06", "--trip", "Spring"]).visit).toEqual({
      country: "DE",
      city: "Wendisch Rietz",
      trip: "Spring",
      dateRange: ["2025-04-04", "2025-04-06"],
    });
    expect(parseVisitArgs(["GR", "Kalamos", "2025-04-27", "--dry-run"])).toMatchObject({ dryRun: true, geocode: true });
    expect(() => parseVisitArgs(["XX", "Nowhere", "2025-01-01"])).toThrow();
    expect(() => parseVisitArgs(["DE", "Berlin", "2025-13-01"])).toThrow();
    expect(() => parseVisitArgs(["DE", "Berlin"])).toThrow(/Usage/);
  });
  it("inserts a visit at the end of the array without touching other bytes", async () => {
    const { insertVisit } = await import("../scripts/authoring.ts");
    const result = insertVisit(source, { country: "GR", city: "Kalamos", dateRange: ["2025-04-27", "2025-05-02"] });
    const expected = source.replace(
      `      date: "2024-04-25",
    },
  ],`,
      `      date: "2024-04-25",
    },
    {
      country: "GR",
      city: "Kalamos",
      dateRange: ["2025-04-27", "2025-05-02"],
    },
  ],`,
    );
    expect(result).toBe(expected);
    // Inserting into an emptied array and into an array without a trailing comma both parse.
    const empty = insertVisit(source.replace(/visits: \[[\s\S]*?\],/, "visits: [],"), { country: "FR", city: "Paris", date: "2026-05-14" });
    expect(empty).toContain('city: "Paris"');
    const noComma = insertVisit(source.replace("    },\n  ],", "    }\n  ],"), { country: "FR", city: "Paris", date: "2026-05-14" });
    expect(noComma).toContain('    },\n    {\n      country: "FR"');
    for (const text of [result, empty, noComma])
      expect(() => validateConfig(evalConfig(text))).not.toThrow();
  });
  it("refuses duplicates by country, folded city and dates", async () => {
    const { duplicateOf } = await import("../scripts/authoring.ts");
    const config = { visits: [{ country: "SE", city: "Ödsmål", dateRange: ["2025-06-18", "2025-06-24"] as [string, string] }] };
    expect(duplicateOf(config, { country: "SE", city: "odsmal", dateRange: ["2025-06-18", "2025-06-24"] })).toBeDefined();
    expect(duplicateOf(config, { country: "SE", city: "Ödsmål", date: "2025-06-18" })).toBeUndefined();
  });
  it("reads quoted CSV rows into visits with line numbers", async () => {
    const { parseCsv, visitFromRow } = await import("../scripts/authoring.ts");
    const rows = parseCsv('country,city,start,end,label,trip\r\nde,"Wendisch Rietz",2025-04-04,2025-04-06,,\nGR,Kalamos,2025-04-27,,,"Spring, 2025"\n\n');
    expect(rows.map((row) => row.line)).toEqual([2, 3]);
    expect(visitFromRow(rows[0])).toEqual({ country: "DE", city: "Wendisch Rietz", dateRange: ["2025-04-04", "2025-04-06"] });
    expect(visitFromRow(rows[1])).toEqual({ country: "GR", city: "Kalamos", date: "2025-04-27", trip: "Spring, 2025" });
    expect(() => visitFromRow({ line: 9, fields: { country: "GR", city: "", start: "2025-01-01" } })).toThrow(/line 9/);
  });
  it("reads semicolon-separated CSV rows", async () => {
    const { parseCsv, visitFromRow } = await import("../scripts/authoring.ts");
    const rows = parseCsv('country;city;start;end;label;trip\r\nde;"Wendisch Rietz";2025-04-04;2025-04-06;;\nGR;Kalamos;2025-04-27;;;"Spring; 2025"\n');
    expect(rows.map((row) => row.line)).toEqual([2, 3]);
    expect(visitFromRow(rows[0])).toEqual({ country: "DE", city: "Wendisch Rietz", dateRange: ["2025-04-04", "2025-04-06"] });
    expect(visitFromRow(rows[1])).toEqual({ country: "GR", city: "Kalamos", date: "2025-04-27", trip: "Spring; 2025" });
  });
  it("keeps a quoted line break inside one CSV field", async () => {
    const { parseCsv, visitFromRow } = await import("../scripts/authoring.ts");
    const rows = parseCsv('country,city,start,label\nDE,Berlin,2025-05-01,"first\nsecond"\nGR,Kalamos,2025-05-03,plain\n');
    expect(rows).toHaveLength(2);
    expect(rows[0].fields.label).toBe("first\nsecond");
    expect(rows[1].line).toBe(4);
    expect(visitFromRow(rows[1])).toEqual({ country: "GR", city: "Kalamos", date: "2025-05-03", label: "plain" });
  });
  it("keeps a quote inside a plain CSV value from joining rows", async () => {
    const { parseCsv } = await import("../scripts/authoring.ts");
    const rows = parseCsv('country,city,start,label\nDE,Berlin,2025-05-01,Room 5" north\nGR,Kalamos,2025-05-03,\nPL,Gdansk,2025-05-05,Room 7" south\n');
    expect(rows.map((row) => row.line)).toEqual([2, 3, 4]);
    expect(rows.map((row) => row.fields.label)).toEqual(['Room 5" north', "", 'Room 7" south']);
  });
  it("refuses a CSV whose quoted field is never closed", async () => {
    const { parseCsv } = await import("../scripts/authoring.ts");
    expect(() => parseCsv('country,city,start,label\nDE,Berlin,2025-05-01,"Spring\nGR,Kalamos,2025-05-03,\nPL,Gdansk,2025-05-05,\n')).toThrow(/line 2/);
  });
  it("refuses a CSV whose unclosed quote is closed by a later quoted value", async () => {
    const { parseCsv } = await import("../scripts/authoring.ts");
    expect(() => parseCsv('country,city,start,label\nDE,Berlin,2025-05-01,"Spring\nGR,Kalamos,2025-05-03,"Summer"\nPL,Gdansk,2025-05-05,\n')).toThrow(/line 2/);
  });
  it("allows spaces after a closing CSV quote", async () => {
    const { parseCsv } = await import("../scripts/authoring.ts");
    const rows = parseCsv('country,city,start,label\nDE,"Berlin" ,2025-05-01,"Spring"  \nGR,Kalamos,2025-05-03,"Summer"');
    expect(rows.map((row) => [row.fields.city, row.fields.label])).toEqual([["Berlin", "Spring"], ["Kalamos", "Summer"]]);
  });
  it("names the columns found when a required CSV column is missing", async () => {
    const { parseCsv, visitFromRow } = await import("../scripts/authoring.ts");
    const rows = parseCsv("country\tcity\tstart\nDE\tBerlin\t2025-05-01\n");
    expect(() => visitFromRow(rows[0])).toThrow(/columns found: country\tcity\tstart/);
  });
});
function evalConfig(text: string): unknown {
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(`${js.replace(/export default config;\s*$/, "")}\nreturn config;`)();
}

describe("day and night themes", () => {
  const isLight: ExpressionSpecification = ["==", ["to-string", ["global-state", "theme"]], "light"];
  it("switches differing colours at the leaf, inside zoom interpolation", () => {
    const dark = { "fill-color": ["interpolate", ["linear"], ["zoom"], 0, "#080f18", 6, "#121c27"], "fill-opacity": 0.5 };
    const light = { "fill-color": ["interpolate", ["linear"], ["zoom"], 0, "#d3dce4", 6, "#121c27"], "fill-opacity": 0.5 };
    const merged = mergeThemes(dark, light, isLight) as Record<string, unknown[]>;
    expect(merged["fill-color"].slice(0, 3)).toEqual(["interpolate", ["linear"], ["zoom"]]);
    expect(merged["fill-color"][4]).toEqual(["case", isLight, "#d3dce4", "#080f18"]);
    expect(merged["fill-color"][6]).toBe("#121c27");
    expect(merged["fill-opacity"]).toBe(0.5);
  });
  it("refuses palettes that differ in anything but colour", () => {
    expect(() => mergeThemes({ "line-width": 1 }, { "line-width": 2 }, isLight)).toThrow(/line-width/);
  });
  it("evaluates each palette from the theme global state", () => {
    // The generated style itself is gated in verification/style.ts, after the build.
    const merged = mergeThemes("#080f18", "#d3dce4", isLight);
    const colour = (theme?: string) => {
      const parsed = expression.createExpression(merged, "merged", null, theme ? { theme } : {});
      if (parsed.result === "error") throw new Error(JSON.stringify(parsed.value));
      return String(parsed.value.evaluate({ zoom: 2 }));
    };
    expect(colour("dark")).toBe(colour());
    expect(colour("light")).not.toBe(colour("dark"));
  });
  it("seeds a sparse, repeatable starfield", () => {
    const stars = starfield();
    expect(starfield()).toEqual(stars);
    expect(stars.length).toBe(105);
    expect(stars.filter((star) => star.a < 0.4).length / stars.length).toBeGreaterThan(0.6);
    expect(stars.every((star) => star.x >= 0 && star.x < starTile && star.r <= 1.25)).toBe(true);
  });
  it("fades stars as the globe fills the view", () => {
    expect(starOpacity(1.8)).toBe(1);
    expect(starOpacity(2.75)).toBeCloseTo(0.5);
    expect(starOpacity(4)).toBe(0);
  });
  it("sizes the halo to the globe's visible limb", () => {
    // Measured on the 1440×900 overview: the limb spans x ≈ 439–1001.
    expect(globeRadius(1.8, 35, 900, 36.87)).toBeCloseTo(281, -1);
    expect(globeRadius(3, 0, 900, 36.87)).toBeGreaterThan(globeRadius(2, 0, 900, 36.87));
  });
});
describe("archive source", () => {
  const url = "https://tiles.example/basemap.pmtiles";
  const slice = () => new Response(new Uint8Array(4), { status: 206 });
  const whole = () => new Response(new Uint8Array(64), { status: 200, headers: { "Content-Length": "64" } });
  const answering = (...answers: (() => Response)[]) => {
    const requests: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests.push(init);
      return answers[Math.min(requests.length, answers.length) - 1]!();
    });
    return requests;
  };
  afterEach(() => vi.unstubAllGlobals());
  it("reads past the HTTP cache in every browser", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    for (const userAgent of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
    ]) {
      vi.stubGlobal("navigator", { userAgent });
      const requests = answering(slice);
      await new ArchiveSource(url, 0).getBytes(0, 4);
      expect(requests.map((request) => request.cache), userAgent).toEqual(["no-store"]);
    }
  });
  it("asks again when a range is answered with the whole archive", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const requests = answering(whole, () => new Response(null), slice);
    const { data } = await new ArchiveSource(url, 0).getBytes(0, 4);
    expect(data.byteLength).toBe(4);
    const ranged = requests.filter((request) => request.method !== "HEAD");
    expect(ranged.map((request) => request.cache)).toEqual(["no-store", "reload"]);
    // The rejected body is the whole archive; its download must stop.
    expect(ranged.map((request) => request.signal!.aborted)).toEqual([true, false]);
  });
  /** A host that redirects, seen through WebKit: a ranged GET loses its header on the way. */
  const redirecting = () => {
    const requests: string[] = [];
    let signed = 0;
    const host = { requests, valid: () => `https://cdn.example/${signed}`, expire: () => void signed++ };
    vi.stubGlobal("fetch", async (asked: string, init: RequestInit) => {
      requests.push(`${init.method ?? "GET"} ${asked}`);
      if (init.method === "HEAD")
        return Object.defineProperty(new Response(null), "url", { value: host.valid() });
      if (asked === url) return whole();
      return asked === host.valid() ? slice() : new Response(null, { status: 403 });
    });
    return host;
  };
  it("goes behind the redirect that lost the range, and stays there", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const host = redirecting();
    const source = new ArchiveSource(url, 0);
    await Promise.all([source.getBytes(0, 4), source.getBytes(4, 4)]);
    await source.getBytes(8, 4);
    expect(host.requests).toEqual([
      `GET ${url}`, `GET ${url}`, `HEAD ${url}`,
      "GET https://cdn.example/0", "GET https://cdn.example/0", "GET https://cdn.example/0",
    ]);
    // PMTiles and MapLibre know the archive by its published address.
    expect(source.getKey()).toBe(url);
  });
  it("looks the address up again once the signed one expires", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const host = redirecting();
    const source = new ArchiveSource(url, 0);
    await source.getBytes(0, 4);
    host.expire();
    host.requests.length = 0;
    expect((await source.getBytes(4, 4)).data.byteLength).toBe(4);
    expect(host.requests).toEqual(["GET https://cdn.example/0", `HEAD ${url}`, "GET https://cdn.example/1"]);
  });
  it("asks the same address again when the network drops a request", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const requests = answering(
      () => { throw new TypeError("Failed to fetch"); },
      () => new Response(null, { status: 503 }),
      slice,
    );
    const source = new ArchiveSource(url, 0);
    expect((await source.getBytes(0, 4)).data.byteLength).toBe(4);
    expect(requests.map((request) => request.cache)).toEqual(["no-store", "no-store", "no-store"]);
    const down = answering(() => { throw new TypeError("Failed to fetch"); });
    await expect(source.getBytes(0, 4)).rejects.toThrow("Failed to fetch");
    expect(down).toHaveLength(3);
  });
  it("gives up after three whole answers and never repeats other failures", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const persistent = answering(whole);
    await expect(new ArchiveSource(url, 0).getBytes(0, 4)).rejects.toThrow("Byte Serving");
    expect(persistent.filter((request) => request.method !== "HEAD")).toHaveLength(3);
    const missing = answering(() => new Response(null, { status: 404 }));
    await expect(new ArchiveSource(url, 0).getBytes(0, 4)).rejects.toThrow("404");
    expect(missing).toHaveLength(1);
  });
  it("stops asking once the tile is no longer wanted", async () => {
    const { ArchiveSource } = await import("../src/map/archive.ts");
    const tile = new AbortController();
    const requests = answering(() => {
      tile.abort();
      return whole();
    });
    await expect(new ArchiveSource(url, 0).getBytes(0, 4, tile.signal)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});
describe("patience between attempts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("waits its time, or until back online, asked to, or no longer needed", async () => {
    const { createPatience } = await import("../src/map/patience.ts");
    vi.useFakeTimers();
    const browser = new EventTarget();
    vi.stubGlobal("addEventListener", browser.addEventListener.bind(browser));
    const gone = new AbortController();
    const patience = createPatience(gone.signal);
    let over = 0;
    let early = 0;
    const wait = () =>
      void patience.pause(1000).then((woken) => {
        over++;
        if (woken) early++;
      });
    wait();
    await vi.advanceTimersByTimeAsync(999);
    expect(over).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(1);
    for (const end of [() => browser.dispatchEvent(new Event("online")), patience.wake, () => gone.abort()]) {
      const before = over;
      wait();
      wait();
      end();
      await vi.advanceTimersByTimeAsync(0);
      expect(over).toBe(before + 2);
    }
    expect(early).toBe(6);
    expect(vi.getTimerCount()).toBe(0);
  });
});
describe("service worker", () => {
  it("is a new worker whenever a file it keeps changes, whatever the file is called", async () => {
    const { serviceWorkerFor } = await import("../scripts/service-worker.ts");
    const { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const site = mkdtempSync(`${(await import("node:os")).tmpdir()}/atlas-shell-`);
    try {
      cpSync("public/fonts", `${site}/fonts`, { recursive: true });
      for (const folder of ["assets", "icons", "sprites", "tiles", "glyphs/Noto Sans Regular"])
        mkdirSync(`${site}/${folder}`, { recursive: true });
      const kept = [
        "index.html", "favicon.svg", "manifest.webmanifest", "icons/icon-192.png",
        "sprites/light.json", "glyphs/Noto Sans Regular/0-255.pbf", "assets/index-abc.js",
      ];
      for (const file of [...kept, "tiles/basemap.pmtiles", "fonts/OFL.txt"]) writeFileSync(`${site}/${file}`, "aaaa");
      const before = serviceWorkerFor(site);
      expect(serviceWorkerFor(site)).toBe(before);
      expect(before).toContain('"fonts/fraunces.woff2"');
      expect(before).not.toMatch(/"tiles\/|\.txt"/);
      // One byte, so neither a name nor a size gives it away.
      const flip = (file: string) => {
        const original = readFileSync(`${site}/${file}`);
        const changed = Buffer.from(original);
        changed[changed.length - 1] ^= 1;
        writeFileSync(`${site}/${file}`, changed);
        const worker = serviceWorkerFor(site);
        writeFileSync(`${site}/${file}`, original);
        return worker;
      };
      for (const file of ["fonts/fraunces.woff2", ...kept]) expect(flip(file), file).not.toBe(before);
      // What the worker never keeps does not make every visitor fetch the shell again.
      for (const file of ["tiles/basemap.pmtiles", "fonts/OFL.txt"]) expect(flip(file), file).toBe(before);
    } finally {
      rmSync(site, { recursive: true, force: true });
    }
  });
  it("answers remote archive requests itself, and leaves other hosts alone", async () => {
    const { serviceWorkerSource } = await import("../scripts/service-worker.ts");
    const listeners: Record<string, (event: unknown) => void> = {};
    const passedOn: unknown[] = [];
    const self = {
      registration: { scope: "https://atlas.example/" },
      addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] = listener),
    };
    new Function("self", "caches", "fetch", serviceWorkerSource([], "test"))(self, {}, (request: unknown) => {
      passedOn.push(request);
      return Promise.resolve(new Response());
    });
    const answered = (address: string) => {
      const request = new Request(address, { headers: { Range: "bytes=0-3" } });
      const respondWith = vi.fn();
      listeners.fetch!({ request, respondWith });
      return { request, calls: respondWith.mock.calls.length };
    };
    const archive = answered("https://tiles.example/basemap.pmtiles");
    expect(archive.calls).toBe(1);
    expect(passedOn).toEqual([archive.request]);
    expect(answered("https://cdn.example/signed").calls).toBe(0);
  });
});
