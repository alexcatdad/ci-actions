import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const workflow = Bun.YAML.parse(await Bun.file('.github/workflows/pages-redirect.yml').text()) as any;
const job = workflow.jobs.redirect;

function generate(repo: string, destination: string, check: (dir: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'redirect-'));
  try {
    mkdirSync(join(root, 'site/work/print'), { recursive: true });
    for (const name of ['index.html', 'work/print/index.html', '404.html', 'app.js', 'CNAME']) {
      writeFileSync(join(root, 'site', name), 'original');
    }
    const result = Bun.spawnSync(['bash', '-c', job.steps[1].run], {
      cwd: root,
      env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'owner/' + repo, DESTINATION: destination },
    });
    if (result.exitCode) throw Error(result.stderr.toString());
    check(join(root, 'redirects'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function redirect(file: string, pathname: string) {
  const script = readFileSync(file, 'utf8').match(/<script>([\s\S]*)<\/script>/)![1];
  let target: string | undefined;
  const location = { pathname, search: '?a=%26&b=2', hash: '#part', replace: (value: string) => { target = value; } };
  runInNewContext(script, { URL, location });
  return target;
}

test('account pages mirror only known HTML routes and preserve query and hash', () => {
  expect(job.if).toContain("github.ref == 'refs/heads/main'");
  generate('owner.github.io', 'https://example.org', dir => {
    expect(redirect(join(dir, 'index.html'), '/')).toBe('https://example.org/?a=%26&b=2#part');
    expect(redirect(join(dir, 'work/print/index.html'), '/work/print/')).toBe('https://example.org/work/print/?a=%26&b=2#part');
    for (const name of ['404.html', 'app.js', 'CNAME']) expect(existsSync(join(dir, name))).toBe(false);
  });
});

test('project fallback strips only its own base and keeps the configured origin', () => {
  generate('widget', 'https://widget.example.org', dir => {
    const file = join(dir, '404.html');
    expect(redirect(file, '/widget/help/')).toBe('https://widget.example.org/help/?a=%26&b=2#part');
    expect(redirect(file, '/widget//attacker.invalid/')).toBe('https://widget.example.org//attacker.invalid/?a=%26&b=2#part');
    expect(redirect(file, '/another/')).toBeUndefined();
  });
});

test('rejects unsafe or looping destinations', () => {
  for (const value of ['http://example.org', 'https://owner.github.io', 'https://x.org/a', 'https://x.org?next=a']) {
    expect(() => generate('widget', value, () => {})).toThrow('Expected a new HTTPS origin');
  }
});
