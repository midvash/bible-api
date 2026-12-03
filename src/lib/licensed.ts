/**
 * Versões licenciadas (API.Bible: ARA, ARC, NAA, NTLH, NLT, NVT, NTV, MSG).
 *
 * Só existem no catálogo dos plugins (`licensed: true`) e o texto NUNCA vem do
 * R2: vem do midvash.com (`/api/v1/plugin/verses`, D1 da versão, renovado pelo
 * sync do API.Bible), pelo service binding `MIDVASH_API`. Texto do API.Bible
 * não pode passar de 30 dias: o cache dessas respostas é de no máximo 7 dias
 * (`LICENSED_CACHE_CONTROL`).
 *
 * O midvash.com devolve no máximo 25 versículos por chamada (`truncated`).
 * A resposta da api.midvash.com leva só o texto: sem nota de direitos e sem
 * token de FUMS (decisão de 03/12/2026: o plugin mostra um trecho curto num
 * tooltip).
 */

import type { Env } from '../env';
import { JSON_BASE_HEADERS } from '../env';
import type { VerseRange } from './chapter';
import { contentHash } from './cache';

/** Origem do trecho: a rota do midvash-internal-api (o host não importa no binding). */
const LICENSED_ORIGIN = 'https://midvash.com/api/v1/plugin/verses';

/** 1 dia no cliente, 7 no edge: nunca imutável (texto e direitos podem mudar). */
export const LICENSED_CACHE_CONTROL = 'public, max-age=86400, s-maxage=604800';

export const LICENSED_HEADERS = {
  ...JSON_BASE_HEADERS,
  'Cache-Control': LICENSED_CACHE_CONTROL,
} as const;

export interface LicensedPassage {
  /** Primeiro e último versículo devolvidos (pode ser menos que o pedido). */
  range: VerseRange;
  verses: string[];
  /** O pedido passava de 25 versículos e foi cortado. */
  truncated: boolean;
}

export type LicensedResult =
  | { kind: 'ok'; passage: LicensedPassage }
  | { kind: 'chapter_not_found' }
  | { kind: 'verse_out_of_range'; maxVerses: number | null };

interface UpstreamBody {
  verse?: number;
  verseEnd?: number;
  verses?: { number: number; text: string }[];
  truncated?: boolean;
  maxVerses?: number;
  error?: string;
}

/**
 * Busca o trecho no midvash.com. `range` null = do começo do capítulo (até 25).
 * Erro de rede, 429 ou 5xx lança: o handler responde 500 `no-store` e nada
 * entra no cache.
 */
export async function fetchLicensedPassage(
  env: Env,
  versionSlug: string,
  bookSlugEn: string,
  chapter: number,
  range: VerseRange | null,
): Promise<LicensedResult> {
  if (!env.MIDVASH_API) throw new Error('MIDVASH_API binding ausente');

  const url = new URL(LICENSED_ORIGIN);
  url.searchParams.set('version', versionSlug);
  url.searchParams.set('book', bookSlugEn);
  url.searchParams.set('chapter', String(chapter));
  if (range) {
    url.searchParams.set('verses', range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`);
  }

  // O limite por IP do midvash.com vale pro site que chamou (o servidor do
  // WordPress, o EmDash), não pra este worker inteiro.
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (env.CLIENT_IP) headers['CF-Connecting-IP'] = env.CLIENT_IP;

  const res = await env.MIDVASH_API.fetch(url.toString(), { headers });
  if (res.status === 404 || res.status === 400) {
    const body = (await res.json().catch(() => ({}))) as UpstreamBody;
    if (range && res.status === 404 && typeof body.maxVerses === 'number') {
      return { kind: 'verse_out_of_range', maxVerses: body.maxVerses };
    }
    if (range && res.status === 400) return { kind: 'verse_out_of_range', maxVerses: null };
    return { kind: 'chapter_not_found' };
  }
  if (!res.ok) throw new Error(`midvash.com respondeu ${res.status} (${versionSlug} ${bookSlugEn} ${chapter})`);

  const body = (await res.json()) as UpstreamBody;
  const verses = (body.verses ?? []).map((v) => v.text);
  if (verses.length === 0 || typeof body.verse !== 'number' || typeof body.verseEnd !== 'number') {
    throw new Error(`resposta inesperada do midvash.com (${versionSlug} ${bookSlugEn} ${chapter})`);
  }
  return {
    kind: 'ok',
    passage: {
      range: { start: body.verse, end: body.verseEnd },
      verses,
      truncated: body.truncated === true,
    },
  };
}

/** Trecho de versão licenciada: cache de no máximo 7 dias, nunca imutável. */
export function withLicensedCache(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', LICENSED_CACHE_CONTROL);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Campos de direitos e corte da resposta. Versão licenciada: sem nota de
 * direitos, só `truncated`. As outras: o `copyright` da versão.
 */
export function licensedFields(
  licensed: { truncated: boolean } | null,
  fallbackCopyright: string | undefined,
): { copyright?: string; truncated?: boolean } {
  if (!licensed) return { copyright: fallbackCopyright };
  return { truncated: licensed.truncated };
}

/**
 * Pedaço do ETag de um trecho licenciado: muda quando o texto muda
 * (o sync do API.Bible reescreve o D1), pra revalidação não prender corpo velho.
 */
export function licensedTag(licensed: object | null, verses: readonly string[]): string[] {
  if (!licensed) return [];
  return ['l', contentHash(verses.join('\n'))];
}
