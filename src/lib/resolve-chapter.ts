/**
 * Resolução de capítulo — o pipeline único atrás das rotas de conteúdo
 * bíblico (`/{version}/{book}/{chapter}[/{verses}]`, legado e /v1).
 *
 * Recebe versão e livro crus (como o cliente escreveu) e capítulo/intervalo
 * já parseados — o parse é do chamador (URL: `parseInt` + `parseVerseParam`;
 * texto livre: `parseReference`) — e devolve um `ChapterResolution`
 * discriminado. Os handlers são serializadores finos por cima: escolhem
 * envelope e texto de mensagem, nunca re-implementam a resolução.
 *
 * Esconde: catálogo de versões (R2), lookup de livro (aliases, decode),
 * fetch do capítulo (R2 + cache de isolate; versão licenciada vem do
 * midvash.com, `lib/licensed.ts`), validação de intervalo de
 * versículos e sugestões "did you mean".
 */

import type { VersionNotice } from './version-notice';
import type { Env } from '../env';
import type { BookDefinition } from '../books';
import { getVersionCatalog, type VersionDefinition } from '../versions';
import { lookupBook } from './book-lookup';
import { extractVerses, fetchChapterFromR2, formatReference, type VerseRange } from './chapter';
import { fetchLicensedPassage } from './licensed';

/** Versão licenciada (API.Bible): direitos e FUMS do trecho devolvido. */
export interface LicensedInfo {
  /** Nota da editora + atribuição ao API.Bible. Vai no lugar do copyright da versão. */
  copyright: string;
  fumsToken: string | null;
  /** O pedido passava de 25 versículos (ou era o capítulo inteiro) e foi cortado. */
  truncated: boolean;
}

export type ChapterResolution =
  | {
      kind: 'ok';
      versionSlug: string;
      version: VersionDefinition;
      /** A versão pedida saiu da API e a livre respondeu no lugar. */
      notice: VersionNotice | null;
      book: BookDefinition;
      chapterNum: number;
      /**
       * Todos os versículos do capítulo. Versão licenciada: só os devolvidos
       * (no máximo 25, do começo quando o pedido foi o capítulo inteiro).
       */
      verses: string[];
      /** Presente só em versão licenciada (modo plugin). */
      licensed: LicensedInfo | null;
      /** Presente apenas quando a URL pediu versículo/intervalo. */
      selection: {
        range: VerseRange;
        verses: string[];
        text: string;
        /** Referência humana em inglês ("John 3:16-18"). */
        reference: string;
      } | null;
    }
  | { kind: 'version_not_found'; didYouMean: string | null }
  | {
      kind: 'book_not_found';
      /** Livro como o cliente escreveu, sem pct-encoding (pra mensagem). */
      bookDecoded: string;
      didYouMean: string | null;
    }
  | { kind: 'invalid_chapter'; book: BookDefinition }
  | { kind: 'chapter_not_found'; versionSlug: string; version: VersionDefinition; book: BookDefinition; chapterNum: number }
  | {
      kind: 'verse_out_of_range';
      book: BookDefinition;
      chapterNum: number;
      maxVerses: number;
      range: VerseRange;
    };

export async function resolveChapter(
  env: Env,
  versionParam: string,
  bookParam: string,
  chapterNum: number,
  /** null = capítulo inteiro. */
  range: VerseRange | null,
): Promise<ChapterResolution> {
  const catalog = await getVersionCatalog(env);
  const found = catalog.lookup(versionParam);
  if (!found) {
    return { kind: 'version_not_found', didYouMean: catalog.suggest(versionParam) };
  }
  // Slug efetivo: versão que saiu da API chega aqui já trocada pela livre.
  const { slug: versionSlug, version, notice } = found;

  const lookup = lookupBook(bookParam);
  if (!lookup.book) {
    return { kind: 'book_not_found', bookDecoded: lookup.decoded, didYouMean: lookup.didYouMean };
  }
  const { book } = lookup;

  if (!Number.isInteger(chapterNum) || chapterNum < 1 || chapterNum > book.chapters) {
    return { kind: 'invalid_chapter', book };
  }

  if (version.licensed) {
    // Defensivo: o catálogo aberto nem lista as licenciadas.
    if (!env.PLUGIN_MODE) return { kind: 'version_not_found', didYouMean: null };
    const res = await fetchLicensedPassage(env, versionSlug, book.slugs.en, chapterNum, range);
    if (res.kind === 'chapter_not_found') {
      return { kind: 'chapter_not_found', versionSlug, version, book, chapterNum };
    }
    if (res.kind === 'verse_out_of_range') {
      return { kind: 'verse_out_of_range', book, chapterNum, maxVerses: res.maxVerses ?? 0, range: range! };
    }
    const p = res.passage;
    const licensed: LicensedInfo = { copyright: p.copyright, fumsToken: p.fumsToken, truncated: p.truncated };
    if (!range) {
      return { kind: 'ok', versionSlug, version, notice, book, chapterNum, verses: p.verses, licensed, selection: null };
    }
    return {
      kind: 'ok',
      versionSlug,
      version,
      notice,
      book,
      chapterNum,
      verses: p.verses,
      licensed,
      selection: {
        range: p.range,
        verses: p.verses,
        text: p.verses.join(' '),
        reference: formatReference(book, chapterNum, p.range.start, p.range.end, 'en'),
      },
    };
  }

  const verses = await fetchChapterFromR2(env, versionSlug, book.id, chapterNum);
  if (!verses || verses.length === 0) {
    return { kind: 'chapter_not_found', versionSlug, version, book, chapterNum };
  }

  if (!range) {
    return { kind: 'ok', versionSlug, version, notice, book, chapterNum, verses, licensed: null, selection: null };
  }

  const selected = extractVerses(verses, range.start, range.end);
  if (!selected) {
    return {
      kind: 'verse_out_of_range',
      book,
      chapterNum,
      maxVerses: verses.length,
      range,
    };
  }

  return {
    kind: 'ok',
    versionSlug,
    version,
    notice,
    book,
    chapterNum,
    verses,
    licensed: null,
    selection: {
      range,
      verses: selected,
      text: selected.join(' '),
      reference: formatReference(book, chapterNum, range.start, range.end, 'en'),
    },
  };
}
