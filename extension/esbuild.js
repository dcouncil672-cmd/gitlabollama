// esbuild config: bundles the web extension into a single file for the Web IDE worker.
const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'browser',
    outdir: 'dist/web',
    external: ['vscode'],
    logLevel: 'warning',
    define: {
      global: 'globalThis',
    },
  });

  if (watch) {
    await ctx.watch();
    console.log('[watch] esbuild watching for changes...');
  } else {
    await ctx.rebuild();
    await ctx.dispose();
    console.log('[build] dist/web/extension.js written');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});