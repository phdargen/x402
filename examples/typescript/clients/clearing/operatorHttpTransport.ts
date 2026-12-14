import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Reports whether clearing operator requests should use curl.
 *
 * @returns True when CLEARING_HTTP_USE_CURL or CDP_HTTP_USE_CURL is enabled.
 */
function useCurlTransport(): boolean {
  const raw =
    process.env.CLEARING_HTTP_USE_CURL?.trim() ?? process.env.CDP_HTTP_USE_CURL?.trim() ?? "";
  const normalized = raw.toLowerCase();
  return normalized === "1" || normalized === "true";
}

/**
 * Identifies Base Micropayments clearing operator URLs.
 *
 * @param url - Candidate request URL.
 * @returns True for a micropayments.base.org host.
 */
function isClearingOperatorUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "micropayments.base.org" || hostname.endsWith(".micropayments.base.org");
  } catch {
    return false;
  }
}

/**
 * Converts Fetch headers to curl command-line arguments.
 *
 * @param headers - Headers to encode.
 * @returns Curl header arguments.
 */
function headersToCurlArgs(headers: Headers): string[] {
  const args: string[] = [];
  headers.forEach((value, key) => {
    args.push("-H", `${key}: ${value}`);
  });
  return args;
}

/**
 * Parses curl's included HTTP response headers and body.
 *
 * @param raw - Raw curl output from `-i`.
 * @returns Parsed final status, headers, and body.
 */
function parseCurlIncludeOutput(raw: string): { status: number; headers: Headers; body: string } {
  const separator = "\r\n\r\n";
  let rest = raw;
  const headersBlocks: string[] = [];
  while (rest.startsWith("HTTP/")) {
    const index = rest.indexOf(separator);
    if (index === -1) {
      break;
    }
    headersBlocks.push(rest.slice(0, index));
    rest = rest.slice(index + separator.length);
    if (!rest.startsWith("HTTP/")) {
      break;
    }
  }
  const headerBlock = headersBlocks.at(-1) ?? "";
  const lines = headerBlock.split(/\r?\n/);
  const status = Number(lines[0]?.split(" ")[1] ?? "0");
  const headers = new Headers();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { status, headers, body: rest };
}

/**
 * Sends one HTTP request through curl and wraps its result as a Fetch Response.
 *
 * @param url - Request URL.
 * @param init - Fetch request options.
 * @returns Response constructed from curl's status, headers, and body.
 */
async function curlFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method?.toUpperCase() ?? "GET";
  const headers = new Headers(init?.headers ?? {});
  const args = ["-sS", "-i", "-X", method, ...headersToCurlArgs(headers)];
  if (init?.body !== undefined && init.body !== null) {
    const body = typeof init.body === "string" ? init.body : String(init.body);
    args.push("--data-binary", body);
  }
  args.push(url);
  const { stdout } = await execFileAsync("curl", args, { maxBuffer: 8 * 1024 * 1024 });
  const parsed = parseCurlIncludeOutput(stdout);
  return new Response(parsed.body, { status: parsed.status, headers: parsed.headers });
}

/**
 * Resolves a request URL from fetch input.
 *
 * @param input - Fetch input.
 * @returns Request URL string.
 */
function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  if (input instanceof Request) {
    return input.url;
  }
  return String(input);
}

/**
 * Installs curl as the fetch transport for Base Micropayments operator hosts when requested.
 * Node fetch may time out through a local HTTP proxy while curl reaches the operator directly.
 */
export function installOperatorHttpTransport(): void {
  if (!useCurlTransport()) {
    return;
  }
  const nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = resolveRequestUrl(input);
    if (!isClearingOperatorUrl(url)) {
      return nativeFetch(input, init);
    }

    const mergedInit = init ?? {};
    if (input instanceof Request) {
      const headers = new Headers(input.headers);
      if (mergedInit.headers) {
        new Headers(mergedInit.headers).forEach((value, key) => headers.set(key, value));
      }
      return curlFetch(url, {
        ...mergedInit,
        method: mergedInit.method ?? input.method,
        headers,
        body:
          mergedInit.body ??
          (input.method === "GET" || input.method === "HEAD" ? undefined : await input.text()),
      });
    }
    return curlFetch(url, mergedInit);
  }) as typeof fetch;
  console.error("CLEARING_HTTP_USE_CURL: operator HTTP uses curl for micropayments.base.org hosts");
}
