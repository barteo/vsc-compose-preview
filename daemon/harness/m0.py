#!/usr/bin/env python3
"""M0 harness: drives ComposePreviewDaemon with the inputs of the core/ui spike and measures it.

Usage: m0.py <spike-dir> <daemon.jar> <loops>

<spike-dir> holds the spike's renderer.cp (layoutlib + renderer class path), kc.args (kc's
arguments for :core:ui) and out-kc/cli.json (the renderer inputs: class path, resource APK...).
"""
import hashlib, json, os, shutil, subprocess, sys, time

spike, daemon_jar, loops = sys.argv[1], sys.argv[2], int(sys.argv[3])
work = os.path.join(spike, 'm0')
shutil.rmtree(work, ignore_errors=True)
os.makedirs(work)
classes = os.path.join(work, 'classes')
cli = json.load(open(os.path.join(spike, 'out-kc', 'cli.json')))
kc_classes = os.path.join(spike, 'kc-classes')
KC = os.path.expanduser('~/dev/kotlin-compiler-go/bin/kc')
PKG = 'com.google.samples.apps.nowinandroid.core.ui'
SRC_REL = 'core/ui/src/main/kotlin/com/google/samples/apps/nowinandroid/core/ui/InterestsItem.kt'

args = [a.strip('"') for a in open(os.path.join(spike, 'kc.args')).read().split('\n')]
args[args.index('-d') + 1] = classes
src = next(a for a in args if a.endswith(SRC_REL))
edited = os.path.join(work, 'InterestsItem.kt')
text = open(src).read()
i = text.index('private fun InterestsCardPreview()')
open(edited, 'w').write(text[:i] + text[i:].replace('name = "Compose",', 'name = "Daemon rebootstrap",', 1))

def kc(source):
    shutil.rmtree(classes, ignore_errors=True)
    a = [source if x == src else x for x in args]
    t = time.time()
    subprocess.run([KC] + a, check=True)
    return (time.time() - t) * 1000

def swap(paths):
    return [classes if p == kc_classes else p for p in paths]

java_cp = open(os.path.join(spike, 'renderer.cp')).read().strip() + ':' + daemon_jar
log = open(os.path.join(work, 'daemon.stderr'), 'w')
d = subprocess.Popen(['java'] + os.environ.get('JAVA_OPTS', '-Xmx2g').split() + ['-cp', java_cp, 'ComposePreviewDaemon'],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True)
seq = 0

def call(cmd, **kw):
    global seq
    seq += 1
    kw.update(id=seq, cmd=cmd)
    t = time.time()
    d.stdin.write(json.dumps(kw) + '\n'); d.stdin.flush()
    line = d.stdout.readline()
    if not line:
        sys.exit('daemon exited; see ' + log.name)
    r = json.loads(line)
    r['wallMs'] = round((time.time() - t) * 1000)
    if 'error' in r:
        sys.exit('daemon error: ' + r['error'] + '\n' + r.get('stackTrace', ''))
    return r

def render(facade, **kw):
    return call('render', classesDirs=[classes], facade=facade, outDir=os.path.join(work, 'out-%d' % (seq + 1)), **kw)

def digest(path):
    return hashlib.sha1(open(path, 'rb').read()).hexdigest()[:10]

def show(label, r):
    ok = [x for x in r['results'] if 'imagePath' in x and 'error' not in x]
    errs = [x for x in r['results'] if 'error' in x]
    print('%-34s wall %5d ms  bootstrap %4d  discover %3d  render %4d  previews %d ok %d err  %s' % (
        label, r['wallMs'], r['bootstrapMs'], r['discoverMs'], r['renderMs'], len(ok), len(errs), r['stats']))
    for e in errs:
        print('   ERROR', e['previewId'], e['error']['status'], e['error']['message'])

print('kc compile: %d ms' % kc(src))
t = time.time()
call('init', layoutlibDir=cli['layoutlibPath'], fontsPath=cli['fontsPath'], resourceApk=cli['resourceApkPath'],
     namespace=cli['namespace'], classPath=swap(cli['classPath']), projectClassPath=swap(cli['projectClassPath']))
r = render(PKG + '.InterestsItemKt'); show('1 cold (JVM up, first bootstrap)', r)
first = {x['previewId']: x['imagePath'] for x in r['results']}
r = render(PKG + '.InterestsItemKt'); show('2 unchanged (reuse renderer)', r)

print('kc compile (edited): %d ms' % kc(edited))
r = render(PKG + '.InterestsItemKt'); show('3 after edit (re-bootstrap)', r)
changed = [p for p, img in ((x['previewId'], x['imagePath']) for x in r['results']) if digest(img) != digest(first[p])]
print('   images changed vs. 1:', changed)

r = render(None); show('4 whole module, unchanged classes', r)
for x in r['results']:
    print('   ', x['previewId'].replace(PKG + '.', ''), x['previewParams'])

times = []
for n in range(loops):
    r = render(PKG + '.NewsResourceCardKt', forceBootstrap=True)
    times.append((r['wallMs'], r['bootstrapMs'], r['renderMs']))
    if n % max(1, loops // 10) == 0 or n == loops - 1:
        show('5 forced re-bootstrap #%d' % (n + 1), r)
if times:
    ws = sorted(t[0] for t in times)
    print('forced re-bootstrap+render of NewsResourceCardKt: median %d ms, p90 %d ms, max %d ms over %d' % (
        ws[len(ws) // 2], ws[int(len(ws) * 0.9)], ws[-1], len(ws)))

d.stdin.write(json.dumps({'id': 0, 'cmd': 'shutdown'}) + '\n'); d.stdin.flush()
d.wait(timeout=30)
print('daemon exit', d.returncode)
