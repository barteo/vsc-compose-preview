import com.android.tools.preview.multipreview.BaseAnnotationRepresentation;
import com.android.tools.preview.multipreview.ParameterRepresentation;
import com.android.tools.preview.multipreview.PreviewMethod;
import com.android.tools.preview.multipreview.PreviewMethodFinder;
import com.android.tools.render.RenderEnvironmentBootstrapper;
import com.android.tools.render.Renderer;
import com.android.tools.render.common.BrokenClass;
import com.android.tools.render.common.PreviewScreenshotResult;
import com.android.tools.render.common.RenderProblem;
import com.android.tools.render.common.ScreenshotError;
import com.android.tools.render.compose.ComposeScreenshot;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryPoolMXBean;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Stream;

/**
 * A long-lived Compose preview renderer: keeps layoutlib loaded and renders the previews of
 * freshly compiled classes on request.
 *
 * <p>Protocol: one JSON object per line on stdin, one JSON reply per line on stdout. Everything
 * else the renderer prints goes to stderr.
 *
 * <pre>
 * {"id":1,"cmd":"init","layoutlibDir":..,"fontsPath":..,"resourceApk":..,"namespace":..,
 *  "classPath":[..],"projectClassPath":[..]}
 * {"id":2,"cmd":"render","classesDirs":[..],"facade":"p.FileKt"?,"outDir":..,
 *  "classPath":[..]?,"projectClassPath":[..]?,"forceBootstrap":false?}
 * {"id":3,"cmd":"shutdown"}
 * </pre>
 *
 * <p>A Renderer caches its class loader, so new class files are only seen after a new bootstrap.
 * The daemon bootstraps again when the class files, the resource APK or the class path changed.
 * Layoutlib itself is cached statically and is loaded once per process.
 */
public final class ComposePreviewDaemon {

  private final PrintStream out;
  private final Gson gson = new GsonBuilder().disableHtmlEscaping().create();

  private String layoutlibDir, fontsPath, resourceApk, namespace;
  private List<String> classPath = List.of(), projectClassPath = List.of();

  private Renderer renderer;
  private String bootstrapKey;
  private int bootstraps;

  private ComposePreviewDaemon(PrintStream out) {
    this.out = out;
  }

  public static void main(String[] args) throws IOException {
    PrintStream protocol = new PrintStream(new java.io.FileOutputStream(java.io.FileDescriptor.out), true, StandardCharsets.UTF_8);
    System.setOut(System.err); // layoutlib and the IntelliJ core print; keep stdout for replies
    new ComposePreviewDaemon(protocol).loop();
  }

  private void loop() throws IOException {
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    String line;
    while ((line = in.readLine()) != null) {
      if (line.isBlank()) continue;
      JsonObject req;
      try {
        req = JsonParser.parseString(line).getAsJsonObject();
      } catch (RuntimeException e) {
        reply(errorReply(null, e));
        continue;
      }
      JsonElement id = req.get("id");
      String cmd = req.has("cmd") ? req.get("cmd").getAsString() : "";
      long start = System.nanoTime();
      JsonObject res;
      try {
        res = switch (cmd) {
          case "init" -> init(req);
          case "render" -> render(req);
          case "shutdown" -> null;
          default -> throw new IllegalArgumentException("unknown cmd: " + cmd);
        };
      } catch (Throwable t) {
        res = errorReply(id, t);
      }
      if (res == null) break;
      res.add("id", id);
      res.addProperty("ms", (System.nanoTime() - start) / 1_000_000);
      res.add("stats", stats());
      reply(res);
    }
    shutdown();
  }

  private JsonObject init(JsonObject req) {
    layoutlibDir = str(req, "layoutlibDir");
    fontsPath = req.has("fontsPath") ? str(req, "fontsPath") : "";
    resourceApk = str(req, "resourceApk");
    namespace = str(req, "namespace");
    classPath = list(req, "classPath");
    projectClassPath = list(req, "projectClassPath");
    closeRenderer();
    JsonObject res = new JsonObject();
    res.addProperty("ok", true);
    return res;
  }

  private JsonObject render(JsonObject req) throws Exception {
    if (layoutlibDir == null) throw new IllegalStateException("render before init");
    if (req.has("classPath")) classPath = list(req, "classPath");
    if (req.has("projectClassPath")) projectClassPath = list(req, "projectClassPath");
    List<String> classesDirs = list(req, "classesDirs");
    String facade = req.has("facade") && !req.get("facade").isJsonNull() ? str(req, "facade") : null;
    // The classes of one source file (its facade and its top-level classes); nested classes match too.
    List<String> classes = list(req, "classes");
    String outDir = str(req, "outDir");

    long t0 = System.nanoTime();
    String key = fingerprint(classesDirs);
    boolean bootstrapped = false;
    if (renderer == null || !key.equals(bootstrapKey) || bool(req, "forceBootstrap")) {
      closeRenderer();
      renderer = new RenderEnvironmentBootstrapper(
          fontsPath, resourceApk, namespace, classPath, projectClassPath, layoutlibDir, List.of(), List.of())
          .bootstrap();
      bootstrapKey = key;
      bootstraps++;
      bootstrapped = true;
    }
    long t1 = System.nanoTime();

    List<File> dirs = classesDirs.stream().map(File::new).toList();
    List<File> deps = classPath.stream().filter(p -> p.endsWith(".jar")).map(File::new).toList();
    List<ComposeScreenshot> shots = new ArrayList<>();
    for (PreviewMethod m : new PreviewMethodFinder(dirs, List.of(), List.of(), List.of(), deps).findAllPreviewMethods()) {
      String fqn = m.getMethod().getMethodFqn();
      String owner = fqn.substring(0, fqn.lastIndexOf('.'));
      if (facade != null && !owner.equals(facade)) continue;
      if (!classes.isEmpty() && classes.stream().noneMatch(c -> owner.equals(c) || owner.startsWith(c + "$"))) continue;
      if (!m.getClass().getSimpleName().equals("ComposePreviewMethod")) continue;
      List<Map<String, String>> params = new ArrayList<>();
      for (ParameterRepresentation p : m.getMethod().getParameters()) params.add(stringMap(p.getAnnotationParameters()));
      for (BaseAnnotationRepresentation a : m.getPreviewAnnotations()) {
        Map<String, String> ann = stringMap(a.getParameters());
        shots.add(new ComposeScreenshot(fqn, params, ann, previewId(fqn, ann, params), m.getMethod().getPreviewWrapperFqn()));
      }
    }
    shots.sort(Comparator.comparing(ComposeScreenshot::getPreviewId));
    long t2 = System.nanoTime();

    JsonArray results = new JsonArray();
    for (ComposeScreenshot s : shots) {
      List<PreviewScreenshotResult> rs;
      try {
        rs = renderer.render(s, outDir);
      } catch (Throwable t) {
        rs = List.of(new PreviewScreenshotResult(s.getPreviewId(), s.getMethodFQN(), null, new ScreenshotError(t)));
      }
      // A @PreviewParameter preview renders one image per value, all under the screenshot's id.
      for (int i = 0; i < rs.size(); i++) results.add(result(s, rs.get(i), outDir, rs.size() > 1 ? i : -1));
    }
    long t3 = System.nanoTime();

    JsonObject res = new JsonObject();
    res.addProperty("bootstrapped", bootstrapped);
    res.addProperty("bootstrapMs", (t1 - t0) / 1_000_000);
    res.addProperty("discoverMs", (t2 - t1) / 1_000_000);
    res.addProperty("renderMs", (t3 - t2) / 1_000_000);
    res.add("results", results);
    return res;
  }

  /** Converts annotation values as the screenshot JUnit engine does: provider by class name, the rest by String.valueOf. */
  private static Map<String, String> stringMap(Map<String, Object> m) {
    Map<String, String> r = new TreeMap<>();
    for (Map.Entry<String, Object> e : m.entrySet()) {
      Object v = e.getValue();
      r.put(e.getKey(), e.getKey().equals("provider") && v instanceof org.objectweb.asm.Type t ? t.getClassName() : String.valueOf(v));
    }
    return r;
  }

  private static String previewId(String fqn, Map<String, String> ann, List<Map<String, String>> params) throws Exception {
    MessageDigest sha = MessageDigest.getInstance("SHA-1");
    sha.update(ann.toString().getBytes(StandardCharsets.UTF_8));
    sha.update(params.toString().getBytes(StandardCharsets.UTF_8));
    String name = ann.getOrDefault("name", "");
    String safe = name.replaceAll("[^A-Za-z0-9_]", "_");
    return fqn + (safe.isEmpty() ? "" : "_" + safe) + "_" + HexFormat.of().formatHex(sha.digest()).substring(0, 8);
  }

  private JsonObject result(ComposeScreenshot s, PreviewScreenshotResult r, String outDir, int parameterIndex) {
    JsonObject o = new JsonObject();
    o.addProperty("previewId", parameterIndex < 0 ? r.getPreviewId() : r.getPreviewId() + "_" + parameterIndex);
    if (parameterIndex >= 0) o.addProperty("parameterIndex", parameterIndex);
    o.addProperty("methodFQN", r.getMethodFQN());
    o.add("previewParams", gson.toJsonTree(s.getPreviewParams()));
    if (r.getImagePath() != null) o.addProperty("imagePath", new File(outDir, r.getImagePath()).getAbsolutePath());
    ScreenshotError e = r.getError();
    if (e != null) {
      JsonObject err = new JsonObject();
      err.addProperty("status", e.getStatus());
      err.addProperty("message", e.getMessage());
      err.addProperty("stackTrace", e.getStackTrace());
      JsonArray problems = new JsonArray();
      for (RenderProblem p : e.getProblems()) {
        JsonObject po = new JsonObject();
        po.addProperty("html", p.getHtml());
        po.addProperty("stackTrace", p.getStackTrace());
        problems.add(po);
      }
      err.add("problems", problems);
      JsonArray broken = new JsonArray();
      for (BrokenClass b : e.getBrokenClasses()) {
        JsonObject bo = new JsonObject();
        bo.addProperty("className", b.getClassName());
        bo.addProperty("stackTrace", b.getStackTrace());
        broken.add(bo);
      }
      err.add("brokenClasses", broken);
      err.add("missingClasses", gson.toJsonTree(e.getMissingClasses()));
      o.add("error", err);
    }
    return o;
  }

  /**
   * Changes when the class path, the resource APK, a project class path jar or a class file in a
   * directory on either class path changes. Directories are the modules kc compiled (the previewed one
   * and upstream ones that were edited); their paths stay the same between compiles.
   */
  private String fingerprint(List<String> classesDirs) throws IOException {
    StringBuilder b = new StringBuilder();
    b.append(classPath).append('|').append(projectClassPath).append('|').append(resourceApk).append(':')
        .append(new File(resourceApk).lastModified()).append('|');
    for (String j : projectClassPath) {
      File f = new File(j);
      if (f.isFile()) b.append(j).append(':').append(f.lastModified()).append(':').append(f.length()).append(';');
    }
    Set<String> dirs = new LinkedHashSet<>(classesDirs);
    for (String e : classPath) if (new File(e).isDirectory()) dirs.add(e);
    for (String e : projectClassPath) if (new File(e).isDirectory()) dirs.add(e);
    for (String d : dirs) {
      Path root = Path.of(d);
      if (!Files.isDirectory(root)) continue;
      try (Stream<Path> files = Files.walk(root)) {
        for (Path p : (Iterable<Path>) files.filter(f -> f.toString().endsWith(".class")).sorted()::iterator) {
          b.append(p).append(':').append(Files.getLastModifiedTime(p).toMillis()).append(':')
              .append(Files.size(p)).append(';');
        }
      }
    }
    return b.toString();
  }

  private JsonObject stats() {
    JsonObject s = new JsonObject();
    Runtime rt = Runtime.getRuntime();
    s.addProperty("bootstraps", bootstraps);
    s.addProperty("heapUsedMb", (rt.totalMemory() - rt.freeMemory()) >> 20);
    for (MemoryPoolMXBean pool : ManagementFactory.getMemoryPoolMXBeans()) {
      if (pool.getName().equals("Metaspace")) s.addProperty("metaspaceMb", pool.getUsage().getUsed() >> 20);
    }
    return s;
  }

  private void closeRenderer() {
    if (renderer == null) return;
    try {
      renderer.close();
    } catch (Throwable t) {
      t.printStackTrace();
    }
    renderer = null;
    bootstrapKey = null;
  }

  private void shutdown() {
    closeRenderer();
    try {
      com.android.tools.render.common.StandaloneComposeRenderer.Companion.disposeFramework();
    } catch (Throwable t) {
      t.printStackTrace();
    }
    System.exit(0);
  }

  private JsonObject errorReply(JsonElement id, Throwable t) {
    JsonObject o = new JsonObject();
    o.add("id", id);
    o.addProperty("error", String.valueOf(t));
    java.io.StringWriter sw = new java.io.StringWriter();
    t.printStackTrace(new java.io.PrintWriter(sw));
    o.addProperty("stackTrace", sw.toString());
    return o;
  }

  private void reply(JsonObject o) {
    out.println(gson.toJson(o));
  }

  private static String str(JsonObject o, String k) {
    if (!o.has(k) || o.get(k).isJsonNull()) throw new IllegalArgumentException("missing " + k);
    return o.get(k).getAsString();
  }

  private static boolean bool(JsonObject o, String k) {
    return o.has(k) && o.get(k).getAsBoolean();
  }

  private static List<String> list(JsonObject o, String k) {
    List<String> r = new ArrayList<>();
    if (o.has(k)) for (JsonElement e : o.getAsJsonArray(k)) r.add(e.getAsString());
    return r;
  }
}
