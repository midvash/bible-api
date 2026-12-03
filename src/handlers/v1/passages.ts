/**
 * GET /v1/passages?refs=<lista>&version=<slug>
 *
 * Resolve VÁRIAS referências numa resposta só. Motivação: o plugin WordPress
 * hoje faz 1 request por referência por hover; com o batch ele pré-busca todas
 * as referências de um post numa chamada.
 *
 *   /v1/passages?refs=john 3:16,genesis 1:1-3,psalms 23&version=kjv
 *
 * - Até 50 refs por request (400 acima disso) — dimensionado pro middleware
 *   SSR do plugin EmDash, que pré-aquece 10–30 referências por página.
 * - `version` é comum ao batch: versão inválida → 404 no batch inteiro.
 * - Cada ref é resolvida independente: uma ref ruim vira `{ ref, error }` no
 *   seu lugar do array, sem derrubar o batch. A ordem do array espelha o input.
 *
 * Cada item OK espelha o shape do endpoint /v1 de versículo/capítulo.
 * Envelope: `{ data: Item[], meta: { total, version, resolved, failed } }`.
 */

import type { Env } from '../../env';
import { CACHE_HEADERS, contentHeaders } from '../../env';
import { buildCacheKey, contentHash, etagFor, serveWithCache } from '../../lib/cache';
import { LICENSED_HEADERS } from '../../lib/licensed';
import { errorResponse } from '../../lib/response';
import { getVersionCatalog } from '../../versions';
import { resolveChapter } from '../../lib/resolve-chapter';
import { parseReference } from '../../lib/reference';
import { noticeTag, versionNoticeHeaders } from '../../lib/version-notice';
import { formatReference } from '../../lib/chapter';
import { displayLocale, type ApiLocale } from '../../lib/locale';
import { readerUrl } from '../../lib/reader-url';

const MAX_REFS = 50;
/**
 * Versão licenciada (modo plugin): cada ref vira uma chamada ao midvash.com,
 * então o batch é menor.
 */
const MAX_LICENSED_REFS = 20;

/**
 * TTL para batches que contêm ao menos um erro. Erros de livro/capítulo/range
 * são determinísticos, mas `chapter_not_found` depende de dado no R2 — um
 * re-upload de correção deve aparecer rápido (mesma lógica do CHAPTER_NOT_FOUND
 * em response.ts). Batches 100% OK são imutáveis (CACHE_HEADERS, 1 ano).
 */
const PARTIAL_HEADERS = {
  ...CACHE_HEADERS,
  'Cache-Control': 'public, max-age=300, s-maxage=300',
} as const;

interface PassageOk {
  ref: string;
  version: string;
  book: string;
  bookName: string;
  chapter: number;
  verse: number;
  verseEnd: number;
  text: string;
  verses: string[];
  reference: string;
  readerUrl: string;
  /** Só versão licenciada: nota de direitos do trecho, token de FUMS, corte em 25. */
  copyright?: string;
  fumsToken?: string | null;
  truncated?: boolean;
}

interface PassageError {
  ref: string;
  error: string;
}

type PassageItem = PassageOk | PassageError;

export function handleV1Passages(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const refsParam = (url.searchParams.get('refs') ?? '').trim();
  const versionParam = (url.searchParams.get('version') ?? '').toLowerCase().trim();
  const localeParam = url.searchParams.get('locale')?.trim().toLowerCase() || null;

  if (!versionParam) {
    return Promise.resolve(
      errorResponse('INVALID_PARAMS', 'Missing required query param: version.'),
    );
  }
  if (!refsParam) {
    return Promise.resolve(
      errorResponse('INVALID_PARAMS', 'Missing required query param: refs (comma-separated).'),
    );
  }

  const rawRefs = refsParam
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);

  if (rawRefs.length === 0) {
    return Promise.resolve(errorResponse('INVALID_PARAMS', 'No valid references in refs.'));
  }
  if (rawRefs.length > MAX_REFS) {
    return Promise.resolve(
      errorResponse('INVALID_PARAMS', `Too many references: ${rawRefs.length}. Max is ${MAX_REFS}.`, {
        max: MAX_REFS,
        received: rawRefs.length,
      }),
    );
  }

  // Chave de cache preserva a ORDEM do input (o array de resposta a espelha) e
  // só normaliza cada ref (lowercase + whitespace colapsado) para maximizar hits.
  const normalizedRefs = rawRefs.map((r) => r.toLowerCase().replace(/\s+/g, ' '));
  const cacheKey = buildCacheKey({
    endpoint: 'v1-passages',
    version: versionParam,
    refs: normalizedRefs.join('|'),
    // Nome do livro depende do locale; `bn` separa das entradas só em inglês.
    locale: localeParam ?? undefined,
    names: 'bn',
  });

  return serveWithCache(request, ctx, cacheKey, 'v1-passages', async () => {
    try {
      const catalog = await getVersionCatalog(env);
      // Versão que saiu da API (sem licença) vira a livre do mesmo idioma.
      const found = catalog.lookup(versionParam);
      if (!found) {
        return errorResponse('VERSION_NOT_FOUND', `Version "${versionParam}" not found.`, {
          availableVersions: catalog.versions.length,
        });
      }

      if (found.version.licensed && rawRefs.length > MAX_LICENSED_REFS) {
        return errorResponse(
          'INVALID_PARAMS',
          `Too many references for ${found.slug}: ${rawRefs.length}. Max is ${MAX_LICENSED_REFS}.`,
          { max: MAX_LICENSED_REFS, received: rawRefs.length },
        );
      }

      const locale = displayLocale(found.version.language, localeParam);
      const items: PassageItem[] = [];
      for (const ref of rawRefs) {
        items.push(await resolveOne(env, found.slug, ref, locale));
      }

      const failed = items.filter((it): it is PassageError => 'error' in it).length;
      const resolved = items.length - failed;

      const body = JSON.stringify({
        data: items,
        meta: {
          total: items.length,
          version: found.slug,
          resolved,
          failed,
          copyright:
            items.find((it): it is PassageOk => 'copyright' in it && !!it.copyright)?.copyright ??
            found.version.copyright,
          shortName: found.version.shortName,
          ...(found.notice ? { versionNotice: found.notice } : {}),
        },
      });

      // Batch imutável só quando tudo resolveu; senão TTL curto (ver PARTIAL_HEADERS).
      // Versão trocada por alias: 1 dia (ver contentHeaders).
      const headers = failed > 0
        ? { ...PARTIAL_HEADERS, ...versionNoticeHeaders(found.notice) }
        : found.version.licensed
          ? LICENSED_HEADERS
          : contentHeaders(found.notice);
      return {
        response: new Response(body, { headers }),
        // 'p2': itens de capítulo ganharam text/verse/verseEnd — bump pro
        // ETag antigo não servir 304 do shape anterior.
        etag: etagFor(['v1', 'passages', 'p2', 'cr', 'bn', locale, versionParam, failed, normalizedRefs.join('|'), ...noticeTag(found.notice), ...(found.version.licensed ? ['l', contentHash(body)] : [])]),
      };
    } catch (error) {
      console.error('[v1/passages] Error:', error);
      return errorResponse('INTERNAL_ERROR', 'Internal server error.');
    }
  });
}

/** Resolve uma referência isolada para um item do batch (nunca lança). */
async function resolveOne(
  env: Env,
  version: string,
  ref: string,
  locale: ApiLocale,
): Promise<PassageItem> {
  const parsed = parseReference(ref);
  if (!parsed) {
    return { ref, error: `Could not parse reference: "${ref}".` };
  }

  const range =
    parsed.verseStart === null
      ? null
      : { start: parsed.verseStart, end: parsed.verseEnd ?? parsed.verseStart };
  const r = await resolveChapter(env, version, parsed.bookQuery, parsed.chapter, range);

  switch (r.kind) {
    case 'version_not_found':
      // Versão já validada no batch; defensivo.
      return { ref, error: `Version "${version}" not found.` };
    case 'book_not_found':
      return {
        ref,
        error: r.didYouMean
          ? `Book "${parsed.bookRaw}" not found. Did you mean "${r.didYouMean}"?`
          : `Book "${parsed.bookRaw}" not found.`,
      };
    case 'invalid_chapter':
      return {
        ref,
        error: `Invalid chapter ${parsed.chapter}. ${r.book.names.en} has ${r.book.chapters} chapters.`,
      };
    case 'chapter_not_found':
      return {
        ref,
        error: `Chapter not found: ${r.book.names.en} ${r.chapterNum} (${r.version.shortName}).`,
      };
    case 'verse_out_of_range':
      return {
        ref,
        error: `Verse(s) out of range. ${r.book.names.en} ${r.chapterNum} has ${r.maxVerses} verses.`,
      };
  }

  // kind === 'ok' — capítulo inteiro espelha o shape de versículo (text/
  // verse/verseEnd sempre presentes), igual ao endpoint /v1 de capítulo.
  if (!r.selection) {
    return {
      ref,
      version: r.versionSlug,
      book: r.book.slugs.en,
      bookName: r.book.names[locale],
      chapter: r.chapterNum,
      verse: 1,
      verseEnd: r.verses.length,
      text: r.verses.join(' '),
      verses: r.verses,
      reference: `${r.book.names[locale]} ${r.chapterNum}`,
      readerUrl: readerUrl(r.versionSlug, r.version.language, r.book, r.chapterNum),
      ...licensedItem(r.licensed),
    };
  }

  return {
    ref,
    version: r.versionSlug,
    book: r.book.slugs.en,
    bookName: r.book.names[locale],
    chapter: r.chapterNum,
    verse: r.selection.range.start,
    verseEnd: r.selection.range.end,
    text: r.selection.text,
    verses: r.selection.verses,
    reference: formatReference(r.book, r.chapterNum, r.selection.range.start, r.selection.range.end, locale),
    readerUrl: readerUrl(
      r.versionSlug,
      r.version.language,
      r.book,
      r.chapterNum,
      r.selection.range.start,
      r.selection.range.end,
    ),
    ...licensedItem(r.licensed),
  };
}

function licensedItem(
  licensed: { copyright: string; fumsToken: string | null; truncated: boolean } | null,
): Pick<PassageOk, 'copyright' | 'fumsToken' | 'truncated'> {
  return licensed
    ? { copyright: licensed.copyright, fumsToken: licensed.fumsToken, truncated: licensed.truncated }
    : {};
}
