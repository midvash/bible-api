/**
 * Versões licenciadas (API.Bible: ARA, ARC, NAA, NTLH, NLT, NVT, NTV, MSG).
 *
 * Só existem no catálogo dos plugins (`licensed: true`). O texto vem do R2
 * como o de qualquer versão, renovado toda semana junto com o D1
 * (`scripts/api-bible-sync.ts` no monorepo): texto do API.Bible não pode
 * passar de 30 dias, então o cache dessas respostas é de no máximo 7 dias
 * (`LICENSED_CACHE_CONTROL`), nunca imutável. A resposta vai sem nota de
 * direitos e sem token de FUMS (decisão de 03/12/2026).
 */

import { JSON_BASE_HEADERS } from '../env';
import { contentHash } from './cache';

/** 1 dia no cliente, 7 no edge: nunca imutável (texto e direitos podem mudar). */
export const LICENSED_CACHE_CONTROL = 'public, max-age=86400, s-maxage=604800';

export const LICENSED_HEADERS = {
  ...JSON_BASE_HEADERS,
  'Cache-Control': LICENSED_CACHE_CONTROL,
} as const;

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
