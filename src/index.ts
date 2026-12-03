/**
 * Midvash API Pública — Cloudflare Worker
 *
 * Servida em api.midvash.com. API REST estritamente focada em conteúdo
 * bíblico: versículos, capítulos, versões e livros. Sem auth, sem chaves,
 * cacheada no edge via Cache API + KV. Toda fonte é R2.
 *
 * ROTAS:
 *   Legado (zero quebra — clientes existentes):
 *     GET /                                  → JSON de documentação
 *     GET /versions                          → lista de versões
 *     GET /books                             → lista de livros
 *     GET /{version}/{book}/{chapter}        → capítulo
 *     GET /{version}/{book}/{chapter}/{v}    → versículo (ou intervalo)
 *
 *   v1 (formato { data, meta }, lookups):
 *     GET /v1                                → descoberta de endpoints
 *     GET /v1/versions[/{slug}]              → versões + lookup
 *     GET /v1/books[/{slug}]                 → livros + lookup
 *     GET /v1/passages?refs=&version=        → batch de referências (≤50)
 *     GET /v1/parse?q=                       → parse de referência (oráculo)
 *     GET /v1/{version}/{book}/{chapter}[/{verses}][?preview=N]
 *
 *   Contrato (máquinas):
 *     GET /openapi.json (alias /v1/openapi.json) → spec OpenAPI 3.1
 *     GET /docs                              → referência interativa (Scalar)
 *
 *   Landing (api.midvash.com/ + /pt-br, /es, /fr, /de, /it, /zh, /ru, /ko):
 *     GET / com Accept: text/html            → landing HTML (en, canônica)
 *     GET /<locale>                          → landing traduzida (URL própria por idioma)
 */

import type { Env } from './env';
import { HTML_HEADERS, JSON_BASE_HEADERS } from './env';
import {
  handleRoot,
  handleVersions,
  handleBooks,
  handleVerse,
} from './handlers/legacy';
import { handleV1 } from './handlers/v1';
import { handleVotd } from './handlers/votd';
import { handleOpenApiJson, handleDocs } from './handlers/openapi';
import { getLandingHtml } from './landing/page';
import { getVersionCatalog } from './versions';
import { localeFromPath, pathForLocale } from './landing/i18n';
import { LOCALES } from './lib/locale';
import { buildCacheKey, contentHash, etagFor, PLUGIN_VARIANT_HEADER, serveWithCache } from './lib/cache';
import { applyPluginHeaders, isPluginKey, PLUGIN_KEY_HEADER } from './lib/plugin-key';
import { ROOT_NEGOTIATED_HEADERS, rootRedirectLocale } from './landing/locale-redirect';

const CORS_PREFLIGHT_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, X-Midvash-Plugin-Key',
  // OPTIONS nunca passa pelo Workers Cache: sem Max-Age o browser repete o
  // preflight a cada request e cada um invoca o worker. 1 dia = teto do Chrome.
  'Access-Control-Max-Age': '86400',
  'X-Robots-Tag': 'noindex, nofollow',
} as const;

// max-age=3600: rota inexistente só passa a existir num deploy novo; 1h de
// TTL corta o churn de scrapers/loops sem prender um endpoint recém-lançado
// por mais que isso.
const NOT_FOUND_HEADERS = {
  ...JSON_BASE_HEADERS,
  'Cache-Control': 'public, max-age=3600',
} as const;

const METHOD_NOT_ALLOWED_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Allow': 'GET, HEAD, OPTIONS',
  'X-Robots-Tag': 'noindex, nofollow',
} as const;

// ─── Pre-baked bodies (constantes — zero CPU em hot path) ─────────────────
const NOT_FOUND_BODY = JSON.stringify({ error: 'Not Found' });
const NOT_FOUND_ETAG = etagFor(['not-found']);

const ROBOTS_BODY = `User-agent: *\nAllow: /\nDisallow: /v1/\nDisallow: /versions\nDisallow: /books\nDisallow: /votd\nSitemap: https://api.midvash.com/sitemap.xml\n`;
const ROBOTS_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=86400, s-maxage=86400',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
} as const;
const ROBOTS_ETAG = etagFor(['robots']);

const SITEMAP_BODY = (() => {
  const SITE = 'https://api.midvash.com';
  const alternates = LOCALES.map(
    (l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${SITE}${pathForLocale(l)}"/>`,
  ).join('\n');
  const urls = LOCALES.map((l) => pathForLocale(l));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls
    .map(
      (u) =>
        `  <url>\n    <loc>${SITE}${u}</loc>\n${alternates}\n    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/"/>\n    <changefreq>weekly</changefreq>\n  </url>`,
    )
    .join('\n')}\n</urlset>\n`;
})();
const SITEMAP_HEADERS = {
  'Content-Type': 'application/xml; charset=utf-8',
  'Cache-Control': 'public, max-age=86400, s-maxage=86400',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
} as const;
const SITEMAP_ETAG = etagFor(['sitemap']);

// Versão de cache da landing derivada do HTML renderizado (contentHash). Muda sozinha
// a cada alteração de conteúdo/CSS/i18n, então o deploy seguinte invalida o edge
// cache automaticamente — sem purge manual e sem bump de constante. Memoizada por
// locale (o HTML em si já é memoizado por isolate em getLandingHtml).
const landingVersionCache = new Map<string, string>();
function landingVersion(locale: string, html: string): string {
  const memo = landingVersionCache.get(locale);
  if (memo) return memo;
  const v = contentHash(html);
  landingVersionCache.set(locale, v);
  return v;
}

export default {
  /**
   * Porta de entrada. Com `X-Midvash-Plugin-Key` igual ao secret `PLUGIN_KEY`,
   * o pedido segue em modo plugin: catálogo completo (versões com direitos
   * servem o próprio texto), cache separado e 1 dia no lugar de 1 ano. Sem a
   * chave (ou com chave errada), nada muda.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const plugin = isPluginKey(request.headers.get(PLUGIN_KEY_HEADER), env.PLUGIN_KEY);
    let routed = request;
    // O marcador interno nunca vem de fora: só o liga quem validou a chave.
    if (plugin || request.headers.has(PLUGIN_VARIANT_HEADER)) {
      routed = new Request(request);
      routed.headers.delete(PLUGIN_VARIANT_HEADER);
      if (plugin) routed.headers.set(PLUGIN_VARIANT_HEADER, '1');
    }
    const response = await route(routed, plugin
      ? { ...env, PLUGIN_MODE: true, CLIENT_IP: request.headers.get('cf-connecting-ip') ?? undefined }
      : env, ctx, env);
    return applyPluginHeaders(response, plugin);
  },
};

/** `openEnv` = env sem modo plugin, pra landing (HTML memoizado por locale). */
async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  openEnv: Env,
): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_PREFLIGHT_HEADERS });
    }

    // Só GET/HEAD são suportados — qualquer outro verbo retorna 405.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: METHOD_NOT_ALLOWED_HEADERS,
      });
    }

    // ─── SEO: robots.txt + sitemap.xml ───────────────────────────────
    if (path === '/robots.txt') {
      return serveWithCache(request, ctx, buildCacheKey({ endpoint: 'robots' }), 'robots', () => ({
        response: new Response(ROBOTS_BODY, { status: 200, headers: ROBOTS_HEADERS }),
        etag: ROBOTS_ETAG,
      }));
    }

    if (path === '/sitemap.xml') {
      return serveWithCache(request, ctx, buildCacheKey({ endpoint: 'sitemap' }), 'sitemap', () => ({
        response: new Response(SITEMAP_BODY, { status: 200, headers: SITEMAP_HEADERS }),
        etag: SITEMAP_ETAG,
      }));
    }

    // ─── OpenAPI + docs ──────────────────────────────────────────────
    if (path === '/openapi.json' || path === '/v1/openapi.json') {
      return handleOpenApiJson(request, env, ctx);
    }
    if (path === '/docs' || path === '/docs/') {
      return handleDocs(request, env, ctx);
    }

    // ─── /v1/* (formato { data, meta } padronizado) ─────────────────
    if (path === '/v1' || path === '/v1/' || path.startsWith('/v1/')) {
      const pathAfterV1 = path === '/v1' || path === '/v1/' ? '' : path.slice(3);
      return handleV1(request, env, ctx, pathAfterV1);
    }

    // ─── Landing page (browsers) — content negotiation na raiz ──────
    // Rotas /<locale> sempre retornam HTML (nunca foram JSON).
    // / retorna HTML se Accept inclui text/html, senão mantém o JSON
    // legado de documentação para preservar clientes programáticos.
    //
    // Cache key sintética por locale (`landing:<locale>`) ao invés de cache
    // key derivada da URL: as duas variantes de `/` (HTML vs JSON) viram
    // entradas distintas no Cache API sem precisar de `Vary: Accept`, que
    // fragmentava o edge cache por User-Agent.
    const landingLocale = localeFromPath(path);
    if (landingLocale) {
      const accept = request.headers.get('accept') ?? '';
      const wantsHtml = accept.includes('text/html');
      const isLocalizedRoute = landingLocale !== 'en';

      if (wantsHtml || isLocalizedRoute) {
        // `/` no navegador: idioma do navegador (ou o cookie da escolha) manda
        // pra /pt-br, /es… com 302. Ver landing/locale-redirect.ts.
        const target = isLocalizedRoute ? null : rootRedirectLocale(request, LOCALES);
        if (target) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: `${url.origin}${pathForLocale(target)}${url.search}`,
              ...ROOT_NEGOTIATED_HEADERS,
              Vary: 'Accept, Accept-Language, Cookie',
            },
          });
        }

        // Render (memoizado por isolate) antes do lookup pra derivar a versão
        // de cache do conteúdo — chave/ETag mudam quando o HTML muda.
        const { versions } = await getVersionCatalog(openEnv);
        const html = getLandingHtml(landingLocale, versions);

        // `/` em inglês também depende do pedido (quem não foi redirecionado):
        // sai private, fora do Workers Cache e do Cache API.
        if (!isLocalizedRoute) {
          return new Response(html, {
            status: 200,
            headers: {
              ...HTML_HEADERS,
              'Content-Language': 'en',
              ...ROOT_NEGOTIATED_HEADERS,
              Vary: 'Accept, Accept-Language, Cookie',
            },
          });
        }
        const version = landingVersion(landingLocale, html);

        const cacheKey = buildCacheKey({ endpoint: 'landing', locale: landingLocale, v: version });
        return serveWithCache(request, ctx, cacheKey, 'landing', () => ({
          response: new Response(html, {
            status: 200,
            headers: { ...HTML_HEADERS, 'Content-Language': landingLocale },
          }),
          etag: etagFor(['landing', landingLocale, version]),
        }));
      }
      // Senão, cai no handler legado de /
    }

    // ─── Rotas legadas ───────────────────────────────────────────────
    if (path === '/' || path === '') {
      return handleRoot(request, env, ctx);
    }

    if (path === '/versions' || path === '/versions/') {
      return handleVersions(request, env, ctx);
    }

    if (path === '/books' || path === '/books/') {
      return handleBooks(request, env, ctx);
    }

    if (path === '/votd' || path === '/votd/') {
      return handleVotd(request, env, ctx);
    }

    // /{version}/{book}/{chapter} ou /{version}/{book}/{chapter}/{verse}
    const verseMatch = path.match(/^\/([^\/]+)\/([^\/]+)\/(\d+)(?:\/(.+))?$/);
    if (verseMatch) {
      return handleVerse(request, env, ctx, verseMatch);
    }

    // 404 catch-all — TTL de 1h (ver NOT_FOUND_HEADERS).
    const notFoundKey = buildCacheKey({ endpoint: '404', path: path.toLowerCase() });
    return serveWithCache(request, ctx, notFoundKey, '404', () => ({
      response: new Response(NOT_FOUND_BODY, { status: 404, headers: NOT_FOUND_HEADERS }),
      etag: NOT_FOUND_ETAG,
    }));
}
