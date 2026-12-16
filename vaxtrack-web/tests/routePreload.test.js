import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, Suspense } from "react";
import { renderToString } from "react-dom/server";
import { preloadRolePages, rolePage } from "../src/services/routePreload.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("only the role's own pages are fetched, one at a time, past a failure", async () => {
  const log = [];
  let running = 0;
  const page = (name, fail) => async () => {
    assert.equal(++running, 1, "one at a time");
    await wait(2);
    running--;
    log.push(name);
    if (fail) throw new Error("offline");
    return { default: () => null };
  };
  rolePage("t1", page("a"));
  rolePage("t1", page("b", true));
  rolePage("t1", page("c"));
  rolePage("t2", page("other"));
  preloadRolePages("t1", { delayMs: 0, connection: undefined });
  await wait(80);
  assert.deepEqual(log, ["a", "b", "c"]);
});

test("a page already fetched opens without the loading sign", async () => {
  const Page = rolePage("t4", async () => ({ default: () => "the page" }));
  const open = () => renderToString(createElement(Suspense, { fallback: "Loading" }, createElement(Page)));
  assert.match(open(), /Loading/);
  preloadRolePages("t4", { delayMs: 0, connection: undefined });
  await wait(30);
  assert.match(open(), /the page/);
  assert.doesNotMatch(open(), /Loading/);
});

test("nothing is fetched on Save Data or after the shell is gone", async () => {
  let calls = 0;
  rolePage("t3", async () => { calls++; return { default: () => null }; });
  preloadRolePages("t3", { delayMs: 0, connection: { saveData: true } });
  preloadRolePages("t3", { delayMs: 5, connection: undefined })();
  await wait(40);
  assert.equal(calls, 0);
});

test("every role shell preloads its pages and shows Loading on a slow page switch", () => {
  const app = read("src/App.jsx");
  for (const [role, file] of [
    ["admin", "src/components/admin/AdminShell.jsx"],
    ["salesrep", "src/pages/salesRep/SalesRepShell.jsx"],
    ["dispatcher", "src/pages/dispatcher/DispatcherLayout.jsx"],
  ]) {
    assert.match(app, new RegExp(`= rolePage\\("${role}", `));
    const shell = read(file);
    assert.match(shell, new RegExp(`preloadRolePages\\("${role}"\\)`));
    // Without a key the router keeps the old page up, with no sign of loading,
    // until the next page's file arrives.
    assert.match(shell, /<Suspense\s+key=\{location\.pathname\}/, file);
  }
});
