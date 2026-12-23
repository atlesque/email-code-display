import { aiError, classify, INSTRUCTION, type AiError } from "./ai";
import { validateExtraction, type Mail } from "./extraction";
import { digest } from "./security";
import samples from "./samples.json";
// Scores a model on synthetic emails, half of them without a login code.
const PARALLEL = 5;
export type Miss = {
  name: string;
  expected: string | null;
  got: string | null;
  error?: string;
};
export type Benchmark = {
  score: number;
  total: number;
  // Average time per email.
  ms: number;
  misses: Miss[];
};
// Changes with the samples or the prompt, which makes saved scores outdated.
const setup = () => digest(INSTRUCTION + JSON.stringify(samples));
export async function runBenchmark(
  env: Env,
  model: string,
): Promise<Benchmark> {
  const misses: (Miss | null)[] = samples.map(() => null);
  let next = 0,
    time = 0,
    failure: AiError | undefined;
  const work = async () => {
    while (next < samples.length && !failure) {
      const index = next++,
        sample = samples[index],
        started = Date.now();
      const mail: Mail = {
        id: "benchmark",
        from: "Example <no-reply@example.com>",
        subject: sample.subject,
        text: sample.text,
        receivedAt: 0,
      };
      const miss = { name: sample.name, expected: sample.code };
      try {
        const answer = await classify(env, model, mail);
        const got = validateExtraction(answer, mail)?.code ?? null;
        if (got !== sample.code) misses[index] = { ...miss, got };
      } catch (e) {
        const error = aiError(e);
        // Slow or malformed answers count against the model. Anything else
        // says nothing about how well it reads emails, so no score is saved.
        if (error.kind !== "timeout" && error.kind !== "unreadable") {
          failure = error;
          return;
        }
        misses[index] = { ...miss, got: null, error: error.message };
      }
      time += Date.now() - started;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  if (failure) throw failure;
  const wrong = misses.filter((m) => m !== null);
  const result: Benchmark = {
    score: samples.length - wrong.length,
    total: samples.length,
    ms: Math.round(time / samples.length),
    misses: wrong,
  };
  await env.DB.prepare(
    "INSERT INTO benchmarks(model,setup,result,ran_at) VALUES(?,?,?,?) ON CONFLICT(model) DO UPDATE SET setup=excluded.setup,result=excluded.result,ran_at=excluded.ran_at",
  )
    .bind(model, await setup(), JSON.stringify(result), Date.now())
    .run();
  return result;
}
export async function savedBenchmarks(
  env: Env,
): Promise<Record<string, Benchmark & { ranAt: number; outdated: boolean }>> {
  const current = await setup();
  const rows = await env.DB.prepare("SELECT * FROM benchmarks").all<{
    model: string;
    setup: string;
    result: string;
    ran_at: number;
  }>();
  return Object.fromEntries(
    rows.results.map((row) => [
      row.model,
      {
        ...(JSON.parse(row.result) as Benchmark),
        ranAt: row.ran_at,
        outdated: row.setup !== current,
      },
    ]),
  );
}
