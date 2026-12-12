// The compiler-backed MCP tools, checked against real class files.
//
// The point of these three tools is that they cannot disagree with the compiler, so the tests do
// not compare them with expected strings alone: the fixture is compiled here with the same JDK, and
// what catalyst_class_api reports is compared with what `javap -public` prints for the same class.
//
// They need a JDK. A machine without one skips them, the same way the tools themselves say so.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP = path.join(here, "..", "src-tauri", "resources", "mcp");
const require = createRequire(import.meta.url);

const text = (t) => ({ content: [{ type: "text", text: t }] });
const probe = require(path.join(MCP, "java.js"))({
  appDataDir: () => null, text, errText: text, projects: () => [], findProject: () => null, log: () => {},
});
const jdk = probe.findJdk();
const skip = jdk ? false : "no JDK 17+ on this machine";

const FIXTURE = {
  "demo/arm/ArmMechanism.java": `package demo.arm;
/** A pretend arm. Second sentence that must not be shown. */
public class ArmMechanism {
    public static Builder builder() { return new Builder(); }
    private ArmMechanism() {}
    /** Move to an angle in degrees. */
    public String goTo(double degrees) { return "goTo"; }
    public String goTo(String preset) { return "goTo"; }
    public double getAngle() { return 0; }
    /** @deprecated use {@link #goTo(double)} instead. */
    @Deprecated public void setAngle(double degrees) {}
    public enum Mode { BRAKE, COAST }
    public static final class Builder {
        public Builder length(double meters) { return this; }
        public ArmMechanism build() { return new ArmMechanism(); }
    }
}
`,
  "demo/arm/Hidden.java": `package demo.arm;
final class Hidden { }
`,
  "demo/drive/Chassis.java": `package demo.drive;
public final class Chassis {
    public Chassis(int modules) {}
    public double heading() { return 0; }
}
`,
};

let dir;
let classes;

function buildFixture() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-mcp-test-"));
  classes = path.join(dir, "classes");
  const src = path.join(dir, "src");
  fs.mkdirSync(classes, { recursive: true });
  const files = [];
  for (const [rel, code] of Object.entries(FIXTURE)) {
    const file = path.join(src, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, code);
    files.push(file);
  }
  const javac = path.join(jdk.home, "bin", process.platform === "win32" ? "javac.exe" : "javac");
  const built = spawnSync(javac, ["-d", classes, ...files], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  return src;
}

/** Start the real server, send tool calls, collect the replies in order. */
function callServer(calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(MCP, "server.js")], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, CATALYST_MCP_CLASSPATH: classes, CATALYST_MCP_SOURCEPATH: path.join(dir, "src"),
             CATALYST_MCP_JDK: jdk.home, CATALYST_MCP_NO_EXAMPLE_CHECK: "1" },
    });
    const replies = new Map();
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        replies.set(msg.id, msg);
        if (replies.size === calls.length + 1) child.stdin.end();
      }
    });
    child.on("error", reject);
    child.on("exit", () => resolve(calls.map((_, i) => replies.get(100 + i))));
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    calls.forEach(([name, args], i) => send({ jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: { name, arguments: args } }));
  });
}

const body = (reply) => reply.result.content[0].text;

test("the three tools are listed and an ordinary tool still answers", { skip }, async () => {
  buildFixture();
  const child = spawn(process.execPath, [path.join(MCP, "server.js")], { stdio: ["pipe", "pipe", "ignore"] });
  const out = await new Promise((resolve) => {
    let buf = "";
    child.stdout.on("data", (c) => { buf += c; if (buf.includes("\n")) { child.stdin.end(); resolve(buf); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
  const names = JSON.parse(out.split("\n")[0]).result.tools.map((t) => t.name);
  for (const name of ["catalyst_resolve_import", "catalyst_class_api", "catalyst_compile_check", "catalyst_motor_specs"]) {
    assert.ok(names.includes(name), name + " is not listed");
  }
});

test("resolve_import gives the import the class file's own path implies", { skip }, async () => {
  const [reply] = await callServer([["catalyst_resolve_import",
    { names: ["ArmMechanism", "Mode", "Builder", "Hidden", "Chasis", "ChassisSpeeds", "List"] }]]);
  const out = body(reply);
  // The truth: where the compiler put the class file.
  assert.ok(fs.existsSync(path.join(classes, "demo", "arm", "ArmMechanism.class")));
  assert.match(out, /ArmMechanism: import demo\.arm\.ArmMechanism;/);
  assert.ok(fs.existsSync(path.join(classes, "demo", "arm", "ArmMechanism$Mode.class")));
  assert.match(out, /import demo\.arm\.ArmMechanism\.Mode;\s+\/\/ enum, nested/);
  assert.match(out, /import demo\.arm\.ArmMechanism\.Builder;/);
  assert.match(out, /demo\.arm\.Hidden exists but is not public/);
  assert.match(out, /Chasis: not on the classpath\.\n\s+Closest real classes: demo\.drive\.Chassis/);
  assert.match(out, /ChassisSpeeds is the 2026 name.*ChassisVelocities/);
  assert.match(out, /import java\.util\.List;/);
});

test("class_api reports exactly the members javap reports", { skip }, async () => {
  const [reply] = await callServer([["catalyst_class_api", { class: "ArmMechanism" }]]);
  const out = body(reply);
  const javap = spawnSync(path.join(jdk.home, "bin", process.platform === "win32" ? "javap.exe" : "javap"),
    ["-public", "-cp", classes, "demo.arm.ArmMechanism"], { encoding: "utf8" });
  assert.equal(javap.status, 0, javap.stderr);
  const members = javap.stdout.split(/\r?\n/).map((l) => /\s(\w+)\(([^)]*)\)/.exec(l)).filter(Boolean)
    .map((m) => ({ name: m[1], params: m[2].split(",").map((p) => p.trim().split(".").pop()).filter(Boolean) }));
  assert.ok(members.length >= 5, "javap listed too little: " + javap.stdout);
  for (const m of members) {
    const sig = `${m.name}(${m.params.join(", ")})`;
    assert.ok(out.includes(sig), `javap has ${sig}, the tool does not:\n${out}`);
  }
  // And nothing javap does not have: every "name(" the tool lists is a javap member.
  const known = new Set(members.map((m) => m.name));
  for (const line of out.split("\n").filter((l) => /^ {2}\S.*\(/.test(l))) {
    const name = /(\w+)\(/.exec(line)[1];
    assert.ok(known.has(name), `the tool lists ${name}, javap does not`);
  }
  assert.match(out, /Has a static builder\(\)\./);
  assert.match(out, /No public constructor/);
  assert.match(out, /void setAngle\(double\)\s+\/\/ DEPRECATED: use goTo\(double\) instead\./);
  assert.match(out, /String goTo\(double\)\s+\/\/ Move to an angle in degrees\./);
  assert.match(out, /A pretend arm\./);
  assert.doesNotMatch(out, /Second sentence/);

  const [chassis, missing] = await callServer([
    ["catalyst_class_api", { class: "demo.drive.Chassis" }],
    ["catalyst_class_api", { class: "Chasis" }],
  ]);
  assert.match(body(chassis), /No static builder\(\) - do not call one\./);
  assert.match(body(chassis), /Chassis\(int\)/);
  assert.match(body(missing), /no such class on the classpath[\s\S]*demo\.drive\.Chassis/);
});

test("compile_check agrees with javac, suggests the fix, and writes nothing", { skip }, async () => {
  const good = `package robot;
import demo.arm.ArmMechanism;
public class Good { String go(ArmMechanism arm) { return arm.goTo(90.0); } }
`;
  const bad = `package robot;
public class Bad {
    void go(ArmMechanism arm, demo.drive.Chassis chassis) {
        chassis.getHeading();
        demo.arm.ArmMechanism made = new demo.arm.ArmMechanism();
        new demo.drive.Chassis();
    }
}
`;
  const before = fs.readdirSync(process.cwd()).sort().join(",");
  const [ok, broken] = await callServer([
    ["catalyst_compile_check", { source: good }],
    ["catalyst_compile_check", { source: bad }],
  ]);
  assert.match(body(ok), /^OK - compiles/);

  // javac is the referee: the same two files, the same verdicts.
  const javac = path.join(jdk.home, "bin", process.platform === "win32" ? "javac.exe" : "javac");
  const work = path.join(dir, "referee");
  fs.mkdirSync(path.join(work, "robot"), { recursive: true });
  fs.writeFileSync(path.join(work, "robot", "Good.java"), good);
  fs.writeFileSync(path.join(work, "robot", "Bad.java"), bad);
  const refGood = spawnSync(javac, ["-proc:none", "-cp", classes, "-d", path.join(work, "out"), path.join(work, "robot", "Good.java")], { encoding: "utf8" });
  const refBad = spawnSync(javac, ["-proc:none", "-cp", classes, "-d", path.join(work, "out"), path.join(work, "robot", "Bad.java")], { encoding: "utf8" });
  assert.equal(refGood.status, 0, refGood.stderr);
  assert.notEqual(refBad.status, 0);
  const refCount = Number(/(\d+) errors?/.exec(refBad.stderr)[1]);

  const out = body(broken);
  assert.equal(Number(/^(\d+) errors?/.exec(out)[1]), refCount, out + "\n--- javac said:\n" + refBad.stderr);
  assert.match(out, /robot\/Bad\.java:3: cannot find symbol[\s\S]*-> import demo\.arm\.ArmMechanism;/);
  assert.match(out, /chassis\.getHeading\(\);[\s\S]*-> Chassis has: double heading\(\)/);
  assert.match(out, /ArmMechanism has no public constructor; it is made with: static ArmMechanism\.Builder builder\(\)/);
  assert.match(out, /the forms that exist: new Chassis\(int\)/);

  assert.equal(fs.readdirSync(process.cwd()).sort().join(","), before, "the check left files behind");
  assert.ok(!fs.existsSync(path.join(classes, "robot")), "the check wrote class files");
  fs.rmSync(dir, { recursive: true, force: true });
});
