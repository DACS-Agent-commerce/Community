import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  VERIFY_DEAL_MAX_REPLY_BYTES, VERIFY_DEAL_REQUEST_TIMEOUT_MS, VERIFY_DEAL_TIMEOUT_MESSAGE, VERIFY_DEAL_TOO_LARGE_MESSAGE,
  VerifyDealReplyTooLargeError, VerifyDealTimeoutError, buyerBundleRef, fetchArtifact,
  registeredBundleRefs, registeredBuyer,
} from "../src/components/verify-deal-requests.js";

async function withFetch<T>(answer: (url: string, init: RequestInit | undefined) => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => answer(String(input), init);
  try { return await run(); } finally { globalThis.fetch = realFetch; }
}

const timeoutError = () => new DOMException("The operation timed out.", "TimeoutError");

test("the artifact request carries a deadline", async () => {
  let seen: { url: string; signal: AbortSignal | null | undefined } | undefined;
  const value = await withFetch(async (url, init) => {
    seen = { url, signal: init?.signal };
    return Response.json({ value: { listingId: "service" } });
  }, () => fetchArtifact("ref=stor-1"));
  assert.deepEqual(value, { listingId: "service" });
  assert.equal(seen?.url, "/api/dacs/artifact?ref=stor-1");
  assert.ok(seen?.signal instanceof AbortSignal, "the request has an abort signal");
  assert.equal(VERIFY_DEAL_REQUEST_TIMEOUT_MS, 15_000);
});

test("the deal-owners request names the deal and carries a deadline", async () => {
  let seen: { url: string; signal: AbortSignal | null | undefined } | undefined;
  const refs = await withFetch(async (url, init) => {
    seen = { url, signal: init?.signal };
    return Response.json({ owners: { buyer: "b", seller: "s" }, buyerBundleRef: "x", sellerBundleRef: "y" });
  }, () => registeredBundleRefs("job 1", "stor-2"));
  assert.deepEqual(refs, { owners: { buyer: "b", seller: "s" }, buyerBundleRef: "x", sellerBundleRef: "y" });
  assert.equal(seen?.url, "/api/dacs/deal-owners?jobId=job%201&bundleRef=stor-2");
  assert.ok(seen?.signal instanceof AbortSignal, "the request has an abort signal");
});

test("a stalled artifact request ends with a timeout error that names the cause", async () => {
  await withFetch(async () => { throw timeoutError(); }, async () => {
    await assert.rejects(fetchArtifact("ref=stor-1"), (error: unknown) => {
      assert.ok(error instanceof VerifyDealTimeoutError);
      assert.equal(error.message, VERIFY_DEAL_TIMEOUT_MESSAGE);
      return true;
    });
  });
});

test("a stalled deal-owners request is a timeout, not a missing registration", async () => {
  await withFetch(async () => { throw timeoutError(); }, async () => {
    await assert.rejects(registeredBundleRefs("job", "stor-2"), VerifyDealTimeoutError);
  });
});

test("both helpers reject with the timeout error when fetch receives an already-aborted deadline signal", async () => {
  const timeout = AbortSignal.timeout;
  // A signal whose deadline has already passed, as fetch sees it when a request stalls.
  AbortSignal.timeout = () => AbortSignal.abort(timeoutError());
  try {
    await withFetch(
      (_url, init) => new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason));
      }),
      async () => {
        await assert.rejects(fetchArtifact("ref=stor-1"), VerifyDealTimeoutError);
        await assert.rejects(registeredBundleRefs("job", "stor-2"), VerifyDealTimeoutError);
      },
    );
  } finally { AbortSignal.timeout = timeout; }
});

test("other failures keep their existing handling", async () => {
  await withFetch(async () => { throw new TypeError("fetch failed"); }, async () => {
    await assert.rejects(fetchArtifact("ref=stor-1"), TypeError);
    assert.equal(await registeredBundleRefs("job", "stor-2"), null, "an unreachable directory is no registration");
  });
  await withFetch(async () => new Response("no", { status: 503 }), async () => {
    assert.equal(await registeredBundleRefs("job", "stor-2"), null, "a refused request is no registration");
  });
  await withFetch(async () => Response.json({}), async () => {
    assert.equal(await fetchArtifact("ref=stor-1"), null, "a reply without a value is no artifact");
  });
});

const REQUESTS: [string, () => Promise<unknown>][] = [
  ["artifact", () => fetchArtifact("ref=stor-1")],
  ["deal id", () => buyerBundleRef("job")],
  ["buyer", () => registeredBuyer("job", "stor-2")],
  ["deal-owners", () => registeredBundleRefs("job", "stor-2")],
];

for (const [name, request] of REQUESTS) {
  test(`an endless reply is refused at the byte limit and cancelled (${name})`, async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent += chunk.byteLength; controller.enqueue(chunk); },
      cancel() { cancelled = true; },
    });
    await withFetch(async () => new Response(body), async () => {
      await assert.rejects(request(), (error: unknown) => {
        assert.ok(error instanceof VerifyDealReplyTooLargeError);
        assert.equal(error.message, VERIFY_DEAL_TOO_LARGE_MESSAGE);
        return true;
      });
    });
    assert.ok(cancelled);
    assert.ok(sent <= VERIFY_DEAL_MAX_REPLY_BYTES + 2 * chunk.byteLength, `read ${sent} bytes`);
  });

  test(`a reply that stalls after its first bytes ends at the deadline (${name})`, async (t) => {
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address() as AddressInfo;
    const [realFetch, realTimeout] = [globalThis.fetch, AbortSignal.timeout];
    AbortSignal.timeout = (ms) => {
      assert.equal(ms, VERIFY_DEAL_REQUEST_TIMEOUT_MS);
      return realTimeout.call(AbortSignal, 100);
    };
    t.after(() => { AbortSignal.timeout = realTimeout; });
    await withFetch((url, init) => realFetch(`http://127.0.0.1:${port}${url}`, init), async () => {
      await assert.rejects(request(), VerifyDealTimeoutError);
    });
  });
}

test("a reply of exactly the byte limit is read, one byte more is refused", async () => {
  const reply = (bytes: number) => {
    const json = JSON.stringify({ value: { title: "é" } });
    return new TextEncoder().encode(json.padEnd(bytes - 1));
  };
  assert.equal(reply(VERIFY_DEAL_MAX_REPLY_BYTES).byteLength, VERIFY_DEAL_MAX_REPLY_BYTES);
  await withFetch(async () => new Response(reply(VERIFY_DEAL_MAX_REPLY_BYTES)), async () => {
    assert.deepEqual(await fetchArtifact("ref=stor-1"), { title: "é" });
  });
  await withFetch(async () => new Response(reply(VERIFY_DEAL_MAX_REPLY_BYTES + 1)), async () => {
    await assert.rejects(fetchArtifact("ref=stor-1"), VerifyDealReplyTooLargeError);
  });
});

test("a character split between two chunks is read whole", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ value: { title: "é€😀" } }));
  await withFetch(async () => new Response(new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
  })), async () => assert.deepEqual(await fetchArtifact("ref=stor-1"), { title: "é€😀" }));
});

test("a deal id resolves to the buyer's bundle, to nothing, or to the directory's refusal", async () => {
  let asked = "";
  await withFetch(async (url) => { asked = url; return Response.json({ owners: {}, buyerBundleRef: "stor-3" }); },
    async () => assert.equal(await buyerBundleRef("job 1"), "stor-3"));
  assert.equal(asked, "/api/dacs/deal-owners?jobId=job%201");
  await withFetch(async () => Response.json({ owners: null, buyerBundleRef: null }),
    async () => assert.equal(await buyerBundleRef("job"), null));
  await withFetch(async () => Response.json({ error: "x", listMessage: "another network" }, { status: 409 }),
    async () => { await assert.rejects(buyerBundleRef("job"), /^Error: another network$/); });
});

test("only an answer without an owner leaves the buyer unknown; a failed lookup is an error", async () => {
  await withFetch(async () => Response.json({ owners: { buyer: "b", seller: "s" } }),
    async () => assert.equal(await registeredBuyer("job", "stor-2"), "b"));
  await withFetch(async () => Response.json({ owners: null, buyerBundleRef: null }),
    async () => assert.equal(await registeredBuyer("job", "stor-2"), null));
  for (const lookup of [() => registeredBuyer("job", "stor-2"), () => buyerBundleRef("job")]) {
    for (const [answer, message] of [
      [async () => Response.json({ error: "x", listMessage: "another network" }, { status: 409 }), /^Error: another network$/],
      [async () => Response.json({ error: "the catalog is busy" }, { status: 503 }), /^Error: the catalog is busy$/],
      [async () => Response.json({}, { status: 503 }), /could not look up this deal/],
      [async () => new Response("", { status: 503 }), SyntaxError],
      [async () => { throw new TypeError("fetch failed"); }, TypeError],
    ] as const) await withFetch(answer, () => assert.rejects(lookup(), message));
  }
});
