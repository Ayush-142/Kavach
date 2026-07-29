/**
 * Minimal demo: sends the same prompt directly to the upstream and through the Kavach
 * proxy, prints both side by side. This is the "a demo app functions identically with
 * and without the proxy in the path" acceptance criterion (KAVACH_ARCHITECTURE.md §9),
 * kept intentionally small - not a chat UI.
 *
 * Usage (upstream that doesn't check auth, e.g. Ollama - one key works for both sides):
 *   npm run demo -- --directUrl=http://localhost:11434/v1 --proxyUrl=http://localhost:8787/v1 --apiKey=<kavach key> --model=llama3.2:1b
 *
 * Usage (real provider that validates the key, e.g. Gemini/Groq - two DIFFERENT keys,
 * since "direct" must use the real upstream credential and "proxied" must use the
 * Kavach client key so the proxy can look up which upstream to translate to):
 *   npm run demo -- --directUrl=... --directApiKey=<real provider key> --proxyUrl=http://localhost:8787/v1 --apiKey=<kavach key> --model=...
 */

function parseArgs() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v];
    }),
  );
  const apiKey = args.apiKey ?? "unused";
  return {
    directUrl: args.directUrl ?? "http://localhost:11434/v1",
    proxyUrl: args.proxyUrl ?? "http://localhost:8787",
    apiKey,
    // Defaults to the same value as apiKey (fine for auth-blind upstreams like
    // Ollama); pass --directApiKey explicitly for any real, key-checking provider.
    directApiKey: args.directApiKey ?? apiKey,
    model: args.model ?? "llama3.2:1b",
    prompt: args.prompt ?? "Say hello in one short sentence.",
  };
}

async function callNonStreaming(baseUrl: string, apiKey: string, model: string, prompt: string) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: "user", content: prompt }], stream: false }),
  });
  const json = (await res.json()) as { choices: { message: { content: string } }[] };
  return { status: res.status, content: json.choices?.[0]?.message?.content ?? "(no content)" };
}

async function callStreaming(baseUrl: string, apiKey: string, model: string, prompt: string) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: "user", content: prompt }], stream: true }),
  });
  const decoder = new TextDecoder();
  let assembled = "";
  let chunkCount = 0;
  // Bug (BUGLOG.md 2026-07-29): a single SSE `data: {...}` line can span multiple raw
  // TCP reads (e.g. Gemini's chunks carry a large thought_signature blob) - splitting
  // and parsing each raw chunk in isolation silently drops content whose JSON payload
  // straddles a chunk boundary. `lineBuffer` carries any incomplete trailing line
  // across chunks; only fully-terminated lines are parsed.
  let lineBuffer = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    chunkCount++;
    lineBuffer += decoder.decode(chunk, { stream: true });
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? ""; // last element may be incomplete - keep for next chunk
    for (const line of lines) {
      if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
      try {
        const evt = JSON.parse(line.slice(6));
        assembled += evt.choices?.[0]?.delta?.content ?? "";
      } catch {
        /* ignore genuinely malformed lines (not partial - those are buffered above) */
      }
    }
  }
  return { status: res.status, content: assembled, chunkCount };
}

async function main() {
  const { directUrl, proxyUrl, apiKey, directApiKey, model, prompt } = parseArgs();

  console.log(`=== Kavach Phase 1 demo: prompt="${prompt}" model=${model} ===\n`);

  console.log("--- non-streaming ---");
  const directNS = await callNonStreaming(directUrl, directApiKey, model, prompt);
  const proxiedNS = await callNonStreaming(proxyUrl, apiKey, model, prompt);
  console.log(`  DIRECT  (status ${directNS.status}): ${directNS.content}`);
  console.log(`  PROXIED (status ${proxiedNS.status}): ${proxiedNS.content}`);

  console.log("\n--- streaming ---");
  const directS = await callStreaming(directUrl, directApiKey, model, prompt);
  const proxiedS = await callStreaming(proxyUrl, apiKey, model, prompt);
  console.log(`  DIRECT  (status ${directS.status}, ${directS.chunkCount} chunks): ${directS.content}`);
  console.log(`  PROXIED (status ${proxiedS.status}, ${proxiedS.chunkCount} chunks): ${proxiedS.content}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
