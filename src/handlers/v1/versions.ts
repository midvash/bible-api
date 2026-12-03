import {
  getVersionCatalog,
  type VersionCatalog,
  type VersionDefinition,
} from '../../versions';
import { METADATA_HEADERS, type Env } from '../../env';
import { contentHash, etagFor, normalizeCacheKey, serveWithCache } from '../../lib/cache';
import { errorResponse } from '../../lib/response';

/**
 * O catálogo muda sem deploy (o monorepo republica o JSON no R2), então lista e
 * detalhe de versão são METADATA (1 dia), não imutáveis: versão nova aparece em
 * até 24h. ETag vem do corpo — catálogo mudou, ETag muda, sem 304 velho.
 *
 * `gen` na cache key: entradas antigas foram gravadas com `immutable, 1 ano`
 * no Cache API (que sobrevive a deploy); a geração nova não as enxerga.
 */
const CACHE_GEN = 2;

function serializeVersion(v: VersionDefinition) {
  return {
    slug: v.slug,
    name: v.name,
    shortName: v.shortName,
    language: v.language,
    hasOldTestament: v.hasOldTestament,
    hasNewTestament: v.hasNewTestament,
    totalBooks: v.totalBooks,
    totalChapters: v.totalChapters,
    // Aditivos — só saem quando o catálogo do R2 os traz (monorepo enriquecido).
    ...(v.localizedNames ? { localizedNames: v.localizedNames } : {}),
    ...(v.copyright ? { copyright: v.copyright } : {}),
    // Só no catálogo dos plugins (pedido com a chave).
    ...(v.restricted ? { restricted: true } : {}),
    // Licenciada (API.Bible): até 25 versículos por pedido, com nota de
    // direitos e `fumsToken` em cada trecho (relatar o uso pelo navegador).
    ...(v.licensed ? { licensed: true } : {}),
  };
}

/**
 * Bodies pré-serializados por isolate. Antes eram constantes de module scope
 * (o catálogo vinha de um import build-time); agora o catálogo vem do R2, então
 * derivamos lazy a partir dele e memoizamos — input estável, stringify uma vez.
 * Só memoiza quando há dados (catálogo vazio = degradação transitória do R2).
 */
interface PrebakedVersions {
  allBody: string;
  byLanguage: Record<string, string>;
  listEtag: string;
}
// Memo por catálogo (WeakMap): o aberto e o dos plugins geram corpos diferentes.
const prebaked = new WeakMap<VersionCatalog, PrebakedVersions>();

function getPrebaked(catalog: VersionCatalog): PrebakedVersions {
  const memo = prebaked.get(catalog);
  if (memo) return memo;

  const allData = catalog.versions.map(serializeVersion);
  const allBody = JSON.stringify({ data: allData, meta: { total: allData.length } });

  const byLanguage: Record<string, string> = {};
  const langs = new Set(catalog.versions.map((v) => v.language));
  for (const lang of langs) {
    const filtered = catalog.versions.filter((v) => v.language === lang).map(serializeVersion);
    byLanguage[lang] = JSON.stringify({
      data: filtered,
      meta: { total: filtered.length, language: lang },
    });
  }

  const result: PrebakedVersions = {
    allBody,
    byLanguage,
    listEtag: etagFor(['v1', 'versions', contentHash(allBody)]),
  };
  if (catalog.versions.length > 0) prebaked.set(catalog, result);
  return result;
}

/**
 * GET /v1/versions[?language=pt-br|en|es|...]
 */
export function handleV1VersionsList(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Mesmo valor na chave e no corpo: `?language=%20` não pode colidir com a
  // lista inteira nem ganhar entrada própria no edge.
  const lang = (new URL(request.url).searchParams.get('language') ?? '').toLowerCase().trim();

  return serveWithCache(request, ctx, normalizeCacheKey(request, { language: lang, gen: CACHE_GEN }), 'v1-versions-list', async () => {
    const { allBody, byLanguage, listEtag } = getPrebaked(await getVersionCatalog(env));

    if (!lang) {
      return { response: new Response(allBody, { headers: METADATA_HEADERS }), etag: listEtag };
    }

    const body = byLanguage[lang] ?? JSON.stringify({ data: [], meta: { total: 0, language: lang } });
    return {
      response: new Response(body, { headers: METADATA_HEADERS }),
      etag: etagFor(['v1', 'versions', lang, contentHash(body)]),
    };
  });
}

/**
 * GET /v1/versions/{slug}
 */
export function handleV1VersionDetail(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  slug: string,
): Promise<Response> {
  return serveWithCache(request, ctx, normalizeCacheKey(request, { gen: CACHE_GEN }), 'v1-version-detail', async () => {
    const catalog = await getVersionCatalog(env);
    const versionSlug = slug.toLowerCase().trim();
    // Versão que saiu da API (alias) responde com a livre que a substitui,
    // igual às rotas de conteúdo.
    const found = catalog.lookup(versionSlug);
    if (!found) {
      return errorResponse('VERSION_NOT_FOUND', `Version "${slug}" not found.`, {
        availableVersions: catalog.versions.length,
      });
    }

    const body = JSON.stringify({ data: serializeVersion(found.version) });
    return {
      response: new Response(body, { headers: METADATA_HEADERS }),
      etag: etagFor(['v1', 'version', versionSlug, contentHash(body)]),
    };
  });
}
