import { describe, it, expect } from "vitest";
import { Hono, Store, WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig, getGitHubStore } from "../index.js";

const base = "http://localhost:4000";

/** A workspace with an org, people, and a repo — the shape a populated world needs. */
function seedWorld(extra: Parameters<typeof seedFromConfig>[2]) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "alice", id: 1, scopes: ["repo", "user", "admin:org", "read:org"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "alice" }, { login: "bob" }, { login: "carol" }],
    orgs: [{ login: "acme" }],
    repos: [{ owner: "acme", name: "rovr-platform", auto_init: true }],
    ...extra,
  });
  return { app, store, gh: getGitHubStore(store) };
}

const auth = { Authorization: "Bearer test-token" };

describe("GitHub seed — org membership via teams", () => {
  it("an org with no teams reports no members (the gap this closes)", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/acme/members", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("seeded team members surface as org members, maintainers as admins", async () => {
    const { app } = seedWorld({
      teams: [
        {
          org: "acme",
          name: "Engineering",
          members: ["bob", { login: "alice", role: "maintainer" }],
        },
      ],
    });

    const all = await (await app.request("/orgs/acme/members", { headers: auth })).json();
    expect(all.map((u: { login: string }) => u.login).sort()).toEqual(["alice", "bob"]);

    // `role` filtering must reflect maintainer -> admin, which is how
    // listOrgMembersDeduped derives org role.
    const admins = await (await app.request("/orgs/acme/members?role=admin", { headers: auth })).json();
    expect(admins.map((u: { login: string }) => u.login)).toEqual(["alice"]);

    const members = await (await app.request("/orgs/acme/members?role=member", { headers: auth })).json();
    expect(members.map((u: { login: string }) => u.login)).toEqual(["bob"]);
  });

  it("membership is queryable per user and the team is listable", async () => {
    const { app } = seedWorld({
      teams: [{ org: "acme", name: "Engineering", slug: "eng", members: ["bob"] }],
    });

    expect((await app.request("/orgs/acme/members/bob", { headers: auth })).status).toBe(204);
    expect((await app.request("/orgs/acme/members/carol", { headers: auth })).status).toBe(404);

    const teams = await (await app.request("/orgs/acme/teams", { headers: auth })).json();
    expect(teams.map((t: { slug: string }) => t.slug)).toContain("eng");
  });

  it("derives a slug and keeps member/repo counts consistent", () => {
    const { gh } = seedWorld({
      teams: [
        {
          org: "acme",
          name: "Platform & Infra",
          members: ["alice", "bob"],
          repos: ["rovr-platform"],
        },
      ],
    });
    const team = gh.teams.all()[0];
    expect(team.slug).toBe("platform-infra");
    expect(team.members_count).toBe(2);
    expect(team.repos_count).toBe(1);
  });

  it("throws on unknown org, user or repo rather than silently skipping", () => {
    expect(() => seedWorld({ teams: [{ org: "nope", name: "T" }] })).toThrow(/unknown org "nope"/);
    expect(() => seedWorld({ teams: [{ org: "acme", name: "T", members: ["nobody-xyz"] }] })).toThrow(
      /unknown user "nobody-xyz"/,
    );
    expect(() => seedWorld({ teams: [{ org: "acme", name: "T", repos: ["missing"] }] })).toThrow(
      /unknown repo "acme\/missing"/,
    );
  });
});

describe("GitHub seed — collaborators", () => {
  it("grants repo-level access with the requested permission", async () => {
    const { app } = seedWorld({
      collaborators: [{ owner: "acme", repo: "rovr-platform", login: "carol", permission: "admin" }],
    });
    const res = await app.request("/repos/acme/rovr-platform/collaborators", { headers: auth });
    expect(res.status).toBe(200);
    const logins = (await res.json()).map((u: { login: string }) => u.login);
    expect(logins).toContain("carol");
  });

  it("defaults to push and is idempotent across repeated seeds", () => {
    const { gh } = seedWorld({
      collaborators: [
        { owner: "acme", repo: "rovr-platform", login: "bob" },
        { owner: "acme", repo: "rovr-platform", login: "bob" },
      ],
    });
    const rows = gh.collaborators.all().filter((c) => c.permission === "push");
    expect(rows).toHaveLength(1);
  });
});

describe("GitHub seed — issue backlog", () => {
  it("seeds issues readable through the REST API with labels and assignees", async () => {
    const { app } = seedWorld({
      issues: [
        {
          owner: "acme",
          repo: "rovr-platform",
          title: "SSO integration blocks the BigCo deal",
          body: "Blocking renewal.",
          user: "alice",
          assignees: ["bob"],
          labels: ["p0", "sso"],
        },
        { owner: "acme", repo: "rovr-platform", title: "Dashboard redesign", state: "closed" },
      ],
    });

    const res = await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth });
    expect(res.status).toBe(200);
    const issues = await res.json();
    expect(issues).toHaveLength(2);

    const sso = issues.find((i: { title: string }) => i.title.includes("SSO"));
    expect(sso.user.login).toBe("alice");
    expect(sso.assignees.map((a: { login: string }) => a.login)).toEqual(["bob"]);
    expect(sso.labels.map((l: { name: string }) => l.name).sort()).toEqual(["p0", "sso"]);
    expect(sso.state).toBe("open");
  });

  it("allocates issue numbers the way the REST route does", async () => {
    const { app } = seedWorld({
      issues: [
        { owner: "acme", repo: "rovr-platform", title: "first" },
        { owner: "acme", repo: "rovr-platform", title: "second" },
      ],
    });
    const issues = await (await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth })).json();
    expect(issues.map((i: { number: number }) => i.number).sort()).toEqual([1, 2]);

    // A subsequently *filed* issue must continue the sequence, not collide.
    const created = await app.request("/repos/acme/rovr-platform/issues", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "third" }),
    });
    expect(created.status).toBe(201);
    expect((await created.json()).number).toBe(3);
  });

  it("maintains open_issues_count and the opened timeline event, like a filed issue", async () => {
    const { app, gh } = seedWorld({
      issues: [
        { owner: "acme", repo: "rovr-platform", title: "open one" },
        { owner: "acme", repo: "rovr-platform", title: "open two" },
        { owner: "acme", repo: "rovr-platform", title: "done", state: "closed" },
      ],
    });

    const repo = await (await app.request("/repos/acme/rovr-platform", { headers: auth })).json();
    expect(repo.open_issues_count).toBe(2);

    // Closed issues carry a reason and a closed_at, as the API reports them.
    const closed = gh.issues.all().find((i) => i.state === "closed")!;
    expect(closed.state_reason).toBe("completed");
    expect(closed.closed_at).not.toBeNull();

    // Every seeded issue has an `opened` event so its timeline isn't empty.
    expect(gh.issueEvents.all().filter((e) => e.event === "opened")).toHaveLength(3);
  });

  it("throws on an unknown repo or assignee rather than dropping the issue", () => {
    expect(() => seedWorld({ issues: [{ owner: "acme", repo: "nope", title: "x" }] })).toThrow(
      /unknown repo "acme\/nope"/,
    );
    expect(() =>
      seedWorld({
        issues: [{ owner: "acme", repo: "rovr-platform", title: "x", assignees: ["nobody-xyz"] }],
      }),
    ).toThrow(/unknown user "nobody-xyz"/);
  });
});

describe("GitHub — list an org's repositories", () => {
  // `GET /orgs/{org}/repos` is the documented, canonical way to enumerate an org's
  // repositories, but only the POST (create) half of the path existed, so the listing
  // call 404'd. Callers had to discover repos through `/search/repositories?q=org:...`
  // instead — which meant a client using the real API correctly did WORSE than one
  // that guessed a search query.
  it("returns the org's repos, where it used to 404", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "rovr-platform", auto_init: true },
        { owner: "acme", name: "rovr-firmware", auto_init: true },
      ],
    });
    const res = await app.request("/orgs/acme/repos", { headers: auth });
    expect(res.status).toBe(200);
    const names = ((await res.json()) as Array<{ name: string }>).map((r) => r.name).sort();
    expect(names).toEqual(["rovr-firmware", "rovr-platform"]);
  });

  it("404s for an org that does not exist", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/nope/repos", { headers: auth });
    expect(res.status).toBe(404);
  });

  it("honours the type filter", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "public-one", auto_init: true, private: false },
        { owner: "acme", name: "private-one", auto_init: true, private: true },
      ],
    });
    const pub = await app.request("/orgs/acme/repos?type=public", { headers: auth });
    const names = ((await pub.json()) as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["public-one"]);
  });

  it("rejects an invalid type with 422, like the real API", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/acme/repos?type=bogus", { headers: auth });
    expect(res.status).toBe(422);
  });

  it("sorts by full_name ascending on request", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "zulu", auto_init: true },
        { owner: "acme", name: "alpha", auto_init: true },
      ],
    });
    const res = await app.request("/orgs/acme/repos?sort=full_name", { headers: auth });
    const names = ((await res.json()) as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["acme/alpha", "acme/zulu"].map((f) => f.split("/")[1]));
  });

  it("paginates and reports the total in the Link header", async () => {
    const { app } = seedWorld({
      repos: ["a", "b", "c"].map((n) => ({ owner: "acme", name: n, auto_init: true })),
    });
    const res = await app.request("/orgs/acme/repos?per_page=2&page=1", { headers: auth });
    expect(((await res.json()) as unknown[]).length).toBe(2);
    expect(res.headers.get("Link") ?? "").toContain('rel="next"');
  });
});
