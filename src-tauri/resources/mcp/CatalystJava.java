/*
 * The Java side of the catalyst MCP server's three compiler-backed tools.
 *
 * One long-lived process, started by java.js with `java CatalystJava.java`, so there is nothing to
 * build and nothing to ship but this file. It answers three questions from the jars themselves,
 * never from documentation:
 *
 *   resolve  - which fully qualified names does this simple class name have on the classpath?
 *   api      - what can be called on this class, exactly as compiled?
 *   compile  - does this source compile against the classpath, and if not, what is the closest
 *              real thing to each name it could not find?
 *
 * Protocol: one request per line on stdin, `id TAB command TAB base64(arg) ...`, and one reply per
 * line on stdout, `id TAB base64(json)`. Base64 keeps newlines and tabs in source code out of the
 * framing, and means this file needs no JSON parser - it only ever writes JSON.
 *
 * Classes are loaded for reflection without being initialised, so no static block in a robot
 * library runs here and nothing touches hardware or the HAL.
 */
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Executable;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Type;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystem;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.FileObject;
import javax.tools.ForwardingJavaFileManager;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

public class CatalystJava {

    /** Everything known about one classpath. Built once, kept for the life of the process. */
    static final class Ctx {
        String classpath;
        URLClassLoader loader;
        /** Simple name -> binary names (a.b.Outer$Inner), in classpath order. */
        final Map<String, List<String>> bySimple = new HashMap<>();
        /** Canonical name (a.b.Outer.Inner) -> binary name. */
        final Map<String, String> byCanonical = new HashMap<>();
        final List<Path> sources = new ArrayList<>();
        final Map<String, Map<String, String>> docCache = new HashMap<>();
        int classes;
    }

    static final Map<String, Ctx> CONTEXTS = new HashMap<>();
    static final JavaCompiler JAVAC = ToolProvider.getSystemJavaCompiler();

    public static void main(String[] args) throws IOException {
        PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
        // Anything a loaded class or the compiler prints must not land in the reply stream.
        System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8));
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty()) {
                continue;
            }
            String[] parts = line.split("\t", -1);
            String id = parts[0];
            String result;
            try {
                String[] a = new String[Math.max(0, parts.length - 2)];
                for (int i = 2; i < parts.length; i++) {
                    a[i - 2] = new String(Base64.getDecoder().decode(parts[i]), StandardCharsets.UTF_8);
                }
                result = dispatch(parts.length > 1 ? parts[1] : "", a);
            } catch (Throwable t) {
                result = "{\"error\":" + q(String.valueOf(t)) + "}";
            }
            out.println(id + "\t" + Base64.getEncoder().encodeToString(result.getBytes(StandardCharsets.UTF_8)));
        }
    }

    static String dispatch(String command, String[] a) throws Exception {
        switch (command) {
            case "ping":
                return "{\"java\":" + q(System.getProperty("java.version")) + ",\"compiler\":" + (JAVAC != null) + "}";
            case "load":
                return load(a[0], a[1], a.length > 2 ? a[2] : "");
            case "resolve":
                return resolve(ctx(a[0]), a[1]);
            case "api":
                return api(ctx(a[0]), a[1]);
            case "compile":
                return compile(ctx(a[0]), a);
            default:
                return "{\"error\":" + q("unknown command " + command) + "}";
        }
    }

    static Ctx ctx(String key) {
        Ctx c = CONTEXTS.get(key);
        if (c == null) {
            throw new IllegalStateException("classpath not loaded: " + key);
        }
        return c;
    }

    // ------------------------------------------------------------------ the index

    static String load(String key, String classpath, String sources) throws Exception {
        Ctx c = CONTEXTS.get(key);
        if (c == null) {
            c = new Ctx();
            c.classpath = classpath;
            List<URL> urls = new ArrayList<>();
            for (String entry : classpath.split(java.io.File.pathSeparator)) {
                if (entry.isBlank()) {
                    continue;
                }
                Path p = Paths.get(entry);
                if (!Files.exists(p)) {
                    continue;
                }
                urls.add(p.toUri().toURL());
                if (Files.isDirectory(p)) {
                    indexDirectory(c, p);
                } else {
                    indexJar(c, p);
                }
            }
            indexJdk(c);
            c.loader = new URLClassLoader(urls.toArray(new URL[0]), ClassLoader.getPlatformClassLoader());
            for (String s : sources.split(java.io.File.pathSeparator)) {
                if (!s.isBlank() && Files.exists(Paths.get(s))) {
                    c.sources.add(Paths.get(s));
                }
            }
            CONTEXTS.put(key, c);
        }
        return "{\"classes\":" + c.classes + ",\"sources\":" + c.sources.size() + "}";
    }

    static void indexJar(Ctx c, Path jar) {
        try (ZipFile zip = new ZipFile(jar.toFile())) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                addClassFile(c, entries.nextElement().getName());
            }
        } catch (IOException e) {
            // A jar that cannot be opened contributes nothing; the compiler will say so if it matters.
        }
    }

    static void indexDirectory(Ctx c, Path dir) throws IOException {
        try (Stream<Path> walk = Files.walk(dir)) {
            walk.filter(Files::isRegularFile)
                    .forEach(p -> addClassFile(c, dir.relativize(p).toString().replace('\\', '/')));
        }
    }

    /** java.base only: the classes agents import without thinking, and get wrong less often. */
    static void indexJdk(Ctx c) {
        try {
            FileSystem jrt = FileSystems.getFileSystem(URI.create("jrt:/"));
            Path base = jrt.getPath("/modules/java.base");
            try (Stream<Path> walk = Files.walk(base.resolve("java"))) {
                walk.filter(Files::isRegularFile)
                        .forEach(p -> addClassFile(c, base.relativize(p).toString().replace('\\', '/')));
            }
        } catch (Exception e) {
            // No jrt filesystem: the index simply has no JDK classes in it.
        }
    }

    static void addClassFile(Ctx c, String name) {
        if (!name.endsWith(".class") || name.startsWith("META-INF/") || name.endsWith("-info.class")) {
            return;
        }
        String binary = name.substring(0, name.length() - 6).replace('/', '.');
        int dollar = binary.indexOf('$');
        if (dollar >= 0) {
            // Anonymous and local classes are numbered; nobody imports those.
            for (String part : binary.substring(dollar + 1).split("\\$")) {
                if (part.isEmpty() || Character.isDigit(part.charAt(0))) {
                    return;
                }
            }
        }
        String canonical = binary.replace('$', '.');
        if (c.byCanonical.putIfAbsent(canonical, binary) != null) {
            return;
        }
        String simple = canonical.substring(canonical.lastIndexOf('.') + 1);
        c.bySimple.computeIfAbsent(simple, k -> new ArrayList<>()).add(binary);
        c.classes++;
    }

    /** Catalyst first, then WPILib, then the vendors, then the JDK. */
    static int rank(String binary) {
        if (binary.startsWith("frc.lib.catalyst.")) {
            return 0;
        }
        if (binary.startsWith("org.wpilib.command2.")) {
            return 3;
        }
        if (binary.startsWith("org.wpilib.")) {
            return 1;
        }
        if (binary.startsWith("java.")) {
            return 9;
        }
        return 5;
    }

    /** Binary names matching a simple name, an Outer.Inner name or a fully qualified one. */
    static List<String> candidates(Ctx c, String name) {
        name = name.trim().replace('$', '.');
        int generic = name.indexOf('<');
        if (generic >= 0) {
            name = name.substring(0, generic);
        }
        List<String> found = new ArrayList<>();
        if (name.indexOf('.') < 0) {
            found.addAll(c.bySimple.getOrDefault(name, List.of()));
        } else if (c.byCanonical.containsKey(name)) {
            found.add(c.byCanonical.get(name));
        } else {
            String suffix = "." + name;
            for (Map.Entry<String, String> e : c.byCanonical.entrySet()) {
                if (e.getKey().endsWith(suffix)) {
                    found.add(e.getValue());
                }
            }
        }
        found.sort(Comparator.comparingInt(CatalystJava::rank).thenComparing(Comparator.naturalOrder()));
        return found;
    }

    static Class<?> loadClass(Ctx c, String binary) {
        try {
            return Class.forName(binary, false, c.loader);
        } catch (Throwable t) {
            return null;
        }
    }

    static boolean isPublicAllTheWay(Class<?> k) {
        for (Class<?> at = k; at != null; at = at.getEnclosingClass()) {
            if (!Modifier.isPublic(at.getModifiers())) {
                return false;
            }
        }
        return true;
    }

    static String kind(Class<?> k) {
        if (k.isAnnotation()) {
            return "annotation";
        }
        if (k.isEnum()) {
            return "enum";
        }
        if (k.isRecord()) {
            return "record";
        }
        if (k.isInterface()) {
            return "interface";
        }
        return Modifier.isAbstract(k.getModifiers()) ? "abstract class" : "class";
    }

    static String resolve(Ctx c, String names) {
        StringBuilder sb = new StringBuilder("{\"names\":[");
        boolean firstName = true;
        for (String name : names.split(",")) {
            name = name.trim();
            if (name.isEmpty()) {
                continue;
            }
            if (!firstName) {
                sb.append(',');
            }
            firstName = false;
            sb.append("{\"name\":").append(q(name)).append(",\"matches\":[");
            boolean first = true;
            for (String binary : candidates(c, name)) {
                if (!first) {
                    sb.append(',');
                }
                first = false;
                sb.append(describe(c, binary));
            }
            sb.append("],\"near\":").append(arr(first ? nearClasses(c, name) : List.of())).append('}');
        }
        return sb.append("]}").toString();
    }

    static String describe(Ctx c, String binary) {
        Class<?> k = loadClass(c, binary);
        String canonical = binary.replace('$', '.');
        return "{\"fqn\":" + q(canonical)
                + ",\"import\":" + q("import " + canonical + ";")
                + ",\"nested\":" + (binary.indexOf('$') >= 0)
                + ",\"loaded\":" + (k != null)
                + ",\"public\":" + (k == null || isPublicAllTheWay(k))
                + ",\"deprecated\":" + (k != null && k.isAnnotationPresent(Deprecated.class))
                + ",\"kind\":" + q(k == null ? "class" : kind(k)) + "}";
    }

    /** Real class names close to one that does not exist, as canonical names. */
    static List<String> nearClasses(Ctx c, String name) {
        String simple = name.substring(name.lastIndexOf('.') + 1);
        String lower = simple.toLowerCase(Locale.ROOT);
        TreeMap<Integer, List<String>> byScore = new TreeMap<>();
        for (Map.Entry<String, List<String>> e : c.bySimple.entrySet()) {
            String other = e.getKey();
            String otherLower = other.toLowerCase(Locale.ROOT);
            int score;
            if (otherLower.equals(lower)) {
                score = 0;
            } else if (Math.abs(other.length() - simple.length()) <= 2 && distance(otherLower, lower) <= 2) {
                score = 1;
            } else if (simple.length() >= 5 && other.length() >= 5
                    && (otherLower.contains(lower) || (lower.contains(otherLower) && other.length() * 10 >= simple.length() * 7))) {
                score = 2;
            } else {
                continue;
            }
            for (String binary : e.getValue()) {
                if (rank(binary) < 9) {
                    byScore.computeIfAbsent(score * 10 + rank(binary), k -> new ArrayList<>())
                            .add(binary.replace('$', '.'));
                }
            }
        }
        List<String> out = new ArrayList<>();
        for (List<String> group : byScore.values()) {
            group.sort(Comparator.naturalOrder());
            for (String s : group) {
                if (out.size() < 6) {
                    out.add(s);
                }
            }
        }
        return out;
    }

    // ------------------------------------------------------------------ a class's API

    static String api(Ctx c, String name) {
        List<String> found = candidates(c, name);
        if (found.isEmpty()) {
            return "{\"found\":false,\"near\":" + arr(nearClasses(c, name)) + "}";
        }
        String binary = found.get(0);
        Class<?> k = loadClass(c, binary);
        List<String> others = new ArrayList<>();
        for (int i = 1; i < found.size(); i++) {
            others.add(found.get(i).replace('$', '.'));
        }
        if (k == null) {
            return "{\"found\":true,\"fqn\":" + q(binary.replace('$', '.')) + ",\"loaded\":false,\"others\":"
                    + arr(others) + "}";
        }
        Map<String, String> docs = docsFor(c, k);
        StringBuilder sb = new StringBuilder("{\"found\":true,\"loaded\":true");
        sb.append(",\"fqn\":").append(q(k.getCanonicalName() == null ? binary : k.getCanonicalName()));
        sb.append(",\"kind\":").append(q(kind(k)));
        sb.append(",\"public\":").append(isPublicAllTheWay(k));
        sb.append(",\"final\":").append(Modifier.isFinal(k.getModifiers()));
        sb.append(",\"deprecated\":").append(k.isAnnotationPresent(Deprecated.class));
        sb.append(",\"doc\":").append(q(docs.getOrDefault("#class", "")));
        sb.append(",\"others\":").append(arr(others));

        try {
            Type sup = k.getGenericSuperclass();
            sb.append(",\"extends\":").append(q(sup == null || sup == Object.class ? "" : shortType(sup.getTypeName())));
            List<String> faces = new ArrayList<>();
            for (Type t : k.getGenericInterfaces()) {
                faces.add(shortType(t.getTypeName()));
            }
            sb.append(",\"implements\":").append(arr(faces));
        } catch (Throwable t) {
            sb.append(",\"extends\":\"\",\"implements\":[]");
        }

        List<String> typeParams = new ArrayList<>();
        for (Type t : k.getTypeParameters()) {
            typeParams.add(t.getTypeName());
        }
        sb.append(",\"typeParameters\":").append(arr(typeParams));

        List<String> problems = new ArrayList<>();
        List<String> constructors = new ArrayList<>();
        try {
            for (Constructor<?> ctor : k.getDeclaredConstructors()) {
                if (Modifier.isPublic(ctor.getModifiers())) {
                    constructors.add(member(k.getSimpleName() + params(ctor), ctor.isAnnotationPresent(Deprecated.class),
                            "", docs.get(k.getSimpleName())));
                }
            }
        } catch (Throwable t) {
            problems.add("constructors: " + t);
        }
        constructors.sort(Comparator.naturalOrder());
        sb.append(",\"constructors\":").append(rawArr(constructors));

        List<String> statics = new ArrayList<>();
        List<String> methods = new ArrayList<>();
        boolean builder = false;
        try {
            Method[] all = k.getMethods();
            Arrays.sort(all, Comparator.comparing(Method::getName).thenComparing(m -> m.getParameterCount()));
            Set<String> seen = new LinkedHashSet<>();
            for (Method m : all) {
                if (m.getDeclaringClass() == Object.class || m.isSynthetic() || m.isBridge()) {
                    continue;
                }
                String text;
                try {
                    text = shortType(m.getGenericReturnType().getTypeName()) + " " + m.getName() + params(m);
                } catch (Throwable t) {
                    text = shortType(m.getReturnType().getName()) + " " + m.getName() + "(...)";
                }
                if (!seen.add(text)) {
                    continue;
                }
                String from = m.getDeclaringClass() == k ? "" : m.getDeclaringClass().getSimpleName();
                String doc = m.getDeclaringClass() == k ? docs.get(m.getName()) : docsFor(c, m.getDeclaringClass()).get(m.getName());
                boolean isStatic = Modifier.isStatic(m.getModifiers());
                if (isStatic && m.getName().equals("builder")) {
                    builder = true;
                }
                (isStatic ? statics : methods).add(member((isStatic ? "static " : "") + text,
                        m.isAnnotationPresent(Deprecated.class), from, doc));
            }
        } catch (Throwable t) {
            problems.add("methods: " + t);
        }
        sb.append(",\"hasBuilder\":").append(builder);
        sb.append(",\"staticMethods\":").append(rawArr(statics));
        sb.append(",\"methods\":").append(rawArr(methods));

        List<String> constants = new ArrayList<>();
        List<String> fields = new ArrayList<>();
        try {
            for (Field f : k.getFields()) {
                if (f.isSynthetic()) {
                    continue;
                }
                if (f.isEnumConstant()) {
                    constants.add(f.getName());
                    continue;
                }
                String text = (Modifier.isStatic(f.getModifiers()) ? "static " : "")
                        + (Modifier.isFinal(f.getModifiers()) ? "final " : "")
                        + shortType(f.getGenericType().getTypeName()) + " " + f.getName();
                fields.add(member(text, f.isAnnotationPresent(Deprecated.class),
                        f.getDeclaringClass() == k ? "" : f.getDeclaringClass().getSimpleName(), null));
            }
        } catch (Throwable t) {
            problems.add("fields: " + t);
        }
        sb.append(",\"enumConstants\":").append(arr(constants));
        sb.append(",\"fields\":").append(rawArr(fields));

        List<String> nested = new ArrayList<>();
        try {
            for (Class<?> inner : k.getDeclaredClasses()) {
                if (Modifier.isPublic(inner.getModifiers())) {
                    nested.add(kind(inner) + " " + inner.getCanonicalName());
                }
            }
        } catch (Throwable t) {
            problems.add("nested types: " + t);
        }
        nested.sort(Comparator.naturalOrder());
        sb.append(",\"nested\":").append(arr(nested));
        sb.append(",\"problems\":").append(arr(problems));
        return sb.append('}').toString();
    }

    static String member(String signature, boolean deprecated, String from, String doc) {
        String replacement = "";
        String sentence = "";
        if (doc != null) {
            int at = doc.indexOf("\u0001");
            sentence = at < 0 ? doc : doc.substring(0, at);
            replacement = at < 0 ? "" : doc.substring(at + 1);
        }
        return "{\"sig\":" + q(signature) + ",\"deprecated\":" + deprecated + ",\"from\":" + q(from)
                + ",\"doc\":" + q(sentence) + ",\"replacement\":" + q(replacement) + "}";
    }

    static String params(Executable e) {
        StringBuilder sb = new StringBuilder("(");
        Type[] types;
        try {
            types = e.getGenericParameterTypes();
        } catch (Throwable t) {
            types = e.getParameterTypes();
        }
        for (int i = 0; i < types.length; i++) {
            if (i > 0) {
                sb.append(", ");
            }
            String name = shortType(types[i].getTypeName());
            if (e.isVarArgs() && i == types.length - 1 && name.endsWith("[]")) {
                name = name.substring(0, name.length() - 2) + "...";
            }
            sb.append(name);
        }
        return sb.append(')').toString();
    }

    private static final Pattern PACKAGE_PREFIX = Pattern.compile("\\b(?:[a-z_][a-z0-9_]*\\.)+(?=[A-Z])");

    /** frc.lib.catalyst.command.CatalystCommand -> CatalystCommand; Outer$Inner -> Outer.Inner. */
    static String shortType(String name) {
        return PACKAGE_PREFIX.matcher(name).replaceAll("").replace('$', '.');
    }

    // ------------------------------------------------------------------ javadoc, when sources exist

    /**
     * The first sentence of the javadoc of each member of {@code k}, keyed by member name, with
     * "#class" for the type itself. A value may end in U+0001 and the text of its @deprecated tag.
     * Empty when no source for the class is on hand; the signatures never depend on this.
     */
    static Map<String, String> docsFor(Ctx c, Class<?> k) {
        Class<?> top = k;
        while (top.getEnclosingClass() != null) {
            top = top.getEnclosingClass();
        }
        String key = k.getName();
        Map<String, String> cached = c.docCache.get(key);
        if (cached != null) {
            return cached;
        }
        Map<String, String> docs = new HashMap<>();
        String source = sourceOf(c, top.getName());
        if (source != null) {
            if (k != top) {
                // Narrow to the nested type's body so a same-named method elsewhere does not win.
                Matcher m = Pattern.compile("\\b(?:class|interface|enum|record)\\s+" + Pattern.quote(k.getSimpleName()) + "\\b")
                        .matcher(source);
                if (m.find()) {
                    int open = source.indexOf('{', m.end());
                    int close = open < 0 ? -1 : matchingBrace(source, open);
                    int docStart = source.lastIndexOf("/**", m.start());
                    int from = docStart >= 0 && source.indexOf("*/", docStart) < m.start()
                            && source.substring(source.indexOf("*/", docStart) + 2, m.start()).indexOf(';') < 0
                            && source.substring(source.indexOf("*/", docStart) + 2, m.start()).indexOf('}') < 0
                            ? docStart : m.start();
                    if (open >= 0 && close > open) {
                        source = source.substring(from, close + 1);
                    }
                }
            }
            scanDocs(source, k.getSimpleName(), docs);
        }
        c.docCache.put(key, docs);
        return docs;
    }

    static int matchingBrace(String s, int open) {
        int depth = 0;
        for (int i = open; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch == '{') {
                depth++;
            } else if (ch == '}' && --depth == 0) {
                return i;
            }
        }
        return -1;
    }

    private static final Pattern NAME_BEFORE_PAREN = Pattern.compile("([A-Za-z_][A-Za-z0-9_]*)\\s*\\(");
    private static final Pattern TYPE_DECL = Pattern.compile("\\b(?:class|interface|enum|record)\\s+([A-Za-z_][A-Za-z0-9_]*)");

    static void scanDocs(String source, String typeName, Map<String, String> docs) {
        int at = 0;
        while (true) {
            int start = source.indexOf("/**", at);
            if (start < 0) {
                return;
            }
            int end = source.indexOf("*/", start + 3);
            if (end < 0) {
                return;
            }
            at = end + 2;
            // The declaration this comment belongs to: what follows, up to its body or its end.
            int stop = at;
            int limit = Math.min(source.length(), at + 900);
            while (stop < limit && source.charAt(stop) != '{' && source.charAt(stop) != ';') {
                stop++;
            }
            String header = source.substring(at, stop).replaceAll("@[A-Za-z_.]+(\\s*\\([^)]*\\))?", " ");
            if (header.contains("/**")) {
                continue;
            }
            String name;
            Matcher type = TYPE_DECL.matcher(header);
            Matcher call = NAME_BEFORE_PAREN.matcher(header);
            if (type.find() && (!call.find() || call.start() > type.start())) {
                name = type.group(1).equals(typeName) ? "#class" : null;
            } else if (call.find(0)) {
                name = call.group(1);
            } else {
                name = null;
            }
            if (name != null) {
                docs.putIfAbsent(name, summarise(source.substring(start + 3, end)));
            }
        }
    }

    static String summarise(String body) {
        String text = body.replaceAll("(?m)^\\s*\\*\\s?", "").trim();
        String deprecated = "";
        Matcher dep = Pattern.compile("^\\s*@deprecated\\s+(.*?)(?=^\\s*@[a-z]|\\z)", Pattern.DOTALL | Pattern.MULTILINE).matcher(text);
        if (dep.find()) {
            deprecated = clean(dep.group(1));
        }
        int tag = indexOfBlockTag(text);
        if (tag >= 0) {
            text = text.substring(0, tag);
        }
        text = clean(text);
        int stop = -1;
        for (int i = 0; i < text.length() - 1; i++) {
            if (text.charAt(i) == '.' && Character.isWhitespace(text.charAt(i + 1))) {
                stop = i + 1;
                break;
            }
        }
        if (stop > 0) {
            text = text.substring(0, stop);
        }
        if (text.length() > 180) {
            text = text.substring(0, 177) + "...";
        }
        if (deprecated.length() > 180) {
            deprecated = deprecated.substring(0, 177) + "...";
        }
        return deprecated.isEmpty() ? text : text + "\u0001" + deprecated;
    }

    static int indexOfBlockTag(String text) {
        Matcher m = Pattern.compile("(?m)^\\s*@[a-z]+").matcher(text);
        return m.find() ? m.start() : -1;
    }

    static String clean(String s) {
        return s.replaceAll("\\{@(?:code|literal)\\s+([^}]*)\\}", "$1")
                .replaceAll("\\{@link(?:plain)?\\s+([^}\\s]*)[^}]*\\}", "$1")
                .replaceAll("<[^>]+>", " ")
                .replace('#', '.')
                .replaceAll("\\s+", " ")
                .replaceAll("(^|\\s)\\.(?=[A-Za-z])", "$1")
                .trim();
    }

    static String sourceOf(Ctx c, String topLevelBinary) {
        String rel = topLevelBinary.replace('.', '/') + ".java";
        for (Path root : c.sources) {
            try {
                if (Files.isDirectory(root)) {
                    Path file = root.resolve(rel);
                    if (Files.isRegularFile(file)) {
                        return Files.readString(file, StandardCharsets.UTF_8);
                    }
                } else {
                    try (ZipFile zip = new ZipFile(root.toFile())) {
                        ZipEntry entry = zip.getEntry(rel);
                        if (entry != null) {
                            try (InputStream in = zip.getInputStream(entry)) {
                                return new String(in.readAllBytes(), StandardCharsets.UTF_8);
                            }
                        }
                    }
                }
            } catch (Exception e) {
                // Try the next root.
            }
        }
        return null;
    }

    // ------------------------------------------------------------------ compile

    /** A source file that exists only in the request. */
    static final class MemorySource extends SimpleJavaFileObject {
        final String code;

        MemorySource(String path, String code) {
            super(URI.create("string:///" + path.replace('\\', '/')), Kind.SOURCE);
            this.code = code;
        }

        @Override
        public CharSequence getCharContent(boolean ignoreEncodingErrors) {
            return code;
        }
    }

    /** Class files are thrown away: the question is whether it compiles, not what it compiles to. */
    static final class Discarding extends ForwardingJavaFileManager<StandardJavaFileManager> {
        Discarding(StandardJavaFileManager delegate) {
            super(delegate);
        }

        @Override
        public JavaFileObject getJavaFileForOutput(JavaFileManager.Location location, String className,
                JavaFileObject.Kind kind, FileObject sibling) {
            return new SimpleJavaFileObject(URI.create("discard:///" + className.replace('.', '/') + kind.extension), kind) {
                @Override
                public OutputStream openOutputStream() {
                    return new ByteArrayOutputStream() {
                        @Override
                        public synchronized void write(byte[] b, int off, int len) {
                        }

                        @Override
                        public synchronized void write(int b) {
                        }
                    };
                }
            };
        }
    }

    /** args: key, sourcepath, maxErrors, then (path, code) pairs. */
    static String compile(Ctx c, String[] a) throws IOException {
        if (JAVAC == null) {
            return "{\"error\":\"this Java runtime has no compiler; a JDK is needed, not a JRE\"}";
        }
        String sourcepath = a[1];
        int max = Integer.parseInt(a[2]);
        List<MemorySource> units = new ArrayList<>();
        for (int i = 3; i + 1 < a.length; i += 2) {
            units.add(new MemorySource(a[i], a[i + 1]));
        }
        DiagnosticCollector<JavaFileObject> collected = new DiagnosticCollector<>();
        List<String> options = new ArrayList<>(List.of("-proc:none", "-Xlint:none", "-implicit:none", "-nowarn",
                "-Xmaxerrs", "400", "-classpath", c.classpath, "-sourcepath", sourcepath));
        long started = System.nanoTime();
        try (StandardJavaFileManager standard = JAVAC.getStandardFileManager(collected, Locale.ENGLISH, StandardCharsets.UTF_8)) {
            JAVAC.getTask(null, new Discarding(standard), collected, options, null, units).call();
        }
        long millis = (System.nanoTime() - started) / 1_000_000;

        StringBuilder sb = new StringBuilder("{\"millis\":").append(millis).append(",\"errors\":[");
        int errors = 0;
        Set<String> seen = new LinkedHashSet<>();
        for (Diagnostic<? extends JavaFileObject> d : collected.getDiagnostics()) {
            if (d.getKind() != Diagnostic.Kind.ERROR) {
                continue;
            }
            String message = d.getMessage(Locale.ENGLISH);
            String file = d.getSource() == null ? "" : d.getSource().toUri().getPath();
            if (file != null && file.startsWith("/")) {
                file = file.substring(1);
            }
            if (!seen.add(file + ":" + d.getLineNumber() + ":" + message)) {
                continue;
            }
            errors++;
            if (errors > max) {
                continue;
            }
            String sourceLine = "";
            if (d.getSource() instanceof MemorySource && d.getLineNumber() > 0) {
                String[] lines = ((MemorySource) d.getSource()).code.split("\\r?\\n", -1);
                if (d.getLineNumber() <= lines.length) {
                    sourceLine = lines[(int) d.getLineNumber() - 1].trim();
                }
            }
            if (errors > 1) {
                sb.append(',');
            }
            String[] messageLines = message.split("\\r?\\n");
            List<String> detail = new ArrayList<>();
            for (int i = 1; i < messageLines.length; i++) {
                if (!messageLines[i].isBlank()) {
                    detail.add(messageLines[i].trim());
                }
            }
            sb.append("{\"file\":").append(q(file == null ? "" : file))
                    .append(",\"line\":").append(d.getLineNumber())
                    .append(",\"column\":").append(d.getColumnNumber())
                    .append(",\"message\":").append(q(messageLines[0].trim()))
                    .append(",\"detail\":").append(arr(detail))
                    .append(",\"source\":").append(q(sourceLine))
                    .append(",\"suggestions\":").append(arr(suggest(c, message, sourceLine)))
                    .append('}');
        }
        return sb.append("],\"total\":").append(errors).append('}').toString();
    }

    private static final Pattern SYMBOL = Pattern.compile("symbol:\\s+(class|variable|method|constructor)\\s+([A-Za-z_][A-Za-z0-9_]*)");
    private static final Pattern LOCATION_TYPE = Pattern.compile(
            "location:\\s+(?:(?:variable|parameter|field)\\s+\\S+\\s+of type\\s+|(?:class|interface|enum|record)\\s+)([A-Za-z_][A-Za-z0-9_.$]*)");
    private static final Pattern MISSING_PACKAGE = Pattern.compile("package ([A-Za-z_][A-Za-z0-9_.]*) does not exist");
    private static final Pattern CANNOT_APPLY = Pattern.compile(
            "(method|constructor) ([A-Za-z_][A-Za-z0-9_]*) in (?:class|interface|enum|record) ([A-Za-z_][A-Za-z0-9_.$]*)");
    private static final Pattern PRIVATE_CTOR = Pattern.compile("^([A-Za-z_][A-Za-z0-9_]*)\\([^)]*\\) has private access in ([A-Za-z_][A-Za-z0-9_.$]*)");
    private static final Pattern NO_SUITABLE = Pattern.compile("no suitable (?:method|constructor) found for ([A-Za-z_][A-Za-z0-9_]*)\\(");
    private static final Pattern IMPORTED = Pattern.compile("import\\s+(?:static\\s+)?[A-Za-z0-9_.]*?\\.([A-Z][A-Za-z0-9_]*)(?:\\.[a-z*][A-Za-z0-9_]*)?\\s*;");

    /** What the compiler could not find, turned into the nearest thing that exists. */
    static List<String> suggest(Ctx c, String message, String sourceLine) {
        List<String> out = new ArrayList<>();
        try {
            Matcher pkg = MISSING_PACKAGE.matcher(message);
            if (pkg.find()) {
                Matcher imp = IMPORTED.matcher(sourceLine);
                if (imp.find()) {
                    classSuggestions(c, imp.group(1), out);
                }
                return out;
            }
            Matcher symbol = SYMBOL.matcher(message);
            Matcher location = LOCATION_TYPE.matcher(message);
            String where = location.find() ? location.group(1) : null;
            if (symbol.find()) {
                String what = symbol.group(1);
                String name = symbol.group(2);
                boolean imported = IMPORTED.matcher(sourceLine).find();
                if (what.equals("class") && (where == null || imported || !memberSuggestions(c, where, name, true, out))) {
                    classSuggestions(c, name, out);
                } else if (what.equals("variable")) {
                    boolean found = where != null && memberSuggestions(c, where, name, false, out);
                    if (!found && Character.isUpperCase(name.charAt(0))) {
                        classSuggestions(c, name, out);
                    }
                } else if (what.equals("method") && where != null) {
                    memberSuggestions(c, where, name, false, out);
                } else if (what.equals("constructor") && where != null) {
                    overloads(c, where, null, out);
                }
                return out;
            }
            Matcher hidden = PRIVATE_CTOR.matcher(message);
            if (hidden.find() && hidden.group(2).endsWith(hidden.group(1))) {
                overloads(c, hidden.group(2), null, out);
                return out;
            }
            Matcher apply = CANNOT_APPLY.matcher(message);
            if (apply.find()) {
                overloads(c, apply.group(3), apply.group(1).equals("constructor") ? null : apply.group(2), out);
                return out;
            }
        } catch (Throwable t) {
            // A suggestion is a courtesy. The error itself is already in the reply.
        }
        return out;
    }

    static void classSuggestions(Ctx c, String name, List<String> out) {
        List<String> found = candidates(c, name);
        int shown = 0;
        boolean hasV3 = found.stream().anyMatch(b -> !b.startsWith("org.wpilib.command2."));
        for (String binary : found) {
            Class<?> k = loadClass(c, binary);
            if (k != null && !isPublicAllTheWay(k)) {
                continue;
            }
            if (hasV3 && binary.startsWith("org.wpilib.command2.")) {
                continue;   // Commands v2 is on the classpath, and is never the import a 2.x robot wants
            }
            if (shown++ < 4) {
                out.add("import " + binary.replace('$', '.') + ";");
            }
        }
        if (shown == 0) {
            List<String> near = nearClasses(c, name);
            if (!near.isEmpty()) {
                out.add("no class named " + name + " on the classpath; closest: " + String.join(", ", near));
            } else {
                out.add("no class named " + name + " on the classpath");
            }
        }
    }

    /** Members of {@code typeName} close to {@code name}. True when the type was found. */
    static boolean memberSuggestions(Ctx c, String typeName, String name, boolean nestedOnly, List<String> out) {
        List<String> found = candidates(c, typeName);
        if (found.isEmpty()) {
            return false;
        }
        Class<?> k = loadClass(c, found.get(0));
        if (k == null) {
            return false;
        }
        String lower = name.toLowerCase(Locale.ROOT);
        TreeMap<Integer, Set<String>> scored = new TreeMap<>();
        if (!nestedOnly) {
            for (Method m : k.getMethods()) {
                if (m.getDeclaringClass() == Object.class || m.isSynthetic()) {
                    continue;
                }
                int s = closeness(m.getName().toLowerCase(Locale.ROOT), lower);
                if (s >= 0) {
                    scored.computeIfAbsent(s, x -> new LinkedHashSet<>()).add(
                            (Modifier.isStatic(m.getModifiers()) ? "static " : "")
                                    + shortType(m.getGenericReturnType().getTypeName()) + " " + m.getName() + params(m));
                }
            }
            for (Field f : k.getFields()) {
                int s = closeness(f.getName().toLowerCase(Locale.ROOT), lower);
                if (s >= 0) {
                    scored.computeIfAbsent(s, x -> new LinkedHashSet<>()).add(
                            (f.isEnumConstant() ? "enum constant " : "field ") + f.getName());
                }
            }
        }
        for (Class<?> inner : k.getClasses()) {
            int s = closeness(inner.getSimpleName().toLowerCase(Locale.ROOT), lower);
            if (s >= 0) {
                scored.computeIfAbsent(s, x -> new LinkedHashSet<>()).add("nested " + kind(inner) + " " + inner.getCanonicalName());
            }
        }
        List<String> best = new ArrayList<>();
        for (Set<String> group : scored.values()) {
            for (String s : group) {
                if (best.size() < 6) {
                    best.add(s);
                }
            }
        }
        String type = k.getSimpleName();
        if (best.isEmpty()) {
            if (!nestedOnly) {
                out.add(type + " has no member like " + name + "; use catalyst_class_api on " + k.getCanonicalName());
            }
            return !nestedOnly;
        }
        out.add(type + " has: " + String.join("; ", best));
        return true;
    }

    static void overloads(Ctx c, String typeName, String method, List<String> out) {
        List<String> found = candidates(c, typeName);
        if (found.isEmpty()) {
            return;
        }
        Class<?> k = loadClass(c, found.get(0));
        if (k == null) {
            return;
        }
        Set<String> forms = new LinkedHashSet<>();
        if (method == null) {
            for (Constructor<?> ctor : k.getDeclaredConstructors()) {
                if (Modifier.isPublic(ctor.getModifiers())) {
                    forms.add("new " + k.getSimpleName() + params(ctor));
                }
            }
            if (forms.isEmpty()) {
                for (Method m : k.getMethods()) {
                    if (Modifier.isStatic(m.getModifiers()) && m.getReturnType() != void.class
                            && (m.getName().equals("builder") || m.getReturnType() == k)) {
                        forms.add("static " + shortType(m.getGenericReturnType().getTypeName()) + " " + m.getName() + params(m));
                    }
                }
                out.add(k.getSimpleName() + " has no public constructor" + (forms.isEmpty() ? "" : "; it is made with: "
                        + String.join("; ", forms)));
                return;
            }
        } else {
            for (Method m : k.getMethods()) {
                if (m.getName().equals(method) && !m.isSynthetic()) {
                    forms.add(shortType(m.getGenericReturnType().getTypeName()) + " " + m.getName() + params(m));
                }
            }
        }
        if (!forms.isEmpty()) {
            out.add("the forms that exist: " + String.join("; ", forms));
        }
    }

    /** Lower is closer; -1 is not close at all. */
    static int closeness(String candidate, String wanted) {
        if (candidate.equals(wanted)) {
            return 0;
        }
        int d = distance(candidate, wanted);
        if (d <= Math.max(1, wanted.length() / 4)) {
            return d;
        }
        if (wanted.length() >= 4 && (candidate.contains(wanted) || (candidate.length() >= 4 && wanted.contains(candidate)))) {
            return 4;
        }
        // getHeading / heading, setSetpoint / setpoint: the same word under a different verb.
        String a = stripVerb(candidate);
        String b = stripVerb(wanted);
        if (a.length() >= 4 && a.equals(b)) {
            return 5;
        }
        return -1;
    }

    static String stripVerb(String s) {
        for (String verb : new String[] {"get", "set", "is", "has", "with", "to", "go"}) {
            if (s.startsWith(verb) && s.length() > verb.length() + 2) {
                return s.substring(verb.length());
            }
        }
        return s;
    }

    static int distance(String a, String b) {
        int[] prev = new int[b.length() + 1];
        int[] cur = new int[b.length() + 1];
        for (int j = 0; j <= b.length(); j++) {
            prev[j] = j;
        }
        for (int i = 1; i <= a.length(); i++) {
            cur[0] = i;
            for (int j = 1; j <= b.length(); j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
                cur[j] = Math.min(Math.min(cur[j - 1] + 1, prev[j] + 1), prev[j - 1] + cost);
            }
            int[] swap = prev;
            prev = cur;
            cur = swap;
        }
        return prev[b.length()];
    }

    // ------------------------------------------------------------------ JSON, written by hand

    static String q(String s) {
        if (s == null) {
            return "\"\"";
        }
        StringBuilder sb = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            switch (ch) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (ch < 0x20) {
                        sb.append(String.format("\\u%04x", (int) ch));
                    } else {
                        sb.append(ch);
                    }
            }
        }
        return sb.append('"').toString();
    }

    static String arr(List<String> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            sb.append(q(items.get(i)));
        }
        return sb.append(']').toString();
    }

    /** An array of values that are already JSON. */
    static String rawArr(List<String> items) {
        return "[" + String.join(",", items) + "]";
    }
}
