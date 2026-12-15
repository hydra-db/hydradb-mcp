// Thin GitHub REST client (global fetch, Node 18+). Every write goes through
// this object so tests can swap in a mock and dry runs can refuse writes.
export class GitHub {
  constructor({ token = "", apiUrl = "https://api.github.com", fetchImpl = globalThis.fetch, allowWrites = false, log = () => {} } = {}) {
    this.token = token;
    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.fetch = fetchImpl;
    this.allowWrites = allowWrites;
    this.log = log;
    this.writes = [];
  }

  async request(method, path, body) {
    const write = method !== "GET" && method !== "HEAD";

    if (write && !this.allowWrites) {
      throw new Error(`refusing ${method} ${path}: writes are disabled (dry run)`);
    }

    if (write) this.writes.push({ method, path, body });
    const url = path.startsWith("http") ? path : this.apiUrl + path;

    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "hydradb-mcp-listings",
    };

    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;

    try { json = text ? JSON.parse(text) : null; } catch { json = text; }

    return { status: res.status, ok: res.ok, json };
  }

  get(path) { return this.request("GET", path); }

  async login() {
    const r = await this.get("/user");

    if (!r.ok) throw new Error(`GitHub /user failed: ${r.status}`);

    return r.json.login;
  }

  async repo(full) {
    const r = await this.get(`/repos/${full}`);

    if (!r.ok) throw new Error(`GitHub repo ${full}: ${r.status}`);

    return r.json;
  }

  // Returns { content, sha } or null when the file does not exist.
  async file(full, path, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const r = await this.get(`/repos/${full}/contents/${path.split("/").map(encodeURIComponent).join("/")}${q}`);

    if (r.status === 404) return null;

    if (!r.ok) throw new Error(`GitHub contents ${full}/${path}: ${r.status}`);

    return { content: Buffer.from(r.json.content, "base64").toString("utf8"), sha: r.json.sha };
  }

  async pathExists(full, path, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const r = await this.get(`/repos/${full}/contents/${path.split("/").map(encodeURIComponent).join("/")}${q}`);

    return r.ok;
  }

  async branchSha(full, branch) {
    const r = await this.get(`/repos/${full}/git/ref/heads/${encodeURIComponent(branch)}`);

    if (r.status === 404) return null;

    if (!r.ok) throw new Error(`GitHub ref ${full}@${branch}: ${r.status}`);

    return r.json.object.sha;
  }

  // Fork name includes the upstream owner, so two lists with the same repo
  // name (for example punkpeye and jaw9c awesome-remote-mcp-servers) get
  // separate forks under one account.
  static forkName(upstream, owner) {
    return `${owner}/${upstream.replace("/", "-")}`;
  }

  async ensureFork(upstream, owner) {
    const up = await this.repo(upstream);
    const forkName = GitHub.forkName(upstream, owner);
    const existing = await this.get(`/repos/${forkName}`);

    if (existing.ok && existing.json.fork && existing.json.parent?.full_name === upstream) return { fork: forkName, created: false, defaultBranch: up.default_branch };

    if (existing.ok) throw new Error(`${forkName} exists but is not a fork of ${upstream}`);
    const r = await this.request("POST", `/repos/${upstream}/forks`, { default_branch_only: true, name: forkName.split("/")[1] });

    if (!r.ok && r.status !== 202) throw new Error(`forking ${upstream} failed: ${r.status}`);

    // GitHub returns the existing fork if the account already has one, even under another name.
    return { fork: r.json?.full_name || forkName, created: true, defaultBranch: up.default_branch, pending: true };
  }

  // Fast-forward the fork default branch to upstream (best effort).
  async syncFork(fork, branch) {
    const r = await this.request("POST", `/repos/${fork}/merge-upstream`, { branch });

    return r.ok;
  }

  async ensureBranch(full, branch, fromSha) {
    const sha = await this.branchSha(full, branch);

    if (sha) return { created: false, sha };
    let r;

    // A new fork can answer 409 (Git Repository is empty) for a short time.
    for (let i = 0; i < 5; i++) {
      r = await this.request("POST", `/repos/${full}/git/refs`, { ref: `refs/heads/${branch}`, sha: fromSha });

      if (r.ok || r.status !== 409) break;
      await new Promise((res) => setTimeout(res, 3000));
    }

    if (!r.ok) throw new Error(`creating branch ${branch} on ${full} failed: ${r.status}`);

    return { created: true, sha: fromSha };
  }

  async putFile(full, path, branch, content, message, sha) {
    const body = { message, content: Buffer.from(content, "utf8").toString("base64"), branch };

    if (sha) body.sha = sha;
    const r = await this.request("PUT", `/repos/${full}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, body);

    if (!r.ok) throw new Error(`writing ${full}/${path} failed: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);

    return r.json;
  }

  // PRs from `owner` whose head branch starts with prefix, any state.
  // Searches only that author's PRs, so large upstreams are not scanned.
  async pullsFromOwner(upstream, owner, prefix) {
    const items = await this.searchIssues(upstream, `is:pr author:${owner}`);
    const out = [];

    for (const it of items) {
      const r = await this.get(`/repos/${upstream}/pulls/${it.number}`);

      if (!r.ok) throw new Error(`reading PR #${it.number} on ${upstream}: ${r.status}`);
      const pr = r.json;

      if (pr.head?.user?.login?.toLowerCase() === owner.toLowerCase() && pr.head?.ref?.startsWith(prefix)) out.push(pr);
    }

    return out;
  }

  async createPull(upstream, { title, body, head, base }) {
    const r = await this.request("POST", `/repos/${upstream}/pulls`, { title, body, head, base, maintainer_can_modify: true });

    if (!r.ok) throw new Error(`opening PR on ${upstream} failed: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);

    return r.json;
  }

  async updatePull(upstream, number, { title, body }) {
    const r = await this.request("PATCH", `/repos/${upstream}/pulls/${number}`, { title, body });

    if (!r.ok) throw new Error(`updating PR #${number} on ${upstream}: ${r.status}`);

    return r.json;
  }

  // All matching issues, across pages. Throws if the search is incomplete.
  async searchIssues(repo, query) {
    const items = [];

    for (let page = 1; page <= 10; page++) {
      const r = await this.get(`/search/issues?q=${encodeURIComponent(`repo:${repo} ${query}`)}&per_page=100&page=${page}`);

      if (!r.ok) throw new Error(`searching issues on ${repo}: ${r.status}`);

      if (r.json.incomplete_results) throw new Error(`searching issues on ${repo}: GitHub returned incomplete results`);
      const batch = r.json.items ?? [];
      items.push(...batch);
      const total = r.json.total_count ?? items.length;

      if (batch.length < 100 || items.length >= total) return items;
    }

    throw new Error(`searching issues on ${repo}: more than 1000 matches, scan incomplete`);
  }

  // Open issues in a repo, across pages. Throws if the list cannot be read.
  async openIssues(repo) {
    const items = [];

    for (let page = 1; page <= 50; page++) {
      const r = await this.get(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);

      if (!r.ok) throw new Error(`listing issues on ${repo}: ${r.status}`);
      items.push(...r.json);

      if (r.json.length < 100) return items;
    }

    throw new Error(`listing issues on ${repo}: more than 5000 open issues, scan incomplete`);
  }

  async createIssue(repo, { title, body, labels }) {
    const payload = { title, body };

    if (labels?.length) payload.labels = labels;
    const r = await this.request("POST", `/repos/${repo}/issues`, payload);

    if (!r.ok) throw new Error(`creating issue on ${repo}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);

    return r.json;
  }
}
