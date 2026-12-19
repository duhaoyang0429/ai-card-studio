import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { settings, out, sample, save } from './common.mjs';
import { defaultCover, defaultDeckSettings } from '../../packages/shared/dist/index.js';
const req = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { PrismaClient } = req('@prisma/client');
const { FlywheelService } = req('./dist/flywheel/flywheel.service.js');
const { ArticlesService } = req('./dist/articles/articles.service.js');
const { DecksService } = req('./dist/decks/decks.service.js');
const cfg = settings(),
  password = randomUUID(),
  name = 'rcs-bench-' + randomUUID();
const image = process.env.BENCH_POSTGRES_IMAGE ?? 'postgres:17-alpine';
const imageId = execFileSync('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], {
  encoding: 'utf8',
}).trim();
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const cases = sample(
  readFileSync(out + 'data/iterater-sent.json', 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l))
    .filter((r) => r.before_sent.trim() && r.after_sent.trim()),
  Math.min(100, cfg.limit),
);
docker(
  'run',
  '-d',
  '--rm',
  '--name',
  name,
  '--tmpfs',
  '/var/lib/postgresql/data',
  '-p',
  '127.0.0.1::5432',
  '-e',
  'POSTGRES_PASSWORD',
  image,
);
let db;
try {
  const port = docker('port', name, '5432/tcp').split(':').at(-1);
  const url = 'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
  for (let i = 0; i < 60; i++) {
    try {
      docker('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  execFileSync(
    process.execPath,
    [
      req.resolve('prisma/build/index.js'),
      'db',
      'push',
      '--skip-generate',
      '--schema',
      'apps/server/prisma/schema.prisma',
    ],
    { env: { ...process.env, DATABASE_URL: url } },
  );
  db = new PrismaClient({ datasourceUrl: url });
  const userId = 'bench',
    articles = new ArticlesService(db),
    decks = new DecksService(db, articles);
  const service = new FlywheelService(db, decks, articles, { embed: async () => null, model: null });
  await db.user.create({ data: { id: userId, username: userId, passwordHash: 'unused' } });
  const rows = [];
  for (const [i, r] of cases.entries()) {
    const id = 'deck-' + i,
      aid = 'article-' + i,
      title = r.before_sent.trim().slice(0, 80),
      cover = defaultCover(title);
    const blocks = (t) => [{ kind: 'p', id: 'p', text: t.trim() }];
    await db.article.create({
      data: { id: aid, userId, title, markdown: r.before_sent, blocks: [], images: [] },
    });
    await db.deck.create({
      data: {
        id,
        articleId: aid,
        contentType: 'opinion',
        cover,
        blocks: blocks(r.after_sent),
        settings: defaultDeckSettings(),
        disabledBlockIds: [],
        aiSnapshot: { blocks: blocks(r.before_sent), cover },
      },
    });
    const first = await service.finalizeDeck(id, userId),
      second = await service.finalizeDeck(id, userId);
    rows.push({
      id,
      source: r.doc_id,
      depth: r.revision_depth,
      stable: first.sample.id === second.sample.id,
      hasSnapshot: second.sample.editDiff.hasAiSnapshot,
    });
  }
  for (const [i, row] of rows.entries()) {
    const r = cases[i],
      article = { title: r.before_sent.trim().slice(0, 80), markdown: r.before_sent };
    const open = await service.retrieveForArticle(userId, article, {});
    const gated = await service.retrieveForArticle(userId, article, { excludeDeckId: row.id });
    const noBudget = await service.retrieveForArticle(userId, article, {
      excludeDeckId: row.id,
      maxChars: 1000000,
    });
    const extended = { excludeDeckId: row.id, topK: 10 };
    const stress = await service.retrieveForArticle(userId, article, extended);
    const unbounded = await service.retrieveForArticle(userId, article, { ...extended, maxChars: 1000000 });
    Object.assign(row, {
      topTenChars: stress.injectedChars,
      topTenUncapped: unbounded.injectedChars,
      selfBefore: open.matches.some((m) => m.sample.deckId === row.id),
      selfAfter: gated.matches.some((m) => m.sample.deckId === row.id),
      chars: gated.injectedChars,
      uncapped: noBudget.injectedChars,
      matched: gated.matches.length,
    });
  }
  const summary = {
    cases: rows.length,
    writes: 2 * rows.length,
    stored: await db.styleSample.count(),
    stable: rows.filter((r) => r.stable).length,
    selfBefore: rows.filter((r) => r.selfBefore).length,
    selfAfter: rows.filter((r) => r.selfAfter).length,
    topTenOverBefore: rows.filter((r) => r.topTenUncapped > 1200).length,
    topTenOverAfter: rows.filter((r) => r.topTenChars > 1200).length,
    overBefore: rows.filter((r) => r.uncapped > 1200).length,
    overAfter: rows.filter((r) => r.chars > 1200).length,
  };
  save('flywheel-postgres', { limit: cfg.limit, provider: 'offline' }, { imageId, summary, rows });
} finally {
  try {
    await db?.$disconnect();
  } finally {
    docker('rm', '-f', name);
  }
}
