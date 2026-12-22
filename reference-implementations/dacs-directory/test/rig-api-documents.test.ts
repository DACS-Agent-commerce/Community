import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import Ajv2020 from "ajv/dist/2020.js";
import { NextRequest } from "next/server";
import { GET as openApi } from "../app/openapi.json/route.js";
import { GET as listingSchema } from "../app/schemas/listing-summary.v2.schema.json/route.js";
import { GET as listingSchemaRedirect } from "../app/schemas/listing-summary.schema.json/route.js";
import { fakeNode } from "./rig/fixture-node.mjs";

const exec = promisify(execFile);

interface ServedDocument {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string | null>;
  conditionalStatus: number;
  conditionalHeaders: Record<string, string | null>;
}

interface ServedSnapshot {
  openApi: ServedDocument;
  listingSchema: ServedDocument;
  listingSchemaRedirect: {
    status: number;
    location: string | null;
    bodyText: string;
    headers: Record<string, string | null>;
  };
}

function rigHeaderMap(headers: Headers): Record<string, string | null> {
  return {
    network: headers.get("x-dacs-network"),
    label: headers.get("x-dacs-label"),
    profileHash: headers.get("x-dacs-profile-hash"),
    pinVersion: headers.get("x-dacs-pin-version"),
  };
}

async function readLocalRoute(
  origin: string,
  path: string,
  handler: (req: NextRequest) => Promise<Response>,
): Promise<ServedDocument> {
  const res = await handler(new NextRequest(origin + path));
  const etag = res.headers.get("etag");
  assert.ok(etag, `missing etag for ${path}`);
  const conditional = await handler(new NextRequest(origin + path, {
    headers: { "if-none-match": etag },
  }));
  return {
    status: res.status,
    body: await res.json() as Record<string, unknown>,
    headers: rigHeaderMap(res.headers),
    conditionalStatus: conditional.status,
    conditionalHeaders: rigHeaderMap(conditional.headers),
  };
}

test("rig mode serves OpenAPI and Listing schema bodies identical to testnet with rig headers", async (t) => {
  const origin = "http://127.0.0.1:8788";
  const { options, hash } = await fakeNode(t, { directoryOrigins: [origin] });

  const previousOrigin = process.env.NEXT_PUBLIC_DIRECTORY_URL;
  process.env.NEXT_PUBLIC_DIRECTORY_URL = origin;
  let testnetOpenApi: ServedDocument;
  let testnetSchema: ServedDocument;
  let testnetRedirect: Response;
  try {
    testnetOpenApi = await readLocalRoute(origin, "/openapi.json", openApi);
    testnetSchema = await readLocalRoute(origin, "/schemas/listing-summary.v2.schema.json", listingSchema);
    testnetRedirect = await listingSchemaRedirect();
  } finally {
    if (previousOrigin === undefined) delete process.env.NEXT_PUBLIC_DIRECTORY_URL;
    else process.env.NEXT_PUBLIC_DIRECTORY_URL = previousOrigin;
  }

  const childScript = `
    import { NextRequest } from "next/server";
    import { GET as openApi } from "./app/openapi.json/route.ts";
    import { GET as listingSchema } from "./app/schemas/listing-summary.v2.schema.json/route.ts";
    import { GET as listingSchemaRedirect } from "./app/schemas/listing-summary.schema.json/route.ts";
    const origin = process.env.NEXT_PUBLIC_DIRECTORY_URL;
    const headersOf = (headers) => ({
      network: headers.get("x-dacs-network"),
      label: headers.get("x-dacs-label"),
      profileHash: headers.get("x-dacs-profile-hash"),
      pinVersion: headers.get("x-dacs-pin-version"),
    });
    const readDoc = async (path, handler) => {
      const res = await handler(new NextRequest(origin + path));
      const conditional = await handler(new NextRequest(origin + path, {
        headers: { "if-none-match": res.headers.get("etag") ?? "" },
      }));
      return {
        status: res.status,
        body: await res.json(),
        headers: headersOf(res.headers),
        conditionalStatus: conditional.status,
        conditionalHeaders: headersOf(conditional.headers),
      };
    };
    const redirect = await listingSchemaRedirect();
    const out = {
      openApi: await readDoc("/openapi.json", openApi),
      listingSchema: await readDoc("/schemas/listing-summary.v2.schema.json", listingSchema),
      listingSchemaRedirect: {
        status: redirect.status,
        location: redirect.headers.get("location"),
        bodyText: await redirect.text(),
        headers: headersOf(redirect.headers),
      },
    };
    process.stdout.write(JSON.stringify(out));
  `;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DACS_DIRECTORY_NETWORK: "rig",
    DACS_DIRECTORY_RIG_PROFILE: options.out,
    DACS_DIRECTORY_RIG_PROFILE_SHA256: hash,
    DACS_DIRECTORY_HOST: "127.0.0.1",
    PORT: "8788",
    NEXT_PUBLIC_DIRECTORY_URL: origin,
    NODE_OPTIONS: [
      process.env.NODE_OPTIONS,
      "--import=" + new URL("./rig/fixture-sdk.mjs", import.meta.url).href,
    ].filter(Boolean).join(" "),
  };
  for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) {
    delete env[name];
  }

  const { stdout } = await exec(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", childScript],
    { env, timeout: 30_000 },
  );
  const rig = JSON.parse(stdout) as ServedSnapshot;
  const expectedHeaders = {
    network: "rig",
    label: "rig - not testnet",
    profileHash: hash,
    pinVersion: `rig/${hash}`,
  };
  const emptyHeaders = { network: null, label: null, profileHash: null, pinVersion: null };

  assert.equal(rig.openApi.status, 200);
  assert.equal(rig.openApi.conditionalStatus, 304);
  assert.equal("networkProfile" in rig.openApi.body, false);
  assert.deepEqual(rig.openApi.body, testnetOpenApi.body);
  assert.deepEqual(rig.openApi.headers, expectedHeaders);
  assert.deepEqual(rig.openApi.conditionalHeaders, expectedHeaders);
  assert.deepEqual(testnetOpenApi.headers, emptyHeaders);

  assert.equal(rig.listingSchema.status, 200);
  assert.equal(rig.listingSchema.conditionalStatus, 304);
  assert.equal("networkProfile" in rig.listingSchema.body, false);
  assert.deepEqual(rig.listingSchema.body, testnetSchema.body);
  assert.deepEqual(rig.listingSchema.headers, expectedHeaders);
  assert.deepEqual(rig.listingSchema.conditionalHeaders, expectedHeaders);
  assert.deepEqual(testnetSchema.headers, emptyHeaders);

  // Draft 2020-12 strict-schema compilation rejects unknown root keywords such as networkProfile.
  assert.doesNotThrow(() => new Ajv2020({ strictSchema: true, validateFormats: false }).compile(rig.listingSchema.body));
  assert.doesNotThrow(() => new Ajv2020({ strictSchema: true, validateFormats: false }).compile(testnetSchema.body));

  assert.equal(rig.listingSchemaRedirect.status, 308);
  assert.equal(testnetRedirect.status, 308);
  assert.equal(rig.listingSchemaRedirect.location, "/schemas/listing-summary.v2.schema.json");
  assert.equal(rig.listingSchemaRedirect.location, testnetRedirect.headers.get("location"));
  assert.equal(rig.listingSchemaRedirect.bodyText, "");
  assert.deepEqual(rig.listingSchemaRedirect.headers, expectedHeaders);
  assert.deepEqual(rigHeaderMap(testnetRedirect.headers), emptyHeaders);
});
