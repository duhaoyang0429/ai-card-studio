import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve, relative, sep } from 'node:path';

export const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { build } = createRequire(webRequire.resolve('vite'))('esbuild');
export function gitSource(revision, path) {
  return execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8', maxBuffer: 12e6 });
}

// Resolve the entry point and its local imports from the same revision or source reader.
export async function loadEntry(revision, path, extra = '', mocks = {}) {
  const read = typeof revision === 'function' ? revision : (name) => gitSource(revision, name);
  const base = dirname(resolve(path));
  const result = await build({
    stdin: { contents: read(path) + '\n' + extra, loader: 'tsx', resolveDir: base },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    plugins: [
      {
        name: 'benchmark-boundaries',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: 'mock' } : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
          b.onResolve({filter:/^@rcs\/shared$/}, () => ({path: resolve('packages/shared/src/index.ts')}));
          b.onLoad({filter:/\.tsx?$/,namespace:'file'}, ({path:file}) => {
            const name = relative(process.cwd(), file).split(sep).join('/');
            if (!/^(apps|packages)\/[^/]+\/src\//.test(name)) return;
            return { contents: read(name), loader: name.endsWith('.tsx') ? 'tsx' : 'ts', resolveDir: dirname(file) };
          });
        },
      },
    ],
  });
  const compiled = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(
    compiled,
    compiled.exports,
    webRequire,
  );
  return compiled.exports;
}
