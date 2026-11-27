import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Collections;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Extracts a zip into a directory: the extension uses it for the layoutlib runtime instead of a
 * platform unzip. It depends on nothing, so it runs with only the daemon jar on the class path.
 */
public final class Unzip {
  public static void main(String[] args) throws IOException {
    if (args.length != 2) {
      System.err.println("usage: Unzip <zip> <directory>");
      System.exit(2);
    }
    Path root = Path.of(args[1]).toAbsolutePath().normalize();
    try (ZipFile z = new ZipFile(args[0])) {
      for (ZipEntry e : Collections.list(z.entries())) {
        Path p = root.resolve(e.getName()).normalize();
        if (!p.startsWith(root)) throw new IOException("zip entry outside the destination: " + e.getName());
        if (e.isDirectory()) {
          Files.createDirectories(p);
          continue;
        }
        Files.createDirectories(p.getParent());
        try (InputStream in = z.getInputStream(e)) {
          Files.copy(in, p, StandardCopyOption.REPLACE_EXISTING);
        }
      }
    }
  }
}
