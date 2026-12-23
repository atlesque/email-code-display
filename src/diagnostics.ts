import { activeModel, recordHealth, testModel } from "./ai";
import { validateExtraction } from "./extraction";
import { access, emailAddress, type Account } from "./providers";
import { mailboxError } from "./poll";
export type Check = {
  name: string;
  ok: boolean;
  text: string;
  detail?: string;
};
async function checkModel(env: Env): Promise<Check> {
  const model = await activeModel(env);
  const result = await testModel(
    env,
    model,
    (answer, mail) => validateExtraction(answer, mail)?.code ?? null,
  );
  await recordHealth(
    env,
    model,
    result.ok ? undefined : { message: result.error!, detail: result.detail },
  );
  return {
    name: "AI model " + model,
    ok: result.ok,
    text: result.ok
      ? `Read both test emails correctly in ${(result.ms / 1000).toFixed(1)} s.`
      : result.error!,
    detail: result.detail,
  };
}
async function checkInbox(account: Account, env: Env): Promise<Check> {
  try {
    await emailAddress(account.provider, await access(account, env));
    return { name: account.email, ok: true, text: "The inbox can be read." };
  } catch (error) {
    return { name: account.email, ok: false, text: mailboxError(error) };
  }
}
// Reaches the server without publishing, so nothing lands on a clipboard.
async function checkNtfy(env: Env): Promise<Check> {
  const name = "ntfy push";
  const base = env.NTFY_URL?.trim();
  if (!base) return { name, ok: true, text: "Not set up." };
  try {
    const response = await fetch(base.replace(/\/*$/, "/v1/health"), {
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    return response.ok
      ? { name, ok: true, text: "The server is up." }
      : {
          name,
          ok: false,
          text: `The server answered HTTP ${response.status}.`,
        };
  } catch {
    return { name, ok: false, text: "The server did not respond." };
  }
}
export async function diagnose(env: Env): Promise<Check[]> {
  const accounts = await env.DB.prepare(
    "SELECT * FROM accounts ORDER BY provider,email",
  ).all<Account>();
  return Promise.all([
    checkModel(env),
    ...accounts.results.map((a) => checkInbox(a, env)),
    checkNtfy(env),
  ]);
}
