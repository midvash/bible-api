import { describe, expect, it } from 'vitest';
import { resolveChapter } from '../src/lib/resolve-chapter';
import { licensedFields, licensedTag } from '../src/lib/licensed';
import type { Env } from '../src/env';

const PLUGIN_CATALOG = [
  {
    slug: 'nvt',
    name: 'Nova Versão Transformadora',
    shortName: 'NVT',
    language: 'pt-br',
    hasOldTestament: true,
    hasNewTestament: true,
    totalBooks: 66,
    totalChapters: 1189,
    restricted: true,
    licensed: true,
  },
];

interface Call {
  url: string;
  ip: string | null;
}

/** Env de plugin: R2 só tem o catálogo; o texto vem do midvash.com fake. */
function makeEnv(upstream: (url: URL) => Response, opts: { plugin?: boolean } = {}) {
  const calls: Call[] = [];
  const r2Keys: string[] = [];
  const env = {
    PLUGIN_MODE: opts.plugin ?? true,
    CLIENT_IP: '203.0.113.7',
    R2_BUCKET: {
      async get(key: string) {
        r2Keys.push(key);
        if (key === 'catalog/plugin-versions.json') return { json: async () => PLUGIN_CATALOG };
        return null;
      },
    },
    MIDVASH_API: {
      async fetch(input: string, init?: RequestInit) {
        const headers = new Headers(init?.headers);
        calls.push({ url: input, ip: headers.get('CF-Connecting-IP') });
        return upstream(new URL(input));
      },
    },
  } as unknown as Env;
  return { env, calls, r2Keys };
}

const OK_BODY = {
  version: 'nvt',
  book: 'john',
  chapter: 3,
  verse: 16,
  verseEnd: 17,
  verses: [
    { number: 16, text: 'Porque Deus amou tanto o mundo…' },
    { number: 17, text: 'Deus enviou seu Filho…' },
  ],
  truncated: false,
  copyright: 'Tyndale House Foundation.\nTexto fornecido por API.Bible.',
  fumsToken: 'tok123',
};

describe('versão licenciada no modo plugin', () => {
  it('busca o trecho no midvash.com, com o IP de quem chamou, e nunca lê o R2', async () => {
    const { env, calls, r2Keys } = makeEnv(() => Response.json(OK_BODY));
    const r = await resolveChapter(env, 'nvt', 'joao', 3, { start: 16, end: 17 });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.selection?.text).toBe('Porque Deus amou tanto o mundo… Deus enviou seu Filho…');
    expect(r.selection?.range).toEqual({ start: 16, end: 17 });
    expect(r.licensed).toEqual({ truncated: false });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe('/api/v1/plugin/verses');
    expect(url.searchParams.get('book')).toBe('john');
    expect(url.searchParams.get('verses')).toBe('16-17');
    expect(calls[0].ip).toBe('203.0.113.7');
    expect(r2Keys.filter((k) => k.startsWith('nvt/'))).toEqual([]);
  });

  it('capítulo inteiro pede do começo e devolve o que veio (até 25)', async () => {
    const { env, calls } = makeEnv(() => Response.json({ ...OK_BODY, verse: 1, verseEnd: 2, truncated: true }));
    const r = await resolveChapter(env, 'nvt', 'john', 3, null);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.selection).toBeNull();
    expect(r.verses).toHaveLength(2);
    expect(r.licensed?.truncated).toBe(true);
    expect(new URL(calls[0].url).searchParams.has('verses')).toBe(false);
  });

  it('versículo além do fim vira verse_out_of_range com o total do capítulo', async () => {
    const { env } = makeEnv(() => Response.json({ error: 'x', maxVerses: 36 }, { status: 404 }));
    const r = await resolveChapter(env, 'nvt', 'john', 3, { start: 40, end: 40 });
    expect(r.kind).toBe('verse_out_of_range');
    if (r.kind !== 'verse_out_of_range') return;
    expect(r.maxVerses).toBe(36);
  });

  it('erro do midvash.com lança (vira 500 sem cache no handler)', async () => {
    const { env } = makeEnv(() => new Response('boom', { status: 503 }));
    await expect(resolveChapter(env, 'nvt', 'john', 3, { start: 16, end: 16 })).rejects.toThrow();
  });

  it('429 do midvash.com também lança', async () => {
    const { env } = makeEnv(() => Response.json({ error: 'muitas' }, { status: 429 }));
    await expect(resolveChapter(env, 'nvt', 'john', 3, { start: 16, end: 16 })).rejects.toThrow();
  });
});

describe('licensedTag', () => {
  it('vazio pra versão comum; muda quando o texto muda', () => {
    expect(licensedTag(null, ['a'])).toEqual([]);
    const lic = { truncated: false };
    expect(licensedTag(lic, ['a'])).not.toEqual(licensedTag(lic, ['b']));
  });
});

describe('licensedFields', () => {
  it('versão licenciada sai sem nota de direitos nem fumsToken', () => {
    expect(licensedFields({ truncated: true }, 'ARA © SBB')).toEqual({ truncated: true });
  });
  it('as outras levam o copyright da versão', () => {
    expect(licensedFields(null, 'KJV, domínio público')).toEqual({ copyright: 'KJV, domínio público' });
  });
});
