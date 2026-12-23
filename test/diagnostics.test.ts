import { env, exports } from "cloudflare:workers";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { aiError, modelInfo } from "../src/ai";
import samples from "../src/samples.json";
import { candidates, ruleExtraction } from "../src/extraction";
import { poll } from "../src/poll";
import { encrypt } from "../src/security";
import schema1 from "../migrations/0001.sql?raw";
import schema2 from "../migrations/0002.sql?raw";
import schema3 from "../migrations/0003.sql?raw";
const origin = "https://codes.atlesque.dev";
let headers: Record<string, string>;
let jwk: object;
let emailText = "";
let mailboxStatus = 200;
beforeAll(async () => {
  for (const statement of (schema1 + schema2 + schema3).split(";"))
    if (statement.trim()) await env.DB.prepare(statement).run();
  const pair = await generateKeyPair("RS256");
  jwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: "test",
    alg: "RS256",
    use: "sig",
  };
  const now = Math.floor(Date.now() / 1000);
  headers = {
    Origin: origin,
    "Cf-Access-Jwt-Assertion": await new SignJWT({
      email: env.ACCESS_EMAIL,
      iss: env.ACCESS_TEAM_DOMAIN,
      aud: env.ACCESS_AUD,
      iat: now,
      exp: now + 3600,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .sign(pair.privateKey),
  };
});
// One Gmail account whose inbox holds a single email with `emailText`.
beforeEach(async () => {
  for (const table of [
    "codes",
    "accounts",
    "settings",
    "logs",
    "processed",
    "leases",
    "benchmarks",
  ])
    await env.DB.prepare("DELETE FROM " + table).run();
  mailboxStatus = 200;
  await env.DB.prepare(
    "INSERT INTO accounts(id,provider,email,token,connected_at) VALUES('acct','gmail','inbox',?,?)",
  )
    .bind(
      await encrypt(
        {
          access_token: "gmail-token",
          refresh_token: "refresh",
          expires_at: Date.now() + 3600000,
        },
        env.ENCRYPTION_KEY,
      ),
      Date.now() - 60000,
    )
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/cdn-cgi/access/certs"))
      return Response.json({ keys: [jwk] });
    if (!url.startsWith("https://gmail.googleapis.com/"))
      throw new Error("Unexpected network request");
    if (mailboxStatus !== 200)
      return new Response(null, { status: mailboxStatus });
    if (url.includes("/messages?"))
      return Response.json({ messages: [{ id: "m0" }] });
    return Response.json({
      id: "m0",
      internalDate: String(Date.now()),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "Example" },
          { name: "Subject", value: "Secret subject" },
        ],
        body: { data: btoa(emailText) },
      },
    });
  });
});
afterEach(() => vi.restoreAllMocks());
async function call(path: string, body?: unknown, extra = {}) {
  return exports.default.fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: { ...headers, ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function get<T>(path: string): Promise<T> {
  return (await call(path)).json() as Promise<T>;
}
const logs = async (query = "") =>
  (await get<{ entries: Record<string, unknown>[] }>("/api/logs" + query))
    .entries;
const answer = (value: unknown) =>
  ({ choices: [{ message: { content: JSON.stringify(value) } }] }) as never;
describe("detection", () => {
  it("reads a labelled confirmation code on its own line", () =>
    expect(
      ruleExtraction({
        id: "m",
        subject: "Use 198813 to confirm your account",
        from: "Example",
        text: "10:26:07 AM (CET)\n\nUse this confirmation code:\n198813\n\nIt expires in 5 minutes.",
        receivedAt: 0,
      })?.code,
    ).toBe("198813"));
  it("names the cause of common AI failures", () => {
    expect(aiError(new Error("4006: daily free allocation used")).kind).toBe(
      "quota",
    );
    expect(aiError(new Error("3040: Capacity exceeded")).kind).toBe("busy");
    expect(aiError(new Error("something else")).kind).toBe("error");
  });
});
describe("activity log", () => {
  it("reports a retired model and the email it affected", async () => {
    vi.spyOn(env.AI, "run").mockRejectedValue(
      new Error("5028: Model has been deprecated"),
    );
    emailText = "Enter 736152 to continue.";
    await poll(env);
    const entries = await logs("?outcome=problems");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      outcome: "ai_failed",
      account: "inbox",
      subject: "Secret subject",
      model: env.AI_MODEL,
      error: "Cloudflare has retired this model. Choose another one.",
    });
    expect(entries[0].url).toContain("#all/m0");
    const { aiHealth } = await get<{
      aiHealth: { ok: boolean; detail: string };
    }>("/api/status");
    expect(aiHealth.ok).toBe(false);
    expect(aiHealth.detail).toContain("deprecated");
    const row = await env.DB.prepare("SELECT payload FROM logs").first<{
      payload: string;
    }>();
    expect(row!.payload).not.toContain("Secret");
  });
  it("still finds a labelled code when the model fails, and flags it", async () => {
    vi.spyOn(env.AI, "run").mockRejectedValue(new Error("offline"));
    emailText = "Your confirmation code: 736152";
    await poll(env);
    expect(await logs("?outcome=problems")).toMatchObject([
      { outcome: "code", code: "736152", source: "rules" },
    ]);
  });
  it("logs found codes and emails the model turned down", async () => {
    const ai = vi
      .spyOn(env.AI, "run")
      .mockResolvedValue(
        answer({ is_access_code: true, code: "736152", confidence: 1 }),
      );
    emailText = "Enter 736152 to continue.";
    await poll(env);
    expect(await logs()).toMatchObject([{ outcome: "code", code: "736152" }]);
    expect(await logs("?outcome=problems")).toEqual([]);
    expect(await logs("?account=other")).toEqual([]);
    await env.DB.prepare("DELETE FROM processed").run();
    ai.mockResolvedValue(
      answer({ is_access_code: false, code: null, confidence: 1 }),
    );
    await poll(env);
    expect(await logs()).toMatchObject([
      { outcome: "none", note: "The model decided this is not a login code." },
    ]);
  });
  it("counts repeated inbox failures on one entry", async () => {
    mailboxStatus = 503;
    await poll(env);
    await poll(env);
    const entries = await logs();
    expect(entries.length).toBeLessThanOrEqual(2);
    expect(entries.reduce((n, e) => n + Number(e.count), 0)).toBe(2);
    expect(entries[0].error).toBe("The mail provider answered HTTP 503.");
  });
  it("removes an inbox's activity when it is disconnected", async () => {
    emailText = "Hello";
    await poll(env);
    expect(await logs()).toHaveLength(1);
    await call("/api/accounts/disconnect", { id: "acct" });
    const row = await env.DB.prepare("SELECT count(*) n FROM logs").first<{
      n: number;
    }>();
    expect(row!.n).toBe(0);
  });
});
describe("model choice", () => {
  const model = (name: string, input?: number, output?: number) => ({
    name,
    properties:
      input === undefined
        ? []
        : [
            {
              property_id: "price",
              value: [
                { unit: "per M input tokens", price: input },
                { unit: "per M output tokens", price: output },
              ],
            },
          ],
  });
  const mockModels = (list: unknown[]) =>
    vi
      .spyOn(env.AI, "models")
      .mockResolvedValue(list as unknown as AiModelsSearchObject[]);
  it("lists models cheapest first and hides retired ones", async () => {
    mockModels([
      model("@cf/a/pricey", 1, 2),
      model("@cf/c/unpriced"),
      model("@cf/b/cheap", 0.1, 0.3),
      {
        name: "@cf/d/old",
        properties: [
          { property_id: "planned_deprecation_date", value: "2020-01-01" },
        ],
      },
    ]);
    const { models } = await get<{
      models: { id: string; cost: number | null }[];
    }>("/api/models");
    expect(models.map((m) => m.id)).toEqual([
      "@cf/b/cheap",
      "@cf/a/pricey",
      "@cf/c/unpriced",
    ]);
    expect(models[0].cost).toBeCloseTo(0.115);
  });
  it("reads prices the binding returns as a JSON string", () =>
    expect(
      modelInfo({
        name: "@cf/x",
        properties: [
          {
            property_id: "price",
            value: '[{"unit":"per M input tokens","price":0.2}]',
          },
        ],
      }).inputPrice,
    ).toBe(0.2));
  it("switches only to a listed model that passes the test emails", async () => {
    mockModels([model("@cf/b/cheap", 0.1, 0.3)]);
    const ai = vi
      .spyOn(env.AI, "run")
      .mockRejectedValue(new Error("5006: Bad input"));
    const active = async () =>
      (await get<{ model: string }>("/api/status")).model;
    const choose = async (id: string, extra = {}) =>
      (await call("/api/models", { model: id }, extra)).status;
    expect(await choose("@cf/unknown")).toBe(400);
    expect(await choose("@cf/b/cheap")).toBe(422);
    expect(await active()).toBe(env.AI_MODEL);
    ai.mockImplementation((async (
      _model: string,
      input: { messages: { content: string }[]; chat_template_kwargs?: object },
    ) => {
      // Like Mistral models, refuse the thinking option.
      if (input.chat_template_kwargs)
        throw new Error("chat_template is not supported");
      const code = input.messages[1].content.includes("482913");
      return {
        response: {
          is_access_code: code,
          code: code ? "482913" : null,
          confidence: 1,
        },
      };
    }) as never);
    expect(await choose("@cf/b/cheap")).toBe(200);
    expect(await active()).toBe("@cf/b/cheap");
  });
});
describe("benchmark", () => {
  type Saved = {
    benchmarks: Record<
      string,
      {
        score: number;
        total: number;
        outdated: boolean;
        misses: { name: string; expected: string | null; got: string | null }[];
      }
    >;
  };
  const id = "@cf/b/cheap";
  beforeEach(() => {
    vi.spyOn(env.AI, "models").mockResolvedValue([
      { name: id, properties: [] },
    ] as unknown as AiModelsSearchObject[]);
  });
  it("uses samples that would reach the model, half of them with a code", () => {
    expect(samples).toHaveLength(20);
    expect(samples.filter((s) => s.code)).toHaveLength(10);
    for (const s of samples) {
      const found = candidates({
        id: "s",
        from: "",
        subject: s.subject,
        text: s.text,
        receivedAt: 0,
      });
      expect(found.length, s.name).toBeGreaterThan(0);
      if (s.code) expect(found, s.name).toContain(s.code);
    }
  });
  it("saves the score with each mistake and marks it outdated later", async () => {
    // Right on everything, except that it falls for one invoice.
    vi.spyOn(env.AI, "run").mockImplementation((async (
      _model: string,
      input: { messages: { content: string }[] },
    ) => {
      const { subject } = JSON.parse(input.messages[1].content);
      const sample = samples.find((s) => s.subject === subject)!;
      const code = sample.name === "Invoice" ? "20261187" : sample.code;
      return {
        response: { is_access_code: Boolean(code), code, confidence: 1 },
      };
    }) as never);
    expect((await call("/api/benchmark", { model: id })).status).toBe(200);
    const saved = async () => (await get<Saved>("/api/models")).benchmarks[id];
    expect(await saved()).toMatchObject({
      score: 19,
      total: 20,
      outdated: false,
      misses: [{ name: "Invoice", expected: null, got: "20261187" }],
    });
    await env.DB.prepare("UPDATE benchmarks SET setup='old'").run();
    expect((await saved()).outdated).toBe(true);
  });
  it("saves no score when Cloudflare refuses the calls", async () => {
    vi.spyOn(env.AI, "run").mockRejectedValue(
      new Error("4006: daily free allocation used"),
    );
    expect((await call("/api/benchmark", { model: id })).status).toBe(422);
    expect((await get<Saved>("/api/models")).benchmarks).toEqual({});
  });
});
describe("protection", () => {
  it("serves none of it without the owner's sign-in or from another site", async () => {
    for (const path of [
      "/api/logs",
      "/api/models",
      "/api/diagnostics",
      "/api/benchmark",
    ])
      for (const method of ["GET", "POST"])
        expect(
          (
            await exports.default.fetch(origin + path, {
              method,
              headers: { Origin: origin, Authorization: "Bearer anything" },
            })
          ).status,
        ).toBe(401);
    for (const path of ["/api/models", "/api/diagnostics", "/api/benchmark"])
      expect(
        (await call(path, {}, { Origin: "https://evil.example" })).status,
      ).toBe(403);
  });
  it("diagnoses the model and each inbox", async () => {
    vi.spyOn(env.AI, "run").mockRejectedValue(
      new Error("5028: Model has been deprecated"),
    );
    mailboxStatus = 401;
    const { checks } = (await (await call("/api/diagnostics", {})).json()) as {
      checks: { ok: boolean; text: string }[];
    };
    expect(checks.map((c) => [c.ok, c.text])).toEqual([
      [false, "Cloudflare has retired this model. Choose another one."],
      [false, "The sign-in for this inbox has expired. Connect it again."],
      [true, "Not set up."],
    ]);
  });
});
