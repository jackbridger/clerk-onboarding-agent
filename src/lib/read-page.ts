import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const MAX_TEXT_LENGTH = 12_000;
const MAX_LINKS = 30;
const MAX_REDIRECTS = 5;

// Addresses a user's website must never point at: private networks, loopback,
// link-local (including cloud metadata at 169.254.169.254), CGNAT and the like.
// Separate lists, because Node matches IPv4 addresses against IPv4-mapped IPv6 rules.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  blockedV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96], // IPv4-mapped, e.g. ::ffff:10.0.0.1
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedV6.addSubnet(network, prefix, "ipv6");
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return !blockedV6.check(address, "ipv6");
  return false;
}

// Refuse anything that isn't http(s) on a hostname that only resolves to public addresses.
async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${url} isn't an http(s) link`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true })).map((entry) => entry.address);
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new Error(`${url.hostname} isn't a public address`);
  }
}

export type PageContent = {
  url: string;
  title: string;
  description: string;
  text: string;
  links: string[];
};

// acme.com and www.acme.com are the same site; anything else is off limits.
function siteOf(url: URL): string {
  return url.hostname.replace(/^www\./, "");
}

export function isSameSite(a: string | URL, b: string | URL): boolean {
  return siteOf(new URL(a)) === siteOf(new URL(b));
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}

function extractText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/(p|div|li|h[1-6]|section|article|br|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

function extractLinks(html: string, pageUrl: URL): string[] {
  const links = new Set<string>();
  for (const match of html.matchAll(/<a\s[^>]*href=["']([^"'#]+)["']/gi)) {
    try {
      const link = new URL(match[1], pageUrl);
      const isPage = !/\.(png|jpe?g|gif|svg|webp|pdf|zip|css|js|xml)$/i.test(link.pathname);
      if (link.protocol.startsWith("http") && isSameSite(link, pageUrl) && isPage) {
        link.search = "";
        links.add(link.toString());
      }
    } catch {
      // Not a valid URL; skip it.
    }
    if (links.size >= MAX_LINKS) break;
  }
  return [...links];
}

export async function readPage(url: string): Promise<PageContent> {
  // Follow redirects by hand, so every hop is checked before it's fetched.
  let currentUrl = new URL(url);
  let response: Response;
  for (let hops = 0; ; hops++) {
    await assertPublicUrl(currentUrl);
    response = await fetch(currentUrl, {
      headers: {
        "user-agent": "BrandnoteBot/1.0 (demo onboarding agent)",
        accept: "text/html",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) break;
    if (hops >= MAX_REDIRECTS) {
      throw new Error(`${url} redirected too many times`);
    }
    const nextUrl = new URL(location, currentUrl);
    if (!isSameSite(nextUrl, url)) {
      throw new Error(`${url} redirected off the site to ${nextUrl.hostname}`);
    }
    currentUrl = nextUrl;
  }
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }

  const finalUrl = currentUrl;
  const html = await response.text();
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const description =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ?? "";

  return {
    url: finalUrl.toString(),
    title: decodeEntities(title).trim(),
    description: decodeEntities(description).trim(),
    text: extractText(html),
    links: extractLinks(html, finalUrl),
  };
}
