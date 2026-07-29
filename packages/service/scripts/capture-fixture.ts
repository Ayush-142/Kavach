import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Captures one real, deterministic (temperature: 0) response from a real OpenAI-
 * compatible endpoint - both non-streaming and streaming - and saves the RAW bytes
 * as fixtures for the byte-fidelity tests. These fixtures are what proves proxy
 * correctness; the test never talks to a real LLM (see test/proxy.fixture.test.ts).
 *
 * Usage:
 *   npm run capture-fixture -- --baseUrl=http://localhost:11434/v1 --apiKey=unused --model=llama3.2:1b
 *   npm run capture-fixture -- --baseUrl=https://api.openai.com/v1 --apiKey=$OPENAI_API_KEY --model=gpt-4o-mini
 */
async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v];
    }),
  );
  const baseUrl = args.baseUrl ?? "http://localhost:11434/v1";
  const apiKey = args.apiKey ?? "unused";
  const model = args.model ?? "llama3.2:1b";

  const requestBody = {
    model,
    messages: [{ role: "user", content: "Say exactly: fixture capture ok" }],
    temperature: 0,
    stream: false,
  };

  // Must write to the SOURCE test/fixtures (checked into git, copied into dist/ by
  // the build step), not dist/ itself - dist gets wiped on every clean rebuild.
  // Compiled location is dist/scripts/capture-fixture.js, so the package root is two
  // levels up (dist/scripts -> dist -> package root) - same rootDir-drift bug class
  // as BUGLOG.md's other entries, caught here by direct inspection before it could
  // silently ship a fixture no rebuild would ever pick up.
  const outDir = path.resolve(import.meta.dirname, "..", "..", "test", "fixtures");

  // Non-streaming
  const nonStreamRes = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(requestBody),
  });
  const nonStreamBytes = Buffer.from(await nonStreamRes.arrayBuffer());
  writeFileSync(path.join(outDir, "non-streaming.json"), nonStreamBytes);
  console.log(`=== captured non-streaming fixture: ${nonStreamBytes.length} bytes, status=${nonStreamRes.status} ===`);
  console.log(nonStreamBytes.toString("utf-8").slice(0, 300));

  // Streaming
  const streamRes = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ ...requestBody, stream: true }),
  });
  const chunks: Buffer[] = [];
  for await (const chunk of streamRes.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  const streamBytes = Buffer.concat(chunks);
  writeFileSync(path.join(outDir, "streaming.sse"), streamBytes);
  console.log(`\n=== captured streaming fixture: ${streamBytes.length} bytes, status=${streamRes.status} ===`);
  console.log(streamBytes.toString("utf-8").slice(0, 500));

  writeFileSync(
    path.join(outDir, "meta.json"),
    JSON.stringify({ baseUrl, model, capturedAt: new Date().toISOString() }, null, 2),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
