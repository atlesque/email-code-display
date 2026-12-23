import { decrypt, encrypt } from "./security";
import type { Provider } from "./providers";
// One row per checked email, plus one per hour of a failing inbox. The payload
// holds email details and codes, so it is encrypted like the codes themselves.
export type Outcome = "code" | "none" | "ai_failed" | "mailbox_failed";
export type LogPayload = {
  subject?: string;
  from?: string;
  receivedAt?: number;
  url?: string;
  code?: string;
  source?: "ai" | "rules";
  model?: string;
  note?: string;
  error?: string;
  detail?: string;
  push?: string;
  pushFailed?: boolean;
};
const problem = (p: LogPayload) => (p.error || p.pushFailed ? 1 : 0);
export const LOG_RETENTION_MS = 7 * 24 * 3600000;
const PAGE = 50;
export async function logStatement(
  env: Env,
  id: string,
  accountId: string,
  outcome: Outcome,
  payload: LogPayload,
): Promise<D1PreparedStatement> {
  return env.DB.prepare(
    "INSERT INTO logs(id,account_id,outcome,payload,problem,checked_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET outcome=excluded.outcome,payload=excluded.payload,problem=excluded.problem,checked_at=excluded.checked_at,count=count+1",
  ).bind(
    id,
    accountId,
    outcome,
    await encrypt(payload, env.ENCRYPTION_KEY),
    problem(payload),
    Date.now(),
  );
}
export async function setLogPayload(
  env: Env,
  id: string,
  payload: LogPayload,
): Promise<void> {
  await env.DB.prepare("UPDATE logs SET payload=?,problem=? WHERE id=?")
    .bind(await encrypt(payload, env.ENCRYPTION_KEY), problem(payload), id)
    .run();
}
export async function readLogs(
  env: Env,
  filter: { account?: string; outcome?: string; before?: number },
) {
  const where = ["l.checked_at<?"],
    values: (string | number)[] = [filter.before || Number.MAX_SAFE_INTEGER];
  if (filter.account) {
    where.push("l.account_id=?");
    values.push(filter.account);
  }
  if (filter.outcome === "problems") where.push("l.problem=1");
  else if (filter.outcome === "codes") where.push("l.outcome='code'");
  const rows = await env.DB.prepare(
    `SELECT l.id,l.outcome,l.payload,l.checked_at,l.count,a.email,a.provider FROM logs l JOIN accounts a ON a.id=l.account_id WHERE ${where.join(" AND ")} ORDER BY l.checked_at DESC LIMIT ${PAGE + 1}`,
  )
    .bind(...values)
    .all<{
      id: string;
      outcome: Outcome;
      payload: string;
      checked_at: number;
      count: number;
      email: string;
      provider: Provider;
    }>();
  const entries = await Promise.all(
    rows.results.slice(0, PAGE).map(async (row) => ({
      ...(await decrypt<LogPayload>(row.payload, env.ENCRYPTION_KEY).catch(
        () => ({ note: "This entry can't be decrypted." }) as LogPayload,
      )),
      id: row.id,
      outcome: row.outcome,
      checkedAt: row.checked_at,
      count: row.count,
      account: row.email,
      provider: row.provider,
    })),
  );
  return { entries, more: rows.results.length > PAGE };
}
