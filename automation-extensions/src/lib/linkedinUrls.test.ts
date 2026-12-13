import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeProfileUrl, parseProfileUrls } from "./linkedinUrls";

const cases: [string, number, number, number][] = [
  ["https://www.linkedin.com/in/imnaveedsarwar/?locale=en", 1, 0, 0],
  ["https://linkedin.com/in/a-b-c https://linkedin.com/in/def-g,https://www.linkedin.com/in/xyz-1/;linkedin.com/in/qqq", 4, 0, 0],
  ["https://www.linkedin.com/in/aaa-1/https://www.linkedin.com/in/bbb-2/", 2, 0, 0],
  ["linkedin.com/in/aaa-1linkedin.com/in/bbb-2", 2, 0, 0],
  ["https://pk.linkedin.com/in/john-doe-123abc/details/experience/", 1, 0, 0],
  ["https://www.linkedin.com/in/AAA-1/\nhttps://linkedin.com/in/aaa-1?x=1\n\n", 1, 0, 1],
  ["https://www.linkedin.com/company/openai/ google.com hello https://www.linkedin.com/posts/x-123 https://linkedin.com/in/", 0, 5, 0],
  ["https://www.linkedin.com/in/%D9%85%D8%AD%D9%85%D8%AF-%D8%B9%D9%84%DB%8C/", 1, 0, 0],
  ["<https://www.linkedin.com/in/abc-def>.", 1, 0, 0],
  ["https://www.linkedin.com/in/ab/", 0, 1, 0],
  ["   \n\n  ", 0, 0, 0],
];

test("parseProfileUrls handles separators, glued links, duplicates and bad links", () => {
  for (const [input, v, i, d] of cases) {
    const r = parseProfileUrls(input);
    assert.deepEqual([r.valid.length, r.invalid.length, r.duplicates.length], [v, i, d], input);
  }
});

test("normalizeProfileUrl canonicalises and explains failures", () => {
  assert.deepEqual(normalizeProfileUrl("pk.linkedin.com/in/x-y-z/details/skills?a=1"), {
    url: "https://www.linkedin.com/in/x-y-z/",
    vanity: "x-y-z",
  });
  const bad = normalizeProfileUrl("https://www.linkedin.com/company/openai/");
  assert.ok("error" in bad && /Company page/.test(bad.error));
});
