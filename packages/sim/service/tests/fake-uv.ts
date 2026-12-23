/**
 * A fake `uv` and a fake uv project for setup tests: real child processes, no network. The fake
 * `uv sync` creates `<project>/.venv/bin/<script>`, a wrapper that answers `prepare-phantoms` and
 * serves the bundled fake engine for `serve`. The fakes find their markers and call log from the
 * project they serve, so the `uv` of one fake project can set up another. Every call is appended to `calls`. Behaviour is
 * steered by marker files in `root`: `uv-delay`, `phantoms-delay` (seconds to sleep, with a
 * progress line first), `uv-fail` and `phantoms-fail` (exit non-zero).
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveEngine, type EngineConfig } from '../src/launch.ts'

const FAKE_ENGINE = fileURLToPath(new URL('../src/fake-engine.ts', import.meta.url))

export interface FakeProject {
  root: string
  project: string
  script: string
  uv: string
  phantomDir: string
  /** A managed local engine on this project. */
  engine: EngineConfig
  /** Lines the fake `uv` and the fake console script appended, in order. */
  calls(): Promise<string[]>
  /** Set (or with `undefined` remove) a marker file that steers the fakes. */
  mark(name: 'uv-delay' | 'phantoms-delay' | 'uv-fail' | 'phantoms-fail', value: string | undefined): Promise<void>
  /** The pid of the last fake `uv` that ran. */
  uvPid(): Promise<number>
  /** Change what the stamps hash: `uv.lock` or the phantom definitions. */
  touch(what: 'lock' | 'phantoms'): Promise<void>
}

/**
 * @param root - an empty temporary directory the fake owns.
 * @returns the fake project; its engine's phantom directory is inside `root`.
 */
export async function makeFakeProject(root: string): Promise<FakeProject> {
  const script = 'fake-mcp'
  const project = join(root, 'project')
  const phantomDir = join(root, 'phantoms')
  const callLog = join(root, 'calls.log')
  await mkdir(join(project, 'src', 'fake_mcp'), { recursive: true })
  await writeFile(join(project, 'uv.lock'), 'lock v1\n')
  await writeFile(join(project, 'pyproject.toml'), '[project]\nname = "fake-mcp"\n')
  await writeFile(join(project, 'src', 'fake_mcp', 'phantoms.py'), '# phantoms v1\n')
  await writeFile(callLog, '')
  const marker = (name: string) => join(root, name)
  // Both scripts find their files from the project they serve (`<root>/project`), so one fake `uv` serves every fake project.
  const wrapper = `#!/bin/sh
root="$(cd "$(dirname "$0")/../../.." && pwd)"
cmd="$1"; shift
case "$cmd" in
  prepare-phantoms)
    echo "prepare $*" >> "$root/calls.log"
    echo "downloading BrainWeb (fake)"
    if [ -f "$root/phantoms-delay" ]; then sleep "$(cat "$root/phantoms-delay")"; fi
    if [ -f "$root/phantoms-fail" ]; then echo "error: BrainWeb is unreachable" >&2; exit 4; fi
    mkdir -p "$2"
    ;;
  serve)
    out=""
    while [ $# -gt 0 ]; do if [ "$1" = "--out" ]; then out="$2"; fi; shift; done
    echo "serve" >> "$root/calls.log"
    exec "${process.execPath}" "${FAKE_ENGINE}" --out "$out" --delay-ms 2
    ;;
esac
`
  const uv = join(root, 'uv')
  await writeFile(uv, `#!/bin/sh
args="$*"
project=""
while [ $# -gt 0 ]; do if [ "$1" = "--project" ]; then project="$2"; fi; shift; done
root="$(dirname "$project")"
echo "uv $args" >> "$root/calls.log"
echo $$ > "$root/uv.pid"
echo "Resolved 12 packages"
if [ -f "$root/uv-delay" ]; then echo "downloading torch (fake)"; sleep "$(cat "$root/uv-delay")"; fi
if [ -f "$root/uv-fail" ]; then echo "error: no matching distribution found" >&2; exit 3; fi
mkdir -p "$project/.venv/bin"
cat > "$project/.venv/bin/${script}" <<'WRAPPER'
${wrapper}WRAPPER
chmod +x "$project/.venv/bin/${script}"
`)
  await chmod(uv, 0o755)
  return {
    root, project, script, uv, phantomDir,
    engine: resolveEngine('mrzero', { launcher: 'local', project, script, env: { FAKE_PHANTOMS: phantomDir }, defaultPhantom: 'tubes' }),
    calls: async () => (await readFile(callLog, 'utf8')).split('\n').filter(l => l !== ''),
    mark: async (name, value) => { if (value === undefined) await rm(marker(name), { force: true }); else await writeFile(marker(name), value) },
    uvPid: async () => Number((await readFile(join(root, 'uv.pid'), 'utf8')).trim()),
    touch: async (what) => {
      const file = what === 'lock' ? join(project, 'uv.lock') : join(project, 'src', 'fake_mcp', 'phantoms.py')
      await writeFile(file, `${await readFile(file, 'utf8')}# changed ${Date.now()}\n`)
    },
  }
}
