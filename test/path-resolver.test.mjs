import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  createPathResolver,
  encodeClaudeCwd,
} from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/path-resolver.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("3-pass <encoded-cwd> path resolver", () => {
  const sb = createTestSandbox("path-resolver-");
  after(() => sb.cleanup());

  it("resolves hyphenated, underscored, and .hidden directories deterministically", () => {
    const hyphenDir = path.join(sb.root, "work/my-cool-repo");
    const underscoreDir = path.join(sb.root, "work/my_under_repo");
    const hiddenDir = path.join(sb.root, "work/.hidden-config");
    fs.mkdirSync(hyphenDir, { recursive: true });
    fs.mkdirSync(underscoreDir, { recursive: true });
    fs.mkdirSync(hiddenDir, { recursive: true });

    const encHyphen = encodeClaudeCwd(hyphenDir);
    const encUnder = encodeClaudeCwd(underscoreDir);
    const encHidden = encodeClaudeCwd(hiddenDir);
    assert.match(encHidden, /--hidden-config$/);

    // Pass 1 knows hyphenDir; Pass 2 must backtrack underscoreDir and hiddenDir from real fs!
    const resolver = createPathResolver({
      knownPaths: [hyphenDir],
      fsRoot: "/",
      enableBacktracking: true,
    });

    const r1 = resolver.resolve(encHyphen);
    assert.equal(r1.resolvedPath, hyphenDir);
    assert.equal(r1.method, "pass1-registry");
    assert.equal(r1.exists, true);

    const r2 = resolver.resolve(encUnder);
    assert.equal(r2.resolvedPath, underscoreDir);
    assert.equal(r2.method, "pass2-backtrack");
    assert.equal(r2.exists, true);

    const r3 = resolver.resolve(encHidden);
    assert.equal(r3.resolvedPath, hiddenDir);
    assert.equal(r3.method, "pass2-backtrack");

    const r4 = resolver.resolve("-nonexistent-deleted-repo-999999");
    assert.equal(r4.resolvedPath, null);
    assert.equal(r4.method, "pass3-unresolved");
    assert.equal(r4.exists, false);
  });
});
