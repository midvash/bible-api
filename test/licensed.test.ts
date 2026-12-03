import { describe, expect, it } from 'vitest';
import { resolveChapter } from '../src/lib/resolve-chapter';
import { lookupBook } from '../src/lib/book-lookup';
import { licensedFields, licensedTag } from '../src/lib/licensed';
import type { Env } from '../src/env';

const JOHN_ID = lookupBook('john').book!.id;

const NVT = {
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
};

/** Env de plugin: catálogo dos plugins + João 3 da NVT no R2. */
function makeEnv(plugin: boolean) {
  return {
    PLUGIN_MODE: plugin,
    R2_BUCKET: {
      async get(key: string) {
        if (key === 'catalog/plugin-versions.json' || key === 'catalog/versions.json') {
          return { json: async () => [NVT] };
        }
        if (key === `nvt/${JOHN_ID}/3.json`) {
          return { text: async () => JSON.stringify(Array.from({ length: 36 }, (_, i) => `v${i + 1}`)) };
        }
        return null;
      },
    },
  } as unknown as Env;
}

describe('versão licenciada', () => {
  it('no modo plugin, lê o capítulo do R2 e marca como licenciada', async () => {
    const r = await resolveChapter(makeEnv(true), 'nvt', 'joao', 3, { start: 16, end: 17 });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.selection?.text).toBe('v16 v17');
    expect(r.licensed).toEqual({ truncated: false });
  });

  it('capítulo inteiro vem completo', async () => {
    const r = await resolveChapter(makeEnv(true), 'nvt', 'john', 3, null);
    expect(r.kind === 'ok' && r.verses.length).toBe(36);
  });

  it('sem o modo plugin, não existe', async () => {
    const r = await resolveChapter(makeEnv(false), 'nvt', 'john', 3, { start: 16, end: 16 });
    expect(r.kind).toBe('version_not_found');
  });
});

describe('licensedFields', () => {
  it('versão licenciada sai sem nota de direitos', () => {
    expect(licensedFields({ truncated: false }, 'NVT © Mundo Cristão')).toEqual({ truncated: false });
  });
  it('as outras levam o copyright da versão', () => {
    expect(licensedFields(null, 'KJV, domínio público')).toEqual({ copyright: 'KJV, domínio público' });
  });
});

describe('licensedTag', () => {
  it('vazio pra versão comum; muda quando o texto muda', () => {
    expect(licensedTag(null, ['a'])).toEqual([]);
    expect(licensedTag({}, ['a'])).not.toEqual(licensedTag({}, ['b']));
  });
});
