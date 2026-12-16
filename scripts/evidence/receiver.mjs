// Usage: node receiver.mjs   (setup.sh starts it; env.sh lists the variables)
// Throwaway status-webhook receiver for the grokbot-bridge job-status evidence: HTTPS on
// 127.0.0.1:$GB03_RECEIVER_PORT with the certificate in $GB03_ROOT/tls. Checks X-Paseo-Signature
// against the secret the plugin exported to $GB03_ROOT/home/grokbot-bridge/status-signing-secret.txt,
// read on each request. Replies with the next status from $GB03_ROOT/receiver/replies.json (a list,
// or a map of jobId to list), else 200 when the signature verifies, 401 when not. Logs each request
// as one JSON line to $GB03_ROOT/receiver/received.jsonl, never the secret.
import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";

const root = process.env.GB03_ROOT ?? "/tmp/gb03-evidence";
const port = Number(process.env.GB03_RECEIVER_PORT ?? 8471);
const secretFile = `${root}/home/grokbot-bridge/status-signing-secret.txt`;
const logFile = `${root}/receiver/received.jsonl`;
const repliesFile = `${root}/receiver/replies.json`;
const keep = ["content-type", "user-agent", "x-webhook-id", "x-webhook-event", "x-paseo-signature", "authorization"];

createServer({ key: readFileSync(`${root}/tls/server.key`), cert: readFileSync(`${root}/tls/server.crt`) }, (req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(req.headers["x-paseo-signature"] ?? ""));
    let signatureOk = false;
    let ageSeconds = null;
    if (match && existsSync(secretFile)) {
      const secret = readFileSync(secretFile, "utf8").trim();
      const expected = createHmac("sha256", secret).update(`${match[1]}.`).update(raw).digest();
      signatureOk = timingSafeEqual(expected, Buffer.from(match[2], "hex"));
      ageSeconds = Math.floor(Date.now() / 1000) - Number(match[1]);
    }
    let status = signatureOk && ageSeconds !== null && Math.abs(ageSeconds) <= 300 ? 200 : 401;
    // Scripted replies: a list is used by any request in order; an object keyed by jobId is used
    // only by that job's requests, so scenarios that run side by side do not take each other's.
    if (existsSync(repliesFile)) {
      const replies = JSON.parse(readFileSync(repliesFile, "utf8"));
      let jobId = null;
      try { jobId = JSON.parse(raw.toString("utf8")).jobId ?? null; } catch {}
      const queue = Array.isArray(replies) ? replies : jobId !== null && Object.hasOwn(replies, jobId) ? replies[jobId] : null;
      if (queue && queue.length > 0) {
        status = queue.shift();
        writeFileSync(repliesFile, JSON.stringify(replies));
      }
    }
    const headers = Object.fromEntries(keep.filter((name) => req.headers[name] !== undefined).map((name) => [name, req.headers[name]]));
    appendFileSync(logFile, `${JSON.stringify({ receivedAt: new Date().toISOString(), method: req.method, url: req.url, headers, body: raw.toString("utf8"), signatureOk, ageSeconds, replied: status })}\n`);
    res.statusCode = status;
    res.end();
  });
}).listen(port, "127.0.0.1", () => console.log(`receiver on https://127.0.0.1:${port}/hook`));
