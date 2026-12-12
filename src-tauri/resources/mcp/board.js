"use strict";
/*
 * The 5805 team board: agents report progress on team projects, and the board page picks it up.
 *
 * The board itself is a shared claude.ai page ("5805 Periodic") whose data lives in that page's own
 * store. Nothing on this machine can write to that store directly, so the hand-off runs through two
 * files in the app's data folder:
 *
 *   board/outbox.jsonl  one queued update per line. Agents append; nothing ever rewrites it, so two
 *                       agents in two sessions cannot lose each other's lines.
 *   board/board.json    the last project list the page sent, so an agent can find a project's ID.
 *   board/acked.json    ids of queued updates the page has applied. Written only by the page's sync.
 *
 * When the owner opens the page in the Claude app, the page calls catalyst_board_sync through this
 * server: it sends the current project list and the ids it applied, and gets back what is still
 * queued. Outside the Claude app the page cannot reach this server and the queue simply waits.
 *
 * These files are not project source, so the per-project write switch does not apply to them.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const STATUS = ["idea", "planned", "active", "paused", "done"];
const HEALTH = ["on-track", "at-risk", "blocked"];
const SUBTEAMS = ["SW", "ME", "EL", "FW", "CAD", "OPS", "OR", "BU", "WEB"];
const DOC_KINDS = ["spec", "design", "cad", "test", "review", "log", "bom", "other"];
const MAX_NOTE = 2000;
const MAX_LIST = 20;

module.exports = function boardTools({ appDataDir, text, errText, clientName }) {
  const dir = () => {
    const d = appDataDir();
    return d ? path.join(d, "board") : null;
  };
  const file = (name) => path.join(dir(), name);

  function ensureDir() {
    const d = dir();
    if (!d) throw new Error("Cannot find the app's data folder (APPDATA / HOME is not set).");
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  function readJson(name, fallback) {
    try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch { return fallback; }
  }

  /** Write through a temp file and rename, so a reader never sees half a file. */
  function writeJson(name, value) {
    ensureDir();
    const tmp = file(name + "." + process.pid + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
    fs.renameSync(tmp, file(name));
  }

  function outbox() {
    let body = "";
    try { body = fs.readFileSync(file("outbox.jsonl"), "utf8"); } catch { return []; }
    const out = [];
    for (const line of body.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* a torn last line is skipped, not fatal */ }
    }
    return out;
  }

  function acked() {
    const a = readJson("acked.json", { ids: [] });
    return new Set(Array.isArray(a.ids) ? a.ids : []);
  }

  const pending = () => { const done = acked(); return outbox().filter((u) => !done.has(u.id)); };

  function enqueue(entry) {
    ensureDir();
    const full = {
      ...entry,
      id: "u_" + Date.now().toString(36) + crypto.randomBytes(4).toString("hex"),
      ts: new Date().toISOString(),
      agent: clean(entry.agent, 60) || clean(clientName(), 60) || "agent",
    };
    fs.appendFileSync(file("outbox.jsonl"), JSON.stringify(full) + "\n");
    return full;
  }

  const board = () => readJson("board.json", null);
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  function clean(s, max) {
    if (s === undefined || s === null) return "";
    return String(s).replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, max);
  }
  function cleanList(v, max = MAX_LIST) {
    if (!Array.isArray(v)) return [];
    return v.map((x) => clean(x, 200)).filter(Boolean).slice(0, max);
  }

  /** "5805-Fe26", "Fe26", "fe-26", "IRON" or the project's name. */
  function findProject(b, ref) {
    const list = (b && Array.isArray(b.projects)) ? b.projects : [];
    const n = norm(ref);
    if (!n) return { list, hit: null };
    const hit = list.find((p) => norm(p.id) === n || norm(p.key) === n || norm(p.codename) === n || norm(p.name) === n)
      || list.find((p) => norm(p.name).includes(n) || n.includes(norm(p.key)));
    return { list, hit: hit || null };
  }

  const age = (iso) => {
    const ms = Date.now() - Date.parse(iso || 0);
    if (!(ms >= 0)) return "unknown time";
    const h = ms / 3.6e6;
    return h < 1 ? Math.max(1, Math.round(ms / 6e4)) + " min ago" : h < 48 ? Math.round(h) + " h ago" : Math.round(h / 24) + " days ago";
  };

  const line = (p) => `${String(p.id).padEnd(10)} ${String(p.codename || "").padEnd(11)} ${String(p.status || "").padEnd(8)} `
    + `${String(p.health || "").padEnd(9)} ${String(p.progress ?? "").toString().padStart(3)}%  ${p.name}`
    + (p.subteam ? `  [${p.subteam}]` : "");

  return {
    catalyst_board_projects: {
      description: "Team 5805's project board (the shared \"5805 Periodic\" page): every project with its ID (like 5805-Fe26), codename, status, health and progress. Pass a project to see its open tasks and documents. Call this before catalyst_board_update so the update names the right project.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "ID (5805-Fe26 or Fe26), codename (IRON) or name. Omit to list all." },
          status: { type: "string", enum: STATUS, description: "Only projects with this status." },
        },
      },
      run: ({ project, status }) => {
        const b = board();
        const queued = pending().length;
        const tail = `\n\n${queued} update(s) queued for the board.`;
        if (!b) {
          return text("No project list on this machine yet. It arrives the first time the board's owner opens the "
            + "5805 Periodic page in the Claude app. You can still queue updates: catalyst_board_update takes a "
            + "project name, and the page matches it when it syncs." + tail);
        }
        const header = `Board as of ${b.savedAt || "unknown"} (${age(b.savedAt)}).`;
        if (project) {
          const { list, hit } = findProject(b, project);
          if (!hit) return errText(`No project matches "${project}". Projects: ${list.map((p) => `${p.id} ${p.name}`).join("; ")}`);
          const tasks = (hit.openTasks || []).map((t) => `  [ ] ${t.id}  ${t.title}${t.owner ? "  (" + t.owner + ")" : ""}`);
          const docs = (hit.docs || []).map((d) => `  ${d.id}  ${d.title}${d.kind ? "  [" + d.kind + "]" : ""}`);
          return text([
            header, "",
            `${hit.id}  ${hit.codename}  ${hit.name}`,
            `status ${hit.status}, health ${hit.health}, ${hit.progress ?? 0}% done, sub-team ${hit.subteam || "-"}`
              + (hit.lead ? `, lead ${hit.lead}` : "") + (hit.due ? `, due ${hit.due}` : ""),
            hit.summary ? "\n" + hit.summary : null,
            hit.repo ? "repo: " + hit.repo : null,
            "", `Open tasks (${tasks.length}):`, ...(tasks.length ? tasks : ["  none"]),
            "", `Documents (${docs.length}):`, ...(docs.length ? docs : ["  none"]),
          ].filter((l) => l !== null).join("\n") + tail);
        }
        const rows = (b.projects || []).filter((p) => !status || p.status === status);
        return text(`${header}\n\n${"ID".padEnd(10)} ${"CODENAME".padEnd(11)} ${"STATUS".padEnd(8)} ${"HEALTH".padEnd(9)} DONE  NAME\n`
          + rows.map(line).join("\n") + tail);
      },
    },

    catalyst_board_update: {
      description: "Report progress on a team 5805 project to the shared board: a note on what changed, and optionally a new status, health or progress, tasks finished or added, or a document to register. Call it when you finish a meaningful piece of work on a 5805 project (robot code, Catalyst, the apps, firmware, the website). The update is queued on this machine and appears on the board the next time its owner opens it in the Claude app.",
      inputSchema: {
        type: "object",
        required: ["project", "note"],
        properties: {
          project: { type: "string", description: "ID (5805-Fe26), codename or name, from catalyst_board_projects." },
          note: { type: "string", description: "What changed, in a sentence or three, written for the team. Name the commit or branch if there is one." },
          agent: { type: "string", description: "Who is reporting, e.g. 'Claude (CatalystApp session)'. Defaults to the MCP client's name." },
          status: { type: "string", enum: STATUS },
          health: { type: "string", enum: HEALTH },
          progress: { type: "number", description: "0-100. Ignored by the board when the project's progress comes from its tasks." },
          done_tasks: { type: "array", items: { type: "string" }, description: "Task IDs (Fe26-T04) or titles that are now done." },
          add_tasks: { type: "array", items: { type: "string" }, description: "New task titles." },
          doc: {
            type: "object",
            description: "A document to register under the project; the board gives it an ID like 5805-Fe26-D03.",
            properties: {
              title: { type: "string" },
              kind: { type: "string", enum: DOC_KINDS },
              link: { type: "string", description: "https link or a repo path." },
            },
            required: ["title"],
          },
        },
      },
      run: (a) => {
        const note = clean(a.note, MAX_NOTE);
        if (!clean(a.project, 120)) return errText("project is required.");
        if (!note) return errText("note is required: say what changed.");
        if (a.status && !STATUS.includes(a.status)) return errText(`status must be one of ${STATUS.join(", ")}.`);
        if (a.health && !HEALTH.includes(a.health)) return errText(`health must be one of ${HEALTH.join(", ")}.`);
        if (a.progress !== undefined && !(typeof a.progress === "number" && a.progress >= 0 && a.progress <= 100)) {
          return errText("progress must be a number from 0 to 100.");
        }
        const b = board();
        let key = null;
        let label = clean(a.project, 120);
        if (b) {
          const { list, hit } = findProject(b, a.project);
          if (!hit) {
            return errText(`No project matches "${a.project}". Use catalyst_board_new_project for new work. `
              + `Projects: ${list.map((p) => `${p.id} ${p.name}`).join("; ")}`);
          }
          key = hit.key; label = `${hit.id} ${hit.name}`;
        }
        let doc;
        if (a.doc && clean(a.doc.title, 200)) {
          doc = { title: clean(a.doc.title, 200), kind: DOC_KINDS.includes(a.doc.kind) ? a.doc.kind : "other", link: clean(a.doc.link, 500) };
        }
        const u = enqueue({
          kind: "update", project: clean(a.project, 120), key, note, agent: a.agent,
          status: a.status, health: a.health,
          progress: a.progress === undefined ? undefined : Math.round(a.progress),
          done_tasks: cleanList(a.done_tasks), add_tasks: cleanList(a.add_tasks), doc,
        });
        return text(`Queued ${u.id} for ${label}. It reaches the board the next time its owner opens the page in the Claude app`
          + (b ? "." : "; no project list is on this machine yet, so the page will match the project by name."));
      },
    },

    catalyst_board_new_project: {
      description: "Propose a new team 5805 project on the shared board. The board gives it the next element ID and codename (5805-Fe26, IRON). Use for work that is not already a project; check catalyst_board_projects first.",
      inputSchema: {
        type: "object",
        required: ["name", "summary"],
        properties: {
          name: { type: "string", description: "Short project name." },
          summary: { type: "string", description: "What it is and why, two or three sentences." },
          subteam: { type: "string", enum: SUBTEAMS, description: "SW software, ME mechanical, EL electrical, FW firmware, CAD, OPS operations, OR outreach, BU business, WEB website." },
          status: { type: "string", enum: ["idea", "planned", "active"], description: "Default idea." },
          repo: { type: "string", description: "Repository or folder, if there is one." },
          agent: { type: "string" },
        },
      },
      run: (a) => {
        const name = clean(a.name, 120);
        const summary = clean(a.summary, MAX_NOTE);
        if (!name || !summary) return errText("name and summary are required.");
        const b = board();
        if (b) {
          const { hit } = findProject(b, name);
          if (hit && norm(hit.name) === norm(name)) return errText(`${hit.id} ${hit.name} already exists. Use catalyst_board_update.`);
        }
        const u = enqueue({
          kind: "new_project", name, summary, agent: a.agent,
          subteam: SUBTEAMS.includes(a.subteam) ? a.subteam : "SW",
          status: ["idea", "planned", "active"].includes(a.status) ? a.status : "idea",
          repo: clean(a.repo, 300),
        });
        return text(`Queued ${u.id}: new project "${name}". The board assigns its ID when it syncs.`);
      },
    },

    catalyst_board_sync: {
      description: "Used by the 5805 Periodic page itself, not by agents: stores the page's project list for catalyst_board_projects, marks the updates it applied, and returns the updates still queued.",
      inputSchema: {
        type: "object",
        properties: {
          board: { type: "object", description: "The page's project list: { projects: [...] }." },
          ack: { type: "array", items: { type: "string" }, description: "Ids of queued updates the page has applied." },
        },
      },
      run: ({ board: snap, ack }) => {
        ensureDir();
        if (snap && typeof snap === "object" && Array.isArray(snap.projects)) {
          writeJson("board.json", { ...snap, savedAt: new Date().toISOString() });
        }
        if (Array.isArray(ack) && ack.length) {
          const known = new Set(outbox().map((u) => u.id));
          const done = acked();
          for (const id of ack) if (typeof id === "string" && known.has(id)) done.add(id);
          writeJson("acked.json", { ids: [...done].slice(-5000) });
        }
        return text(JSON.stringify({ pending: pending(), at: new Date().toISOString() }));
      },
    },
  };
};
