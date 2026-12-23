import { access, messages, type Account } from "./providers";
import { extract } from "./extraction";
import { encrypt } from "./security";
import { notifyNtfy } from "./ntfy";
import {
  LOG_RETENTION_MS,
  logStatement,
  setLogPayload,
  type LogPayload,
} from "./log";
// "unwatched" skips accounts with live push, for the cron's fallback check.
export type PollScope = "all" | "unwatched";
// A check requested while another runs is not dropped: the running check
// sees the newer request after it releases the lease and checks again.
export async function poll(env: Env, scope: PollScope = "all"): Promise<void> {
  for (;;) {
    const requested = Date.now();
    await env.DB.prepare(
      "INSERT INTO settings(key,value) VALUES('poll_requested',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
      .bind(String(requested))
      .run();
    if (!(await check(env, scope))) return;
    const latest = await env.DB.prepare(
      "SELECT value FROM settings WHERE key='poll_requested'",
    ).first<{ value: string }>();
    if (!(Number(latest?.value) > requested)) return;
    scope = "all";
  }
}
// Push and cron checks run in waitUntil(), which Cloudflare cancels about 30 s
// after the response. A cancelled check never reaches its finally block, so the
// lease must expire on its own before the next push arrives, or every check
// until then is skipped and codes in that window are lost.
export const LEASE_MS = 25000;
export function mailboxError(error: unknown): string {
  if (!(error instanceof Error)) return "The inbox check failed.";
  if (error.message === "Reconnect account")
    return "The sign-in for this inbox has expired. Connect it again.";
  if (error.name === "TimeoutError")
    return "The mail provider did not respond in time.";
  if (error.message === "Token service unavailable")
    return "The mail provider's sign-in service is unavailable.";
  const status = error.message.match(/^Mailbox HTTP (\d+)$/)?.[1];
  if (status) return `The mail provider answered HTTP ${status}.`;
  return `The inbox check failed (${error.name}).`;
}
// Returns false when another check holds the lease.
async function check(env: Env, scope: PollScope): Promise<boolean> {
  const now = Date.now(),
    owner = crypto.randomUUID();
  const lease = await env.DB.prepare(
    "INSERT INTO leases(name,owner,expires_at) VALUES('poll',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE leases.expires_at<? RETURNING owner",
  )
    .bind(owner, now + LEASE_MS, now)
    .first<{ owner: string }>();
  if (!lease) return false;
  try {
    // Healthy accounts first, so a failing one can't use up the time budget
    // before the others are checked.
    const accounts = await (
      scope === "all"
        ? env.DB.prepare(
            "SELECT * FROM accounts ORDER BY status<>'connected', last_checked DESC",
          )
        : env.DB.prepare(
            "SELECT a.* FROM accounts a LEFT JOIN watches w ON w.account_id=a.id WHERE w.expires_at IS NULL OR w.expires_at<=? ORDER BY a.status<>'connected', a.last_checked DESC",
          ).bind(now)
    ).all<Account>();
    for (const account of accounts.results) {
      try {
        const token = await access(account, env);
        const seen = async (id: string) =>
          Boolean(
            await env.DB.prepare(
              "SELECT 1 FROM processed WHERE account_id=? AND message_id=?",
            )
              .bind(account.id, id)
              .first(),
          );
        for await (const mail of messages(account, token, seen)) {
          if (
            !Number.isFinite(mail.receivedAt) ||
            mail.receivedAt > now + 60000 ||
            mail.receivedAt + 5 * 60000 <= Date.now()
          )
            continue;
          const { code, note, model, error } = await extract(mail, env);
          const id = account.id + ":" + mail.id;
          const payload: LogPayload = {
            subject: mail.subject.slice(0, 300),
            from: mail.from.slice(0, 200),
            receivedAt: mail.receivedAt,
            url: mail.url,
            code: code?.code,
            source: code?.source,
            model,
            note,
            error: error?.message,
            detail: error?.detail,
          };
          const statements = [
            env.DB.prepare(
              "INSERT OR IGNORE INTO processed(account_id,message_id,expires_at) VALUES(?,?,?)",
            ).bind(account.id, mail.id, now + 3600000),
            await logStatement(
              env,
              id,
              account.id,
              code ? "code" : error ? "ai_failed" : "none",
              payload,
            ),
          ];
          if (code) {
            const expiresAt = mail.receivedAt + 5 * 60000;
            statements.push(
              env.DB.prepare(
                "INSERT OR IGNORE INTO codes(id,account_id,payload,received_at,expires_at) VALUES(?,?,?,?,?)",
              ).bind(
                id,
                account.id,
                await encrypt(
                  { ...code, provider: account.provider },
                  env.ENCRYPTION_KEY,
                ),
                mail.receivedAt,
                expiresAt,
              ),
            );
          }
          const results = await env.DB.batch(statements);
          if (code && results[2].meta.changes) {
            const push = await notifyNtfy(env, code);
            if (push)
              await setLogPayload(env, id, {
                ...payload,
                push: push.text,
                pushFailed: !push.ok,
              });
          }
        }
        await env.DB.prepare(
          "UPDATE accounts SET last_checked=?,status='connected' WHERE id=?",
        )
          .bind(Date.now(), account.id)
          .run();
      } catch (error) {
        const message =
          error instanceof Error && error.message === "Reconnect account"
            ? "Reconnect account"
            : "Check failed; will retry";
        await env.DB.batch([
          env.DB.prepare("UPDATE accounts SET status=? WHERE id=?").bind(
            message,
            account.id,
          ),
          // Repeats within an hour count up on one entry.
          await logStatement(
            env,
            `${account.id}:failed:${Math.floor(now / 3600000)}`,
            account.id,
            "mailbox_failed",
            { error: mailboxError(error) },
          ),
        ]);
        console.error(
          JSON.stringify({
            event: "mailbox_check_failed",
            provider: account.provider,
          }),
        );
      }
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM codes WHERE expires_at<?").bind(Date.now()),
      env.DB.prepare("DELETE FROM processed WHERE expires_at<?").bind(
        Date.now(),
      ),
      env.DB.prepare("DELETE FROM logs WHERE checked_at<?").bind(
        Date.now() - LOG_RETENTION_MS,
      ),
      env.DB.prepare("DELETE FROM oauth_states WHERE expires_at<?").bind(
        Date.now(),
      ),
    ]);
    await env.DB.prepare(
      "INSERT INTO settings(key,value) VALUES('last_poll',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
      .bind(String(Date.now()))
      .run();
  } finally {
    await env.DB.prepare("DELETE FROM leases WHERE name='poll' AND owner=?")
      .bind(owner)
      .run();
  }
  return true;
}
