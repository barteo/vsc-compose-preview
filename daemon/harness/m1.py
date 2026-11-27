#!/usr/bin/env python3
"""M1 harness: renders every @Preview of modules from their composePreview model JSON alone.

Usage: m1.py <work-dir> <daemon.jar> <layoutlib.jar> <renderer.jar> <layoutlib-data-dir> <model.json>...

For each model: compiles the module with kc from model["compile"], starts (or re-inits) the
daemon with model["render"], renders all previews and prints a line per preview.
"""
import json, os, shutil, subprocess, sys, time

work, daemon_jar, layoutlib_jar, renderer_jar, layoutlib_dir = sys.argv[1:6]
models = sys.argv[6:]
KC = os.environ.get('KC', os.path.expanduser('~/dev/kotlin-compiler-go/bin/kc'))
FLAGS = {'compose': '-compose', 'serialization': '-serialization', 'parcelize': '-parcelize', 'metro': '-metro'}
os.makedirs(work, exist_ok=True)


def kc_compile(c, out):
    """Compiles a module as kcls's run plan does: kc for Kotlin (seeing the Java sources), then javac."""
    shutil.rmtree(out, ignore_errors=True)
    # kotlinc ignores class path entries that don't exist (such as KSP's empty classes output); kc doesn't.
    cp = [e for e in c['classPath'] if os.path.exists(e)]
    args = ['-d', out, '-nowarn', '-module-name', c['moduleName'], '-cp', ':'.join(cp)]
    if c['friendPaths']:
        args += ['-friend-paths', ':'.join(c['friendPaths'])]
    if c['jvmTarget']:
        args += ['-jvm-target', c['jvmTarget']]
    if c['jdkHome']:
        args += ['-jdk-home', c['jdkHome']]
    if c['noJdk']:
        args += ['-no-jdk']
    unknown = [p for p in c['plugins'] if p not in FLAGS]
    args += [FLAGS[p] for p in c['plugins'] if p in FLAGS]
    for o in c['optIns']:
        args += ['-opt-in', o]
    if c['explicitApi']:
        args += ['-Xexplicit-api=' + c['explicitApi']]
    args += c['sources']
    argfile = out + '.args'
    open(argfile, 'w').write('\n'.join('"%s"' % a for a in args))
    t = time.time()
    p = subprocess.run([KC, '@' + argfile], capture_output=True, text=True)
    ms = (time.time() - t) * 1000
    if p.returncode != 0:
        return ms, unknown, p.stdout + p.stderr
    java = [s for s in c['sources'] if s.endswith('.java')]
    if java:
        jp = subprocess.run(['javac', '-nowarn', '-d', out, '-cp', ':'.join([out] + cp)] + java,
                            capture_output=True, text=True)
        if jp.returncode != 0:
            return ms, unknown, jp.stdout + jp.stderr
    return ms, unknown, None


class Daemon:
    def __init__(self, android_jars):
        cp = ':'.join([layoutlib_jar, renderer_jar] + android_jars + [daemon_jar])
        self.log = open(os.path.join(work, 'daemon.stderr'), 'a')
        self.p = subprocess.Popen(['java', '-Xmx2g', '-XX:MaxMetaspaceSize=768m', '-cp', cp, 'ComposePreviewDaemon'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True)
        self.seq = 0

    def call(self, cmd, **kw):
        self.seq += 1
        kw.update(id=self.seq, cmd=cmd)
        self.p.stdin.write(json.dumps(kw) + '\n')
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        if not line:
            sys.exit('daemon exited; see ' + self.log.name)
        r = json.loads(line)
        if 'error' in r:
            raise RuntimeError(r['error'] + '\n' + r.get('stackTrace', ''))
        return r

    def close(self):
        self.p.stdin.write(json.dumps({'id': 0, 'cmd': 'shutdown'}) + '\n')
        self.p.stdin.flush()
        self.p.wait(timeout=30)


daemon = None
total_ok = total_err = 0
for path in models:
    m = json.load(open(path))
    name = m['project']
    if m['errors']:
        print('%s: model errors %s' % (name, m['errors']))
        continue
    if 'render' not in m:
        print('%s: no Compose, skipped' % name)
        continue
    c, r = m['compile'], m['render']
    out = os.path.join(work, name.strip(':').replace(':', '_'))
    ms, unknown, err = kc_compile(c, out)
    if err:
        print('%s: kc failed (%d ms)\n%s' % (name, ms, '\n'.join(err.splitlines()[:15])))
        # The extension's fallback: Gradle compiles the module with kotlinc (here: its last build).
        if not (os.environ.get('FALLBACK') and c['output'] and os.path.isdir(c['output'])):
            continue
        print('   falling back to kotlinc classes', c['output'])
        out = c['output']
    if daemon is None:
        daemon = Daemon(r['androidJar'])
    daemon.call('init', layoutlibDir=layoutlib_dir, fontsPath=r['fontsPath'], resourceApk=r['resourceApk'],
                namespace=r['namespace'], classPath=[out] + r['rJars'] + r['runtimeClassPath'],
                projectClassPath=[out] + r['rJars'])
    res = daemon.call('render', classesDirs=[out], outDir=out + '-png')
    ok = [x for x in res['results'] if 'error' not in x]
    errs = [x for x in res['results'] if 'error' in x]
    total_ok += len(ok)
    total_err += len(errs)
    print('%s: kc %d ms%s, render %d ms (bootstrap %d), %d previews ok, %d failed, %s' % (
        name, ms, (' (plugins kc leaves out: %s)' % unknown) if unknown else '', res['ms'], res['bootstrapMs'],
        len(ok), len(errs), res['stats']))
    for x in errs:
        e = x['error']
        print('   FAILED %s: %s %s' % (x['previewId'].split('.')[-1], e['status'], (e['message'] or '').splitlines()[0][:200] if e['message'] else ''))
        for b in e['brokenClasses'][:2]:
            print('      broken', b['className'], b['stackTrace'].splitlines()[0][:200])
        for mc in e['missingClasses'][:5]:
            print('      missing', mc)
        for pr in e['problems'][:2]:
            print('      problem', (pr['html'] or '')[:200].replace('\n', ' '))
if daemon:
    daemon.close()
print('total: %d previews rendered, %d failed' % (total_ok, total_err))
