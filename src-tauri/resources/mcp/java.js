/*
 * The compiler-backed tools: catalyst_resolve_import, catalyst_class_api, catalyst_compile_check.
 *
 * Why they exist. Agents writing Catalyst code fail in three ways, in this order: they leave out the
 * import of a class that exists, they call members that do not exist, and they copy documentation
 * that is wrong. Searching docs answers none of "what is the import for X", "what exactly can I
 * call on X" and "does this file compile". These tools answer them from the project's own jars, so
 * the answer cannot disagree with the compiler.
 *
 * How. One Java process (CatalystJava.java, run from source - nothing to build) is started on first
 * use and kept warm. This file finds a JDK, works out a project's compile classpath, and turns the
 * helper's replies into text. Still no npm dependencies.
 *
 * The classpath comes from, in order:
 *   1. CATALYST_MCP_CLASSPATH, when set - for tests and for scoring a benchmark offline.
 *   2. A cache in the app's data folder, while build.gradle and vendordeps/ are unchanged.
 *   3. Gradle itself (offline, through an init script), for a registered project. That is the real
 *      compile classpath, and the only source that is exactly right.
 *   4. A scan of the WPILib install and the Gradle and Maven caches for what the vendordeps name.
 *      Close, not exact; the reply says when this is what it used.
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const HELPER = path.join(__dirname, "CatalystJava.java");
const INIT_SCRIPT = path.join(__dirname, "classpath.init.gradle");
const SEP = path.delimiter;

/**
 * Names from the roboRIO (2026) line that do not exist on WPILib 2027, and what replaced them.
 * A class the index does not hold and this table does is the commonest wrong import there is.
 */
const LEGACY = {
  ChassisSpeeds: "ChassisVelocities (org.wpilib.math.kinematics.ChassisVelocities)",
  SwerveModuleState: "SwerveModuleVelocity (org.wpilib.math.kinematics.SwerveModuleVelocity)",
  SendableChooser: "AutoSelector (frc.lib.catalyst.util.AutoSelector)",
  SmartDashboard: "CatalystLog (frc.lib.catalyst.logging.CatalystLog)",
};
/**
 * Commands v2 is still on a 2027 classpath, so its classes resolve - and importing one is a mistake
 * the compiler only reports later, as a type mismatch somewhere else. These are the v3 names.
 */
const COMMANDS_V2 = {
  CommandScheduler: "Scheduler (org.wpilib.command3.Scheduler); Scheduler.getDefault() replaces CommandScheduler.getInstance()",
  SubsystemBase: "CatalystSubsystem (frc.lib.catalyst.command.CatalystSubsystem), or implement org.wpilib.command3.Mechanism",
  Subsystem: "Mechanism (org.wpilib.command3.Mechanism)",
};
const V2_NOTE = "Commands v2. Catalyst 2.x is built on Commands v3 (org.wpilib.command3); v2 and v3 commands do not mix";
const LEGACY_PACKAGES = [
  [/^edu\.wpi\.first\.wpilibj2\.command\b/, "org.wpilib.command3 (Commands v3)"],
  [/^edu\.wpi\.first\b/, "org.wpilib"],
];

module.exports = function javaTools({ appDataDir, text, errText, projects, findProject, log, preferredVersions }) {
  // ---------------------------------------------------------------- the JDK
  let jdkCache;

  function javaVersion(home) {
    try {
      const m = /JAVA_VERSION="(\d+)/.exec(fs.readFileSync(path.join(home, "release"), "utf8"));
      return m ? Number(m[1]) : 0;
    } catch { return 0; }
  }

  /** The newest JDK on this machine that has a compiler. Newest, because it can read every jar. */
  function findJdk() {
    if (jdkCache !== undefined) return jdkCache;
    const exe = process.platform === "win32" ? "java.exe" : "java";
    const homes = new Set();
    const add = (h) => { if (h) homes.add(path.resolve(h)); };
    const children = (dir) => { try { return fs.readdirSync(dir).map((n) => path.join(dir, n)); } catch { return []; } };
    add(process.env.CATALYST_MCP_JDK);
    add(process.env.JAVA_HOME);
    const home = os.homedir();
    if (process.platform === "win32") {
      for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
        for (const vendor of ["Eclipse Adoptium", "Java", "Microsoft", "Zulu", "Amazon Corretto", "BellSoft"]) {
          children(path.join(base, vendor)).forEach(add);
        }
      }
      children("C:\\Users\\Public\\wpilib").forEach((year) => add(path.join(year, "jdk")));
    } else {
      children(path.join(home, "wpilib")).forEach((year) => add(path.join(year, "jdk")));
      children("/usr/lib/jvm").forEach(add);
      children("/Library/Java/JavaVirtualMachines").forEach((d) => add(path.join(d, "Contents", "Home")));
    }
    children(path.join(home, ".gradle", "jdks")).forEach((d) => {
      add(d);
      children(d).forEach(add);   // Gradle's toolchains sit one folder down on some platforms
    });
    children(path.join(home, ".jdks")).forEach(add);
    let best = null;
    for (const h of homes) {
      if (!fs.existsSync(path.join(h, "bin", exe))) continue;
      // jmods or the compiler module marks a JDK; a JRE has neither.
      const isJdk = fs.existsSync(path.join(h, "jmods")) || fs.existsSync(path.join(h, "bin", exe.replace("java", "javac")));
      if (!isJdk) continue;
      const version = javaVersion(h);
      if (version >= 17 && (!best || version > best.version)) best = { home: h, version, java: path.join(h, "bin", exe) };
    }
    jdkCache = best;
    return best;
  }

  // ---------------------------------------------------------------- the helper process
  let helper = null;
  let nextId = 1;
  const waiting = new Map();

  function startHelper() {
    const jdk = findJdk();
    if (!jdk) {
      throw new Error("No JDK 17 or newer was found. These tools compile against the project's jars, so they "
        + "need a JDK (the WPILib installer ships one). Set CATALYST_MCP_JDK to a JDK's folder to point at one.");
    }
    const child = spawn(jdk.java, ["-Xshare:auto", "-Dfile.encoding=UTF-8", HELPER], { stdio: ["pipe", "pipe", "pipe"] });
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      let nl;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        const tab = line.indexOf("\t");
        if (tab < 0) continue;
        const entry = waiting.get(line.slice(0, tab));
        if (!entry) continue;
        waiting.delete(line.slice(0, tab));
        clearTimeout(entry.timer);
        try {
          entry.resolve(JSON.parse(Buffer.from(line.slice(tab + 1), "base64").toString("utf8")));
        } catch (e) {
          entry.reject(new Error("the Java helper sent a reply that could not be read: " + e.message));
        }
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const gone = (why) => {
      if (helper === child) helper = null;
      for (const [id, entry] of waiting) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`the Java helper stopped (${why})` + (stderr ? `: ${stderr.trim().split(/\r?\n/).slice(-3).join(" | ")}` : "")));
        waiting.delete(id);
      }
    };
    child.on("exit", (code) => gone(`exit ${code}`));
    child.on("error", (e) => gone(e.message));
    child.stdin.on("error", () => {});
    child.jdk = jdk;
    child.loaded = new Set();
    return child;
  }

  function ask(command, args, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        if (!helper) helper = startHelper();
        child = helper;
      } catch (e) { return reject(e); }
      const id = String(nextId++);
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`the Java helper did not answer "${command}" within ${Math.round(timeoutMs / 1000)} s`));
        try { child.kill(); } catch { /* already gone */ }
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      const line = [id, command, ...args.map((a) => Buffer.from(String(a), "utf8").toString("base64"))].join("\t");
      child.stdin.write(line + "\n");
    });
  }

  process.on("exit", () => { try { if (helper) helper.kill(); } catch { /* nothing to do */ } });

  // ---------------------------------------------------------------- the classpath
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const isLibraryJar = (name) => name.endsWith(".jar")
    && !/-(sources|javadoc|headers)\.jar$/.test(name)
    && !/(windows|linux|osx|macos)[a-z0-9]*(x86|arm|universal|athena|systemcore)[-a-z0-9]*\.jar$/i.test(name)
    && !/-(debug|static|staticdebug)\.jar$/.test(name);

  function wpilibHome(year) {
    const base = process.platform === "win32" ? "C:\\Users\\Public\\wpilib" : path.join(os.homedir(), "wpilib");
    if (year && exists(path.join(base, String(year)))) return path.join(base, String(year));
    const years = list(base).filter((n) => /^\d{4}/.test(n)).sort();
    return years.length ? path.join(base, years[years.length - 1]) : null;
  }

  /** Every library jar under a Maven-layout folder: group/artifact/version/artifact-version.jar. */
  function mavenJars(root, out, depth = 0) {
    if (depth > 12) return;
    for (const name of list(root)) {
      const full = path.join(root, name);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.isDirectory()) mavenJars(full, out, depth + 1);
      else if (isLibraryJar(name)) out.push(full);
    }
  }

  /** Keep the newest version of each artifact: a cache holds several and only one is on a classpath. */
  function newestPerArtifact(jars) {
    const byArtifact = new Map();
    const key = (v) => v.split(/[.\-]/).map((p) => (/^\d+$/.test(p) ? p.padStart(6, "0") : p)).join(".");
    for (const jar of jars) {
      const m = /^(.*?)-(\d[^/\\]*)\.jar$/.exec(path.basename(jar));
      const artifact = m ? m[1] : path.basename(jar);
      const version = m ? key(m[2]) : "";
      const held = byArtifact.get(artifact);
      if (!held || version > held.version) byArtifact.set(artifact, { jar, version });
    }
    return [...byArtifact.values()].map((v) => v.jar);
  }

  function vendordeps(root) {
    const deps = [];
    const dir = path.join(root, "vendordeps");
    for (const name of list(dir).filter((n) => n.endsWith(".json"))) {
      try {
        const json = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
        for (const d of json.javaDependencies || []) deps.push(d);
      } catch { /* an unreadable vendordep adds nothing */ }
    }
    return deps;
  }

  function heuristicClasspath(root, year) {
    const entries = [];
    const sources = [];
    const wpilib = wpilibHome(year);
    const home = os.homedir();
    if (wpilib) {
      const jars = [];
      mavenJars(path.join(wpilib, "maven"), jars);
      entries.push(...newestPerArtifact(jars));
    }
    const gradleCache = path.join(home, ".gradle", "caches", "modules-2", "files-2.1");
    const m2 = path.join(home, ".m2", "repository");
    for (const dep of root ? vendordeps(root) : []) {
      const found = [];
      mavenJars(path.join(gradleCache, dep.groupId, dep.artifactId, dep.version), found);
      mavenJars(path.join(m2, ...String(dep.groupId).split("."), dep.artifactId, dep.version), found);
      const want = `${dep.artifactId}-${dep.version}.jar`;
      const exact = found.filter((f) => path.basename(f) === want);
      if (exact.length && !entries.some((e) => path.basename(e) === want)) entries.push(exact[0]);
    }
    if (!root && wpilib) {
      // No project to read vendordeps from: take the ones the WPILib install carries (Phoenix,
      // Commands v3), or Catalyst's own classes cannot be loaded for want of what they extend.
      for (const name of list(path.join(wpilib, "vendordeps")).filter((n) => n.endsWith(".json"))) {
        let deps = [];
        try { deps = JSON.parse(fs.readFileSync(path.join(wpilib, "vendordeps", name), "utf8")).javaDependencies || []; } catch { /* skip */ }
        for (const dep of deps) {
          const found = [];
          mavenJars(path.join(gradleCache, dep.groupId, dep.artifactId), found);
          mavenJars(path.join(m2, ...String(dep.groupId).split("."), dep.artifactId), found);
          const want = `${dep.artifactId}-${dep.version}.jar`;
          const pick = found.find((f) => path.basename(f) === want) || newestPerArtifact(found)[0];
          if (pick && !entries.some((e) => path.basename(e).startsWith(dep.artifactId + "-"))) entries.push(pick);
        }
      }
    }
    if (!root || !entries.some((e) => /frccatalyst/i.test(e))) {
      // No project, or a project that does not name Catalyst: the Catalyst this app documents if
      // it is on this machine, else the newest release built or fetched here.
      const found = [];
      mavenJars(path.join(m2, "com", "frccatalyst"), found);
      mavenJars(path.join(gradleCache, "com.github.TomAs-1226"), found);
      mavenJars(path.join(gradleCache, "com.frccatalyst"), found);
      const jars = found.filter((f) => /^frccatalyst-/i.test(path.basename(f)));
      const versionOf = (f) => path.basename(f).replace(/^frccatalyst-v?/i, "").replace(/\.jar$/, "");
      const wanted = (preferredVersions ? preferredVersions() : []).map((v) => String(v || "").replace(/^v/, ""));
      let pick = null;
      for (const v of wanted) { pick = pick || jars.find((f) => versionOf(f) === v); }
      if (!pick) {
        // 2.5.0 > 2.5.0-rc.1 > 2.5.0-beta.2 > 2.5.0-alpha.9; anything with another suffix sorts last.
        const weight = (v) => {
          const m = /^(\d+)\.(\d+)\.(\d+)(?:-(rc|beta|alpha)\.?(\d+)?)?(.*)$/.exec(v);
          if (!m) return [-1];
          const stage = { undefined: 3, rc: 2, beta: 1, alpha: 0 }[String(m[4])];
          return [m[6] ? 0 : 1, +m[1], +m[2], +m[3], stage, +(m[5] || 0)];
        };
        const cmp = (a, b) => { const x = weight(a), y = weight(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
        pick = jars.sort((a, b) => cmp(versionOf(b), versionOf(a)))[0] || null;
      }
      if (pick) entries.push(pick);
    }
    if (root) {
      for (const classes of [path.join(root, "build", "classes", "java", "main")]) {
        if (exists(classes)) entries.unshift(classes);
      }
      const src = path.join(root, "src", "main", "java");
      if (exists(src)) sources.push(src);
    }
    return { entries, sources, source: "scan" };
  }

  function stamp(root) {
    const parts = [];
    for (const rel of ["build.gradle", "build.gradle.kts", "settings.gradle", "gradle.properties"]) {
      try { parts.push(rel + ":" + fs.statSync(path.join(root, rel)).mtimeMs); } catch { /* absent */ }
    }
    for (const name of list(path.join(root, "vendordeps")).sort()) {
      try { parts.push(name + ":" + fs.statSync(path.join(root, "vendordeps", name)).mtimeMs); } catch { /* absent */ }
    }
    return parts.join("|");
  }

  function cacheFile(root) {
    const dir = appDataDir();
    if (!dir) return null;
    return path.join(dir, "mcp-cache", "classpath-" + crypto.createHash("sha1").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 16) + ".json");
  }

  function gradleClasspath(root) {
    return new Promise((resolve) => {
      const wrapper = path.join(root, process.platform === "win32" ? "gradlew.bat" : "gradlew");
      const jdk = findJdk();
      if (!exists(wrapper) || !exists(INIT_SCRIPT) || !jdk) return resolve(null);
      const args = ["--offline", "-q", "--console=plain", "-I", INIT_SCRIPT, "catalystMcpClasspath"];
      const env = { ...process.env, JAVA_HOME: jdk.home };
      let child;
      try {
        child = process.platform === "win32"
          ? spawn("cmd.exe", ["/d", "/s", "/c", `""${wrapper}" ${args.map((a) => `"${a}"`).join(" ")}"`],
              { cwd: root, env, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"] })
          : spawn(wrapper, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      } catch { return resolve(null); }
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { out += c; });
      child.stderr.on("data", () => {});
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(null); }, 240000);
      child.on("error", () => { clearTimeout(timer); resolve(null); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        const entries = [];
        const sources = [];
        for (const line of out.split(/\r?\n/)) {
          if (line.startsWith("CATALYST_MCP_CP ")) entries.push(line.slice(16).trim());
          else if (line.startsWith("CATALYST_MCP_SRC ")) sources.push(line.slice(17).trim());
        }
        if (code !== 0 || !entries.length) return resolve(null);
        resolve({ entries: entries.filter(exists), sources: sources.filter(exists), source: "gradle" });
      });
    });
  }

  /** Source jars that sit beside the library jars, for the one-line javadoc. Best effort. */
  function sourceJars(entries) {
    const out = [];
    for (const jar of entries) {
      if (!jar.endsWith(".jar")) continue;
      const name = path.basename(jar).replace(/\.jar$/, "-sources.jar");
      const beside = path.join(path.dirname(jar), name);
      if (exists(beside)) { out.push(beside); continue; }
      // Gradle's cache keeps each file of a version in its own hash folder.
      const versionDir = path.dirname(path.dirname(jar));
      for (const hash of list(versionDir)) {
        const candidate = path.join(versionDir, hash, name);
        if (exists(candidate)) { out.push(candidate); break; }
      }
    }
    return out;
  }

  const resolving = new Map();

  /** The classpath for a project reference (a registered name or path), or for no project. */
  async function classpathFor(projectRef) {
    if (process.env.CATALYST_MCP_CLASSPATH) {
      const entries = process.env.CATALYST_MCP_CLASSPATH.split(SEP).filter(Boolean);
      const sources = (process.env.CATALYST_MCP_SOURCEPATH || "").split(SEP).filter(Boolean);
      return finish({ entries, sources, source: "CATALYST_MCP_CLASSPATH" }, null);
    }
    let project = null;
    if (projectRef) {
      project = findProject(projectRef);
      if (!project) {
        const names = projects().map((p) => p.name).join(", ") || "none";
        throw new Error(`"${projectRef}" is not a registered project (registered: ${names}). `
          + "Register it in the Catalyst app, or leave project out to use the newest Catalyst and WPILib on this machine.");
      }
    } else {
      project = findProject(null);   // the only registered project, when there is exactly one
    }
    if (!project) return finish(heuristicClasspath(null, null), null);

    const root = path.resolve(project.path);
    if (resolving.has(root)) return resolving.get(root);
    const work = (async () => {
      const file = cacheFile(root);
      const now = stamp(root);
      if (file && exists(file)) {
        try {
          const cached = JSON.parse(fs.readFileSync(file, "utf8"));
          if (cached.stamp === now && cached.entries.every(exists)) return finish(cached, project);
        } catch { /* a bad cache is rebuilt */ }
      }
      let found = await gradleClasspath(root);
      if (!found) found = heuristicClasspath(root, project.year);
      if (file && found.source === "gradle") {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify({ stamp: now, ...found }));
        } catch { /* the cache is an optimisation */ }
      }
      return finish(found, project);
    })();
    resolving.set(root, work);
    try { return await work; } finally { resolving.delete(root); }
  }

  async function finish(found, project) {
    if (!found.entries.length) {
      throw new Error("No classpath could be found: no WPILib install, no Catalyst jar, and no project to ask. "
        + "Build the robot project once so its dependencies are on this machine.");
    }
    const sources = [...found.sources, ...sourceJars(found.entries)];
    const classpath = found.entries.join(SEP);
    const key = crypto.createHash("sha1").update(classpath).digest("hex").slice(0, 16);
    if (!helper) helper = startHelper();
    if (!helper.loaded.has(key)) {
      const loaded = await ask("load", [key, classpath, sources.join(SEP)], 180000);
      if (loaded.error) throw new Error(loaded.error);
      helper.loaded.add(key);
      helper["classes:" + key] = loaded.classes;
    }
    return {
      key, entries: found.entries, sourceDirs: found.sources.filter((s) => !s.endsWith(".jar")),
      source: found.source, project, classes: helper["classes:" + key],
    };
  }

  function describeClasspath(cp) {
    const catalyst = cp.entries.find((e) => /catalyst/i.test(path.basename(e)) && e.endsWith(".jar"));
    const wpilib = cp.entries.find((e) => /wpilibj-java-/.test(path.basename(e)));
    const parts = [];
    if (cp.project) parts.push(`project "${cp.project.name}"`);
    if (catalyst) parts.push(path.basename(catalyst, ".jar"));
    else if (cp.entries.some((e) => /build[\\/]classes/.test(e) && exists(path.join(e, "frc", "lib", "catalyst")))) parts.push("Catalyst from this checkout's build/classes");
    if (wpilib) parts.push(path.basename(wpilib, ".jar").replace("-java-", " "));
    const how = cp.source === "gradle" ? "the project's Gradle compile classpath"
      : cp.source === "scan" ? "a scan of the WPILib install and the Gradle/Maven caches (close to the build's classpath, not guaranteed identical)"
      : cp.source;
    const several = !cp.project && cp.source !== "CATALYST_MCP_CLASSPATH" && projects().length > 1
      ? ` No project was named and ${projects().length} are registered: pass project (${projects().map((p) => `"${p.name}"`).join(", ")}) for that project's own classpath.`
      : "";
    return `Classpath: ${parts.join(", ") || "no project"}; ${cp.entries.length} entries, ${cp.classes} classes, from ${how}.${several}`;
  }

  // ---------------------------------------------------------------- formatting
  function legacyNote(name) {
    const simple = name.slice(name.lastIndexOf(".") + 1);
    for (const [re, to] of LEGACY_PACKAGES) if (re.test(name)) return `${name} is the WPILib 2026 package root; on 2027 it is ${to}.`;
    return LEGACY[simple] ? `${simple} is the 2026 name. On WPILib 2027 / Catalyst 2.x use ${LEGACY[simple]}.` : null;
  }

  function formatMatches(entry) {
    const lines = [];
    const visible = entry.matches.filter((m) => m.public);
    if (!entry.matches.length) {
      lines.push(`${entry.name}: not on the classpath.`);
      const legacy = legacyNote(entry.name);
      if (legacy) lines.push("  " + legacy);
      if (entry.near.length) lines.push("  Closest real classes: " + entry.near.join(", "));
      return lines;
    }
    if (visible.length === 1) {
      const m = visible[0];
      lines.push(`${entry.name}: ${m.import}` + tags(m));
    } else if (visible.length > 1) {
      lines.push(`${entry.name}: ${visible.length} classes have this name. Pick by package:`);
      for (const m of visible.slice(0, 12)) lines.push(`  ${m.import}` + tags(m));
      if (visible.length > 12) lines.push(`  ... ${visible.length - 12} more. Ask for it as Outer.${entry.name} to get one.`);
    } else {
      lines.push(`${entry.name}: nothing importable.`);
    }
    const v2 = visible.filter((m) => m.fqn.startsWith("org.wpilib.command2."));
    if (v2.length && v2.length === visible.length) {
      const simple = entry.name.slice(entry.name.lastIndexOf(".") + 1);
      lines.push(`  This is ${V2_NOTE}.` + (COMMANDS_V2[simple] ? ` Use ${COMMANDS_V2[simple]}.` : ""));
    }
    for (const m of entry.matches.filter((x) => !x.public)) {
      lines.push(`  ${m.fqn} exists but is not public, so it cannot be imported from robot code.`);
    }
    const legacy = legacyNote(entry.name);
    if (legacy && !visible.some((m) => /^(frc\.lib\.catalyst|org\.wpilib)\./.test(m.fqn) && !m.deprecated)) lines.push("  " + legacy);
    return lines;
  }

  function tags(m) {
    const t = [];
    if (m.kind && m.kind !== "class") t.push(m.kind);
    if (m.nested) t.push("nested");
    if (m.deprecated) t.push("deprecated");
    if (m.fqn.startsWith("org.wpilib.command2.")) t.push("Commands v2 - not this one");
    return t.length ? `   // ${t.join(", ")}` : "";
  }

  function memberLine(m) {
    const notes = [];
    if (m.deprecated) notes.push("DEPRECATED" + (m.replacement ? ": " + m.replacement : ""));
    if (m.from) notes.push("from " + m.from);
    if (m.doc) notes.push(m.doc);
    return "  " + m.sig + (notes.length ? "   // " + notes.join(" | ") : "");
  }

  function formatApi(api, wanted, cp, filter) {
    if (!api.found) {
      const lines = [`${wanted}: no such class on the classpath.`];
      const legacy = legacyNote(wanted);
      if (legacy) lines.push(legacy);
      if (api.near && api.near.length) lines.push("Closest real classes: " + api.near.join(", "));
      return lines.join("\n");
    }
    if (!api.loaded) return `${api.fqn} is on the classpath but could not be loaded for inspection (a dependency of it is missing).`;
    const keep = (m) => !filter || m.sig.toLowerCase().includes(filter);
    const out = [];
    const head = [api.public ? "public" : "NOT PUBLIC", api.final ? "final" : "", api.kind, api.fqn
      + (api.typeParameters.length ? `<${api.typeParameters.join(", ")}>` : "")].filter(Boolean).join(" ");
    out.push(head + (api.extends ? ` extends ${api.extends}` : "") + (api.implements.length ? ` implements ${api.implements.join(", ")}` : ""));
    if (api.deprecated) out.push("DEPRECATED.");
    if (api.doc) out.push(api.doc);
    out.push(`import ${api.fqn};`);
    out.push(api.hasBuilder ? "Has a static builder()." : "No static builder() - do not call one.");
    if (!api.public) out.push("This type is not public: robot code cannot name it.");
    const section = (title, items) => {
      const shown = items.filter(keep);
      if (!shown.length) return;
      out.push("", `${title} (${shown.length}${filter && shown.length !== items.length ? ` of ${items.length}` : ""}):`);
      shown.forEach((m) => out.push(memberLine(m)));
    };
    if (api.enumConstants.length) out.push("", `Enum constants (${api.enumConstants.length}): ${api.enumConstants.join(", ")}`);
    if (!api.constructors.length && api.kind !== "interface" && api.kind !== "enum") {
      out.push("", "No public constructor" + (api.hasBuilder ? ": build it with builder()." : ": see the static methods."));
    }
    section("Constructors", api.constructors);
    section("Static methods", api.staticMethods);
    section("Methods", api.methods);
    section("Fields", api.fields);
    if (api.nested.length) out.push("", `Nested types (${api.nested.length}):`, ...api.nested.map((n) => "  " + n));
    if (api.others.length) out.push("", "Other classes with this name: " + api.others.join(", "));
    if (api.problems.length) {
      // Reflection failed part-way: something this class needs is missing from, or does not match,
      // the classpath. What is listed above is then incomplete, and must not be read as "no such member".
      out.unshift("INCOMPLETE: this class could not be fully read on this classpath, so members are missing from the list below. "
        + "Do not conclude that a member does not exist. Cause: " + api.problems[0].replace(/^\w+( \w+)?: /, "") + "."
        + (cp.entries.some((e) => /build[\/]classes/.test(e)) ? " If this is the project's own class, its build output is older than its dependencies: build the project once." : ""), "");
    }
    out.push("", describeClasspath(cp));
    return out.join("\n");
  }

  /** Where a source file belongs, from its own package and type declarations. */
  function unitPath(code, hint) {
    if (hint && /\.java$/.test(hint)) return hint.replace(/\\/g, "/").replace(/^.*?src\/main\/java\//, "");
    const stripped = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(stripped);
    const type = /^\s*public\s+(?:(?:final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record|@interface)\s+(\w+)/m.exec(stripped)
      || /^\s*(?:(?:final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record|@interface)\s+(\w+)/m.exec(stripped);
    const name = type ? type[1] : "Snippet";
    return (pkg ? pkg[1].replace(/\./g, "/") + "/" : "") + name + ".java";
  }

  async function compile(cp, units, max) {
    const args = [cp.key, cp.sourceDirs.join(SEP), String(max)];
    for (const u of units) args.push(u.path, u.code);
    const result = await ask("compile", args, 180000);
    if (result.error) throw new Error(result.error);
    for (const e of result.errors) {
      for (const m of (e.message + " " + e.detail.join(" ")).match(/\b[A-Z]\w+\b/g) || []) {
        const legacy = LEGACY[m] && !e.suggestions.some((s) => s.startsWith("import ")) ? legacyNote(m) : null;
        if (legacy && !e.suggestions.includes(legacy)) e.suggestions.push(legacy);
      }
      const pkg = /package ([\w.]+) does not exist/.exec(e.message);
      if (pkg) { const legacy = legacyNote(pkg[1]); if (legacy) e.suggestions.unshift(legacy); }
    }
    return result;
  }

  function formatCompile(result, cp, units) {
    if (!result.total) return `OK - compiles (${units.length} file${units.length === 1 ? "" : "s"}, ${result.millis} ms).\n${describeClasspath(cp)}`;
    const out = [`${result.total} error${result.total === 1 ? "" : "s"}` + (result.total > result.errors.length ? `, first ${result.errors.length} shown` : "") + ":", ""];
    for (const e of result.errors) {
      out.push(`${e.file}:${e.line}: ${e.message}`);
      if (e.source) out.push(`    ${e.source}`);
      for (const d of e.detail) out.push(`    ${d}`);
      for (const s of e.suggestions) out.push(`    -> ${s}`);
      out.push("");
    }
    out.push(describeClasspath(cp));
    return out.join("\n");
  }

  // ---------------------------------------------------------------- documentation examples
  /**
   * Check the Java in a documentation page against the classpath and say what does not exist.
   *
   * A doc example is a fragment: it uses `elevator` and `drive` without declaring them, so it cannot
   * be compiled as it stands and a failed compile would say nothing. A block that is a whole file
   * (it declares a type) is compiled for real. A fragment is checked for what can be checked
   * exactly: every `Type.member(` and `new Type(` whose type is on the classpath must name a member
   * that exists, and every capitalised type name it leans on must exist.
   */
  const docChecks = new Map();
  function checkDocCode(markdown, projectRef) {
    // A page is checked once per server run: the classpath does not change under a running server
    // often enough to be worth compiling every page on every read.
    const key = crypto.createHash("sha1").update((projectRef || "") + "\0" + markdown).digest("hex");
    if (!docChecks.has(key)) {
      const work = checkDocCodeNow(markdown, projectRef);
      docChecks.set(key, work);
      work.catch(() => docChecks.delete(key));
    }
    return docChecks.get(key);
  }

  async function checkDocCodeNow(markdown, projectRef) {
    const blocks = [];
    const fence = /```java[^\n]*\n([\s\S]*?)```/g;
    let m;
    while ((m = fence.exec(markdown))) blocks.push({ code: m[1], at: markdown.slice(0, m.index).split("\n").length });
    if (!blocks.length) return [];
    const cp = await classpathFor(projectRef);
    const findings = [];
    for (const block of blocks) {
      const stripped = block.code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
      if (/^\s*(?:public\s+)?(?:final\s+|abstract\s+)*(?:class|interface|enum|record)\s+\w+/m.test(stripped) && /^\s*(?:package|import)\s/m.test(stripped)) {
        const result = await compile(cp, [{ path: unitPath(block.code), code: block.code }], 4);
        // Only what the page is answerable for: a Catalyst or WPILib name the jars do not have.
        // A page's own classes (Robot, Constants), an import it left out for brevity, and a vendor
        // library this classpath happens to lack are not mistakes in the page.
        const ours = /\b(frc\.lib\.catalyst|org\.wpilib)\b/;
        const real = result.errors.filter((e) => {
          const detail = e.detail.join(" ");
          const pkg = /package ([\w.]+) does not exist/.exec(e.message);
          if (pkg) return /^(frc\.|org\.wpilib|edu\.wpi)/.test(pkg[1]);
          if (/cannot find symbol/.test(e.message)) {
            return /location: .*(of type|class|interface|enum|record) (frc\.lib\.catalyst|org\.wpilib)\./.test(detail)
              || e.suggestions.some((s) => / is the 2026 name/.test(s));
          }
          if (/cannot be applied|no suitable/.test(e.message)) return ours.test(e.message + " " + detail);
          return false;
        });
        for (const e of real) findings.push({ line: block.at + e.line, text: `${e.source || e.message} - ${e.message}` + (e.suggestions[0] ? ` (${e.suggestions[0]})` : "") });
        continue;
      }
      const names = new Set();
      const calls = new Map();
      let c;
      const callRe = /\b([A-Z][A-Za-z0-9]*(?:\.[A-Z][A-Za-z0-9]*)*)\.([a-z][A-Za-z0-9]*)\s*\(/g;
      while ((c = callRe.exec(stripped))) {
        names.add(c[1]);
        if (!calls.has(c[1])) calls.set(c[1], new Set());
        calls.get(c[1]).add(c[2]);
      }
      const newRe = /\bnew\s+([A-Z][A-Za-z0-9]*(?:\.[A-Z][A-Za-z0-9]*)*)\s*[(<]/g;
      while ((c = newRe.exec(stripped))) names.add(c[1]);
      if (!names.size) continue;
      const resolved = await ask("resolve", [cp.key, [...names].join(",")]);
      for (const entry of resolved.names || []) {
        const known = entry.matches.filter((x) => /^(frc\.lib\.catalyst|org\.wpilib|com\.ctre)\./.test(x.fqn));
        if (!entry.matches.length) {
          const legacy = legacyNote(entry.name);
          // A name nothing on the classpath has is usually the page's own example class (Robot,
          // Constants). Only say so when it is a known 2026 name or is one typo from a real class.
          if (legacy) findings.push({ line: block.at, text: `${entry.name}: ${legacy}` });
          continue;
        }
        if (known.length !== 1 || !calls.has(entry.name)) continue;
        const api = await ask("api", [cp.key, known[0].fqn]);
        if (!api.found || !api.loaded || api.problems.length) continue;   // unreadable is not the same as absent
        const have = new Set([...api.staticMethods, ...api.methods].map((x) => /(\w+)\(/.exec(x.sig)[1]));
        const statics = new Set(api.staticMethods.map((x) => /(\w+)\(/.exec(x.sig)[1]));
        for (const method of calls.get(entry.name)) {
          if (!have.has(method)) findings.push({ line: block.at, text: `${entry.name}.${method}(...) does not exist on ${known[0].fqn}` });
          else if (!statics.has(method)) findings.push({ line: block.at, text: `${entry.name}.${method}(...) is an instance method of ${known[0].fqn}, not a static one` });
        }
      }
    }
    const seen = new Set();
    return findings.filter((f) => !seen.has(f.text) && seen.add(f.text));
  }

  // ---------------------------------------------------------------- the tools
  const projectProp = { type: "string", description: "A registered project's name or path, so the answer comes from that project's own classpath. Omit when one project is registered, or to use the newest Catalyst and WPILib on this machine." };

  const tools = {
    catalyst_resolve_import: {
      description: "The import line for a class, from the project's real classpath (Catalyst, WPILib 2027, the vendordeps), not from documentation. Give simple names (SwerveSubsystem), Outer.Inner names or fully qualified ones; several at once. Says when a name exists only on the 2026 line (ChassisSpeeds, CommandScheduler, SubsystemBase, edu.wpi.first.*) and what replaced it, and when a class exists but is not public. Call this instead of guessing a package.",
      inputSchema: {
        type: "object",
        properties: {
          names: { type: "array", items: { type: "string" }, description: "Class names to resolve, e.g. [\"SwerveSubsystem\", \"ChassisVelocities\", \"Command\"]." },
          project: projectProp,
        },
        required: ["names"],
      },
      annotations: { readOnlyHint: true },
      run: async ({ names, project }) => {
        const wanted = (Array.isArray(names) ? names : [names]).map((n) => String(n || "").trim()).filter(Boolean).slice(0, 40);
        if (!wanted.length) return errText("Give at least one class name.");
        const cp = await classpathFor(project);
        const result = await ask("resolve", [cp.key, wanted.join(",")]);
        if (result.error) return errText(result.error);
        const lines = [];
        for (const entry of result.names) lines.push(...formatMatches(entry));
        lines.push("", describeClasspath(cp));
        return text(lines.join("\n"));
      },
    },

    catalyst_class_api: {
      description: "The public API of a class exactly as compiled: constructors, static factories, every method with its full signature and return type, fields, enum constants, nested types, whether a static builder() exists, and what is deprecated. Read from the jar by reflection, so it cannot disagree with the compiler; the one-line javadoc is added when sources are on hand. Works for WPILib and vendor classes as well as Catalyst's. Call this before using a class you have not just read.",
      inputSchema: {
        type: "object",
        properties: {
          class: { type: "string", description: "Simple, Outer.Inner or fully qualified name, e.g. LinearMechanism or org.wpilib.command3.Command." },
          filter: { type: "string", description: "Only members whose signature contains this text (case-insensitive), e.g. \"goTo\". Useful on large classes." },
          project: projectProp,
        },
        required: ["class"],
      },
      annotations: { readOnlyHint: true },
      run: async (args) => {
        const wanted = String(args.class || "").trim();
        if (!wanted) return errText("Give a class name.");
        const cp = await classpathFor(args.project);
        const api = await ask("api", [cp.key, wanted]);
        if (api.error) return errText(api.error);
        return text(formatApi(api, wanted, cp, String(args.filter || "").trim().toLowerCase()));
      },
    },

    catalyst_compile_check: {
      description: "Compile Java source against the project's real classpath without writing anything, and report OK or the compiler's errors (line, message, the offending line). For every name the compiler could not find it adds the fix: the right import, the closest real members of that type, or the 2027 replacement of a 2026 name. Give the source as text, or the path of a file in a registered project. Sibling files of a registered project are found on its source path. Run this on every file before handing it back.",
      inputSchema: {
        type: "object",
        properties: {
          source: { type: "string", description: "The Java source of one file." },
          file: { type: "string", description: "Instead of source: the path of a .java file to check as it is on disk. With source: where that source belongs (so its package and name are right)." },
          siblings: { type: "array", description: "Other files that must be compiled with it: [{ path, source }].", items: { type: "object", properties: { path: { type: "string" }, source: { type: "string" } }, required: ["source"] } },
          project: projectProp,
          max_errors: { type: "number", description: "How many errors to show (default 12)." },
        },
      },
      annotations: { readOnlyHint: true },
      run: async ({ source, file, siblings, project, max_errors }) => {
        let code = typeof source === "string" ? source : null;
        if (code === null) {
          if (!file) return errText("Give source, or the path of a file.");
          try { code = fs.readFileSync(path.resolve(file), "utf8"); } catch (e) { return errText(`Could not read ${file}: ${e.message}`); }
        }
        if (!project && file) {
          const owner = projects().find((p) => {
            const rel = path.relative(path.resolve(p.path), path.resolve(file));
            return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
          });
          if (owner) project = owner.path;
        }
        const cp = await classpathFor(project);
        const units = [{ path: unitPath(code, file), code }];
        for (const s of Array.isArray(siblings) ? siblings.slice(0, 40) : []) {
          if (s && typeof s.source === "string") units.push({ path: unitPath(s.source, s.path), code: s.source });
        }
        const max = Math.max(1, Math.min(40, Number(max_errors) || 12));
        const result = await compile(cp, units, max);
        const reply = text(formatCompile(result, cp, units));
        if (result.total) reply.isError = false;   // errors in the user's source are the answer, not a failed call
        return reply;
      },
    },
  };

  return { tools, checkDocCode, classpathFor, findJdk, close: () => { try { if (helper) helper.kill(); } catch { /* gone */ } helper = null; } };
};
