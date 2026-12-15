// In-memory GitHub stand-in for tests and offline dry runs. Records every write.
export class MockGitHub {
  constructor({ login = "hydradb-listings-bot", repos = {}, files = {}, pulls = {}, issues = {} } = {}) {
    this.user = login;
    this.repos = repos;       // "owner/name" -> { default_branch, fork?, parent? }
    this.files = files;       // "owner/name:path" -> content
    this.pulls = pulls;       // upstream -> [pr]
    this.issues = issues;     // repo -> [issue]
    this.branches = {};       // "owner/name:branch" -> true
    this.writes = [];
    this.token = "mock";
  }
  key(full, path) { return full + ":" + path; }
  async login() { return this.user; }
  async repo(full) {
    const r = this.repos[full];

    if (!r) throw new Error("GitHub repo " + full + ": 404");

    return { name: full.split("/")[1], default_branch: "main", ...r };
  }
  async file(full, path) {
    const k = this.key(full, path);

    return k in this.files ? { content: this.files[k], sha: "sha-" + k } : null;
  }
  async pathExists(full, path) { return this.key(full, path) in this.files; }
  async branchSha(full, branch) { return "sha-" + full + "-" + branch; }
  async get(path) {
    const m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\?/);

    if (m) return { ok: true, status: 200, json: (this.issues[m[1]] ?? []).filter((i) => i.state !== "closed") };
    const r = path.match(/^\/repos\/([^/]+\/[^/]+)$/);

    if (r) return this.repos[r[1]] ? { ok: true, status: 200, json: this.repos[r[1]] } : { ok: false, status: 404, json: null };

    return { ok: false, status: 404, json: null };
  }
  async request(method, path, body) {
    if (method !== "GET") this.writes.push({ method, path, body });

    return { ok: true, status: 200, json: {} };
  }
  async ensureFork(upstream, owner) {
    const fork = owner + "/" + upstream.replace("/", "-");

    if (this.repos[fork]) return { fork, created: false };
    this.writes.push({ method: "POST", path: "/repos/" + upstream + "/forks" });
    this.repos[fork] = { fork: true, parent: { full_name: upstream } };

    for (const [k, v] of Object.entries(this.files)) {
      if (k.startsWith(upstream + ":")) this.files[fork + k.slice(upstream.length)] = v;
    }

    return { fork, created: true };
  }
  async syncFork() { return true; }
  async ensureBranch(full, branch) {
    const k = full + ":" + branch;

    if (this.branches[k]) return { created: false };
    this.writes.push({ method: "POST", path: "/repos/" + full + "/git/refs", branch });
    this.branches[k] = true;

    return { created: true };
  }
  async putFile(full, path, branch, content) {
    this.writes.push({ method: "PUT", path: "/repos/" + full + "/contents/" + path, branch });
    this.files[this.key(full, path)] = content;

    return {};
  }
  async pullsFromOwner(upstream, owner, prefix) {
    return (this.pulls[upstream] ?? []).filter((p) => p.head.user.login === owner && p.head.ref.startsWith(prefix));
  }
  async createPull(upstream, data) {
    this.writes.push({ method: "POST", path: "/repos/" + upstream + "/pulls", data });
    const pr = { number: 1000 + this.writes.length, html_url: "https://github.com/" + upstream + "/pull/mock", state: "open", title: data.title, body: data.body, head: { ref: data.head.split(":")[1], user: { login: data.head.split(":")[0] } } };
    this.pulls[upstream] ??= [];
    this.pulls[upstream].push(pr);

    return pr;
  }
  async updatePull(upstream, number, data) {
    this.writes.push({ method: "PATCH", path: "/repos/" + upstream + "/pulls/" + number, data });

    return {};
  }
  async openIssues(repo) {
    return (this.issues[repo] ?? []).filter((i) => i.state !== "closed");
  }
  async searchIssues(repo, query) {
    const q = (query.match(/"([^"]+)"/) ?? [])[1] ?? "";

    return (this.issues[repo] ?? []).filter((i) => ((i.title ?? "") + (i.body ?? "")).includes(q));
  }
  async createIssue(repo, data) {
    this.writes.push({ method: "POST", path: "/repos/" + repo + "/issues", data });
    const issue = { number: 2000 + this.writes.length, html_url: "https://github.com/" + repo + "/issues/mock", state: "open", user: { login: this.user }, ...data };
    this.issues[repo] ??= [];
    this.issues[repo].push(issue);

    return issue;
  }
}

// Offline fetch: serves fixtures for registry / directory pages.
export function mockFetch(routes) {
  return async (url) => {
    for (const [pattern, value] of Object.entries(routes)) {
      if (String(url).includes(pattern)) {
        const v = value instanceof Function ? value(url) : value;
        const status = v.status ?? 200;
        const text = v.body?.constructor === String ? v.body : JSON.stringify(v.body ?? "");

        return { ok: status >= 200 && status < 300, status, text: async () => text };
      }
    }

    return { ok: false, status: 404, text: async () => "" };
  };
}
